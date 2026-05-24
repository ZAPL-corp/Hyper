require('dotenv').config(); // Инициализируем чтение переменных из файла .env
const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const http = require('http'); // Сервер для связки Express и WebSockets
const { Server } = require('socket.io'); // Подключаем сокеты
const nodemailer = require('nodemailer'); // Подключаем почтовый модуль
const { authenticator } = require('otplib'); // Модуль для Google Authenticator
const QRCode = require('qrcode'); // Модуль генерации QR-кодов
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose(); // Подключаем SQLite
const inviteRouter = require('./routes/invite');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 1e7 // Увеличиваем лимит до 10 МБ для передачи тяжелых аватарок через сокеты
});
const PORT = 3000;

// 1. Инициализируем и создаем файл базы данных на диске
const db = new sqlite3.Database(path.join(__dirname, 'database.db'), (err) => {
    if (err) console.error('🔴 Ошибка подключения к файлу SQLite:', err.message);
    else console.log('💾 БАЗА ДАННЫХ: Успешно создана и подключена (файл database.db)!');
});

// 2. Создаем таблицы внутри базы данных при старте с ПРАВИЛЬНЫМИ дефолтными значениями
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS users (
        email TEXT PRIMARY KEY,
        username TEXT,
        password TEXT,
        isVerified INTEGER DEFAULT 0,
        role TEXT DEFAULT 'user',
        avatarColor TEXT,
        customAvatar TEXT DEFAULT '',
        twoFactorSecret TEXT DEFAULT '',
        twoFactorEnabled INTEGER DEFAULT 0,
        isPremium INTEGER DEFAULT 0,
        customStatusText TEXT DEFAULT '',
        customStatusMedia TEXT DEFAULT '',
        animationsEnabled INTEGER DEFAULT 0,
        friends TEXT DEFAULT '[]',
        incomingRequests TEXT DEFAULT '[]',
        outgoingRequests TEXT DEFAULT '[]'
    )`);
});

const GIFTS_FILE = path.join(__dirname, 'gifts.json');

// Безопасное чтение и запись гифт-кодов
function readGifts() {
    if (!fs.existsSync(GIFTS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(GIFTS_FILE, 'utf-8')); } catch { return {}; }
}
function writeGifts(data) {
    fs.writeFileSync(GIFTS_FILE, JSON.stringify(data, null, 4), 'utf-8');
}

// Конфигурируем почтовый транспорт SMTP
const mailTransporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.yandex.ru',
    port: parseInt(process.env.EMAIL_PORT || '465'),
    secure: true, 
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

mailTransporter.verify((error, success) => {
    if (error) {
        console.log('🔴 Ошибка подключения к почтовому серверу SMTP:', error.message);
    } else {
        console.log('实时 🟢 HYPER успешно подключен к почтовому шлюзу SMTP. Письма готовы к отправке!');
    }
});

const activeConnections = {}; // Хранилище активных сокетов: { username: socketId }
const verificationCodes = {}; 
const deleteAccountCodes = {}; // Временные коды на удаление профиля

app.use(express.json());
app.use('/invite', inviteRouter);
app.use(cookieParser());

// Отдаем статику (CSS, JS)
app.use('/css', express.static(path.join(__dirname, 'public', 'css')));
app.use('/js', express.static(path.join(__dirname, 'public', 'js')));

const avatarColors = ['#00adb5', '#ff5722', '#e91e63', '#9c27b0', '#4caf50', '#ffeb3b', '#3f51b5'];

// --- СИСТЕМНЫЕ РОУТЫ СТРАНИЦ ---
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'anti-bot.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'login.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'register.html')));

app.get('/verify', (req, res) => {
    if (!req.cookies.reg_email || !verificationCodes[req.cookies.reg_email]) return res.redirect('/register');
    res.sendFile(path.join(__dirname, 'public', 'views', 'verify.html'));
});

app.get('/home', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
});

// Динамический роут чата с жесткой проверкой на существование аккаунта
app.get('/home/chat/:id', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    
    const targetUsername = decodeURIComponent(req.params.id);
    
    db.get("SELECT email FROM users WHERE username = ?", [targetUsername], (err, row) => {
        if (err || !row) {
            // Если пользователя с таким ником не существует — перенаправляем на страницу подписок/ошибок
            return res.redirect('/subscribe');
        }
        res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
    });
});

app.get('/friends', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, 'public', 'views', 'friends.html'));
});

app.get('/settings', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, 'public', 'views', 'settings.html'));
});

// Чистый, работающий роут витрины подписок HYPER+
app.get('/subscribe', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, 'public', 'views', 'subscribe.html'));
});

app.get('/404', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', '404.html')));

// --- API СЕССИЙ И ПРОФИЛЯ ---
app.post('/api/logout', (req, res) => {
    res.clearCookie('auth_user');
    res.json({ success: true });
});

app.get('/api/me', (req, res) => {
    db.get("SELECT * FROM users WHERE email = ?", [req.cookies.auth_user], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        
        // Декодируем список друзей из формата строки в массив имен для фронтенда
        const friendsEmails = JSON.parse(user.friends || '[]');
        if (friendsEmails.length === 0) {
            return res.json({ 
                username: user.username, email: user.email, role: user.role, 
                avatarColor: user.avatarColor, customAvatar: user.customAvatar,
                twoFactorEnabled: !!user.twoFactorEnabled, isPremium: !!user.isPremium, 
                customStatusText: user.customStatusText, customStatusMedia: user.customStatusMedia,
                animationsEnabled: !!user.animationsEnabled, friendsList: [] 
            });
        }
        
        const placeholders = friendsEmails.map(() => '?').join(',');
        db.all(`SELECT username FROM users WHERE email IN (${placeholders})`, friendsEmails, (err, rows) => {
            const names = rows ? rows.map(r => r.username) : [];
            res.json({ 
                username: user.username, email: user.email, role: user.role, 
                avatarColor: user.avatarColor, customAvatar: user.customAvatar,
                twoFactorEnabled: !!user.twoFactorEnabled, isPremium: !!user.isPremium, 
                customStatusText: user.customStatusText, customStatusMedia: user.customStatusMedia,
                animationsEnabled: !!user.animationsEnabled, friendsList: names 
            });
        });
    });
});

app.post('/api/update-profile', (req, res) => {
    const { username, customAvatar } = req.body;
    db.run("UPDATE users SET username = ?, customAvatar = ? WHERE email = ?", [username, customAvatar || '', req.cookies.auth_user], (err) => {
        res.json({ success: !err });
    });
});

// --- API GOOGLE AUTHENTICATOR (2FA) ---
app.post('/api/2fa/setup', async (req, res) => {
    db.get("SELECT email FROM users WHERE email = ?", [req.cookies.auth_user], async (err, user) => {
        if (!user) return res.status(401).json({ error: 'Не авторизован' });

        const secret = authenticator.generateSecret();
        
        db.run("UPDATE users SET twoFactorSecret = ? WHERE email = ?", [secret, req.cookies.auth_user], async (err) => {
            const otpauthUrl = authenticator.keyuri(user.email, 'HYPER Messenger', secret);
            try {
                const qrCodeImageUrl = await QRCode.toDataURL(otpauthUrl);
                res.json({ success: true, qrCode: qrCodeImageUrl, secret: secret });
            } catch (err) {
                res.status(500).json({ success: false, message: 'Ошибка QR-кода' });
            }
        });
    });
});

app.post('/api/2fa/verify-toggle', (req, res) => {
    const { token, enable } = req.body;

    db.get("SELECT twoFactorSecret FROM users WHERE email = ?", [req.cookies.auth_user], (err, user) => {
        if (!user) return res.status(401).json({ error: 'Не авторизован' });

        if (!enable) {
            db.run("UPDATE users SET twoFactorEnabled = 0, twoFactorSecret = '' WHERE email = ?", [req.cookies.auth_user], () => {
                return res.json({ success: true, message: '2FA отключена.' });
            });
            return;
        }

        const verified = authenticator.check(token, user.twoFactorSecret);
        if (verified) {
            db.run("UPDATE users SET twoFactorEnabled = 1 WHERE email = ?", [req.cookies.auth_user], () => {
                res.json({ success: true, message: '2FA активирована!' });
            });
        } else {
            res.status(400).json({ success: false, message: 'Неверный цифровой код!' });
        }
    });
});

// --- API ДРУЗЕЙ ---
app.get('/api/friends/list', (req, res) => {
    db.get("SELECT friends, incomingRequests FROM users WHERE email = ?", [req.cookies.auth_user], (err, row) => {
        if (err || !row) return res.json({ friends: [], incoming: [], outgoing: [] });
        
        const fList = JSON.parse(row.friends || '[]');
        const incList = JSON.parse(row.incomingRequests || '[]');
        
        const loadUsers = (emails, callback) => {
            if (emails.length === 0) return callback([]);
            const placeholders = emails.map(() => '?').join(',');
            db.all(`SELECT email, username, avatarColor, customAvatar FROM users WHERE email IN (${placeholders})`, emails, (err, rows) => {
                callback(rows || []);
            });
        };

        loadUsers(fList, (friendsRes) => {
            loadUsers(incList, (incomingRes) => {
                res.json({ friends: friendsRes, incoming: incomingRes, outgoing: [] });
            });
        });
    });
});

app.post('/api/friends/request', (req, res) => {
    const myEmail = req.cookies.auth_user;
    const { targetUsername } = req.body;

    db.get("SELECT * FROM users WHERE username = ?", [targetUsername], (err, targetUser) => {
        if (err || !targetUser || targetUser.email === myEmail) return res.status(400).json({ success: false, message: 'Пользователь не найден!' });

        db.get("SELECT friends, outgoingRequests FROM users WHERE email = ?", [myEmail], (err, myRow) => {
            const myFriends = JSON.parse(myRow.friends || '[]');
            if (myFriends.includes(targetUser.email)) return res.status(400).json({ success: false, message: 'Уже в друзьях!' });

            const targetIncoming = JSON.parse(targetUser.incomingRequests || '[]');
            const myOutgoing = JSON.parse(myRow.outgoingRequests || '[]');

            if (!targetIncoming.includes(myEmail)) targetIncoming.push(myEmail);
            if (!myOutgoing.includes(targetUser.email)) myOutgoing.push(targetUser.email);

            db.run("UPDATE users SET incomingRequests = ? WHERE email = ?", [JSON.stringify(targetIncoming), targetUser.email]);
            db.run("UPDATE users SET outgoingRequests = ? WHERE email = ?", [JSON.stringify(myOutgoing), myEmail], () => {
                res.json({ success: true, message: 'Запрос отправлен!' });
            });
        });
    });
});

app.post('/api/friends/accept', (req, res) => {
    const myEmail = req.cookies.auth_user;
    const { targetEmail } = req.body;

    db.get("SELECT friends, incomingRequests FROM users WHERE email = ?", [myEmail], (err, myRow) => {
        db.get("SELECT friends FROM users WHERE email = ?", [targetEmail], (err, tRow) => {
            if (!myRow || !tRow) return res.status(400).json({ success: false });

            let myIncoming = JSON.parse(myRow.incomingRequests || '[]');
            let myFriends = JSON.parse(myRow.friends || '[]');
            let tFriends = JSON.parse(tRow.friends || '[]');

            myIncoming = myIncoming.filter(e => e !== targetEmail);
            if (!myFriends.includes(targetEmail)) myFriends.push(targetEmail);
            if (!tFriends.includes(myEmail)) tFriends.push(myEmail);

            db.run("UPDATE users SET incomingRequests = ?, friends = ? WHERE email = ?", [JSON.stringify(myIncoming), JSON.stringify(myFriends), myEmail]);
            db.run("UPDATE users SET friends = ? WHERE email = ?", [JSON.stringify(tFriends), targetEmail], () => {
                res.json({ success: true });
            });
        });
    });
});

// --- API ПРЕМИУМА (HYPER+) ---
app.post('/api/premium/update', (req, res) => {
    const { statusText, statusMedia, enableAnimations } = req.body;
    db.run("UPDATE users SET customStatusText = ?, customStatusMedia = ?, animationsEnabled = ? WHERE email = ?", 
        [statusText || '', statusMedia || '', enableAnimations ? 1 : 0, req.cookies.auth_user], (err) => {
        res.json({ success: !err });
    });
});

// --- РЕГИСТРАЦИЯ И АВТОРИЗАЦИЯ (STEAM STYLE) ---
app.post('/api/register', async (req, res) => {
    const { username, email, password } = req.body;

    db.get("SELECT email FROM users WHERE email = ?", [email], async (err, row) => {
        if (row) return res.status(400).json({ success: false, message: 'Email занят!' });

        const code = Math.floor(100000 + Math.random() * 900000).toString();
        verificationCodes[email] = code;
        const randColor = avatarColors[Math.floor(Math.random() * avatarColors.length)];

        const mailOptions = {
            from: `"Служба поддержки HYPER" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: `Код активации аккаунта: ${code}`,
            html: `
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" width="100%" style="max-width: 560px; background-color: #171a21; font-family: sans-serif; margin: 0 auto; box-shadow: 0 4px 12px rgba(0,0,0,0.3);">
                    <tr><td height="3" style="background-color: #00adb5;">&nbsp;</td></tr>
                    <tr><td style="padding: 30px 40px;"><span style="font-size: 24px; font-weight: 900; color: #fff;">HYPER<span style="color: #00adb5;">+</span></span></td></tr>
                    <tr>
                        <td style="padding: 0 40px 40px 40px;">
                            <p style="font-size: 20px; color: #c6d4df;">Уважаемый пользователь ${username},</p>
                            <p style="font-size: 14px; color: #8f98a0;">Введите данный защитный код виджета в приложении для завершения активации:</p>
                            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="background-color: #2a475e; border-radius: 4px; margin: 20px 0;">
                                <tr><td align="center" style="padding: 24px;"><span style="font-family: monospace; font-size: 38px; font-weight: bold; color: #66c0f4; letter-spacing: 8px;">${code}</span></td></tr>
                            </table>
                        </td>
                    </tr>
                </table>
            `
        };

        try {
            await mailTransporter.sendMail(mailOptions);
            // Жёстко зашиваем пустые массивы в формате валидного JSON '[]' при первой регистрации
            db.run(
                "INSERT INTO users (email, username, password, avatarColor, friends, incomingRequests, outgoingRequests) VALUES (?, ?, ?, ?, '[]', '[]', '[]')", 
                [email, username, password, randColor], 
                (err) => {
                    if (err) return res.status(500).json({ success: false });
                    res.cookie('reg_email', email, { maxAge: 600000, httpOnly: true });
                    res.json({ success: true });
                }
            );
        } catch (e) { 
            res.status(500).json({ success: false, message: 'Ошибка почтового шлюза.' }); 
        }
    });
});

app.post('/api/verify', (req, res) => {
    const email = req.cookies.reg_email;
    if (verificationCodes[email] === req.body.code) {
        db.run("UPDATE users SET isVerified = 1 WHERE email = ?", [email], (err) => {
            res.clearCookie('reg_email');
            res.json({ success: !err });
        });
    } else { 
        res.status(400).json({ success: false }); 
    }
});

app.post('/api/login', (req, res) => {
    const { email, password, code2fa } = req.body;
    
    db.get("SELECT * FROM users WHERE email = ? AND password = ?", [email, password], (err, user) => {
        if (err || !user) return res.status(400).json({ success: false, message: 'Неверные данные для входа.' });

        if (user.twoFactorEnabled) {
            if (!code2fa) return res.json({ success: true, require2FA: true });
            if (!authenticator.check(code2fa, user.twoFactorSecret)) return res.status(400).json({ success: false, message: 'Неверный код 2FA!' });
        }
        
        res.cookie('auth_user', email, { maxAge: 86400000, httpOnly: true });
        res.json({ success: true });
    });
});

// ==========================================
// 🔌 ЖИВАЯ СВЯЗЬ: WEBSOCKETS (SOCKET.IO)
// ==========================================
io.on('connection', (socket) => {
    let currentUsername = '';

    socket.on('identify', (username) => {
        currentUsername = username;
        activeConnections[username] = socket.id;
        console.log(`🟢 [Socket] Пользователь ${username} вошел в сеть.`);
    });

    socket.on('private_message', ({ to, message, senderAvatarColor, senderCustomAvatar }) => {
        const targetSocketId = activeConnections[to];
        if (targetSocketId) {
            io.to(targetSocketId).emit('msg_receive', { from: currentUsername, message, avatarColor: senderAvatarColor, customAvatar: senderCustomAvatar });
        }
    });

    socket.on('avatar_upload_stream', ({ base64Data }) => {
        db.run("UPDATE users SET customAvatar = ? WHERE username = ?", [base64Data, currentUsername], () => {
            socket.emit('avatar_update_success', { url: base64Data });
        });
    });

    socket.on('disconnect', () => { 
        if (currentUsername) delete activeConnections[currentUsername]; 
    });
});

server.listen(PORT, () => console.log(`🚀 Живой сервер HYPER+ на СУБД SQLite запущен: http://localhost:${PORT}`));
