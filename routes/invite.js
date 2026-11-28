const express = require('express');
const crypto = require('crypto');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const router = express.Router();

// Хранение инвайтов в SQLite (теперь переживают перезапуск сервера)
const db = new sqlite3.Database(path.join(__dirname, '..', 'database.db'), (err) => {
    if (err) console.error('🔴 [invite] Ошибка подключения к SQLite:', err.message);
});

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY,
        referrer_username TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
    )`);
});

// Вспомогательная функция: найти username по email (для проверки авторизации)
function getUsernameByEmail(email, cb) {
    if (!email) return cb(null, null);
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, row) => cb(err || null, row ? row.username : null));
}

// 1. СОЗДАНИЕ ССЫЛКИ (только для авторизованных)
router.post('/create-invite', (req, res) => {
    getUsernameByEmail(req.cookies.auth_user, (authErr, username) => {
        if (authErr || !username) {
            return res.status(401).json({ error: 'Не авторизован' });
        }
        const inviteCode = crypto.randomBytes(8).toString('hex').substring(0, 15);
        db.run("INSERT INTO invites (code, referrer_username) VALUES (?, ?)", [inviteCode, username], (err) => {
            if (err) return res.status(500).json({ error: 'Ошибка сохранения кода' });
            const host = req.get('host');
            const protocol = req.protocol;
            const inviteUrl = `${protocol}://${host}/invite/${inviteCode}`;
            res.json({ inviteUrl, code: inviteCode });
        });
    });
});

// 2. ОБРАБОТКА ПЕРЕХОДА ПО ССЫЛКЕ /invite/:code
router.get('/:code', (req, res) => {
    const inviteCode = req.params.code;
    if (!/^[a-f0-9]{1,15}$/i.test(inviteCode)) {
        return res.status(400).send('<h1>Некорректная ссылка</h1>');
    }
    db.get("SELECT code FROM invites WHERE code = ?", [inviteCode], (err, row) => {
        if (err || !row) {
            return res.status(404).send('<h1>Ссылка недействительна или устарела</h1>');
        }
        // Сохраняем код в браузере навсегда и направляем на регистрацию/вход
        res.send(`
            <script>
                localStorage.setItem('pendingInviteCode', '${inviteCode}');
                window.location.href = '/register';
            </script>
        `);
    });
});

// 3. АКТИВАЦИЯ ДРУЖБЫ ПО ИНВАЙТУ
router.post('/accept-invite', (req, res) => {
    const { inviteCode } = req.body || {};
    // Приглашённый — только текущая сессия: email из тела запроса больше не принимается,
    // иначе можно было свести в друзья любых двух пользователей по одному коду.
    const newEmail = req.cookies.auth_user;
    if (!newEmail) return res.status(401).json({ success: false, error: 'Не авторизован' });
    if (!inviteCode) return res.status(400).json({ success: false, error: 'Нет данных' });
    if (!/^[a-f0-9]{1,15}$/i.test(inviteCode)) {
        return res.status(400).json({ success: false, error: 'Некорректный код' });
    }
    db.get("SELECT * FROM invites WHERE code = ?", [inviteCode], (err, invite) => {
        if (err || !invite) {
            return res.status(404).json({ success: false, error: 'Код не найден или устарел' });
        }
        const referrer = invite.referrer_username;
        if (referrer === newEmail) {
            return res.status(400).json({ success: false, error: 'Нельзя добавить самого себя' });
        }
        // Проверяем, что приглашённый пользователь существует
        db.get("SELECT email, friends FROM users WHERE email = ?", [newEmail], (err2, newUser) => {
            if (err2 || !newUser) {
                return res.status(404).json({ success: false, error: 'Пользователь не найден. Сначала зарегистрируйтесь.' });
            }
            // Находим реферера по username
            db.get("SELECT email, friends FROM users WHERE username = ?", [referrer], (err3, refUser) => {
                if (err3 || !refUser) {
                    return res.status(404).json({ success: false, error: 'Пригласивший пользователь не найден' });
                }
                // Добавляем друг друга в друзья
                const updatedNewFriends = newUser.friends ? JSON.parse(newUser.friends) : [];
                const updatedRefFriends = refUser.friends ? JSON.parse(refUser.friends) : [];
                if (!updatedNewFriends.includes(refUser.email)) updatedNewFriends.push(refUser.email);
                if (!updatedRefFriends.includes(newEmail)) updatedRefFriends.push(newEmail);
                db.run("UPDATE users SET friends = ? WHERE email = ?", [JSON.stringify(updatedNewFriends), newEmail], (e1) => {
                    db.run("UPDATE users SET friends = ? WHERE email = ?", [JSON.stringify(updatedRefFriends), refUser.email], (e2) => {
                        if (e1 || e2) return res.status(500).json({ success: false, error: 'Ошибка сохранения друзей' });
                        // Код одноразовый — удаляем
                        db.run("DELETE FROM invites WHERE code = ?", [inviteCode], () => {
                            res.json({ success: true, message: 'Вы и пригласивший теперь друзья!' });
                        });
                    });
                });
            });
        });
    });
});

module.exports = router;