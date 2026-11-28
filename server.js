const path = require('path');
const fs = require('fs');
require('dotenv').config();
// Дополнительный файл секретов (.env.local) — не коммитится в git, но загружается.
const LOCAL_ENV_PATH = path.join(__dirname, '.env.local');
if (fs.existsSync(LOCAL_ENV_PATH)) {
    const pairs = fs.readFileSync(LOCAL_ENV_PATH, 'utf-8').split(/\r?\n/);
    pairs.forEach(line => {
        const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
        if (m) {
            const val = m[2].replace(/^(['"])(.*)\1$/, '$2');
            // Перезаписываем, если в окружении пусто или отсутствует
            if (!(m[1] in process.env) || !String(process.env[m[1]]).trim()) {
                process.env[m[1]] = val;
            }
        }
    });
    console.log('🔐 Файл секретов .env.local загружен.');
}
const axios = require('axios');
let compression = null;
try { compression = require('compression'); } catch (e) { console.warn('⚠️ Модуль compression не установлен — сжатие отключено.'); }
const express = require('express');
const crypto = require('crypto');
const net = require('net');

const sessions = {};
const cookieParser = require('cookie-parser');
const session = require('express-session');
const useragent = require('useragent');
const http = require('http');
const { Server } = require('socket.io');
const nodemailer = require('nodemailer');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const { encrypt, decrypt } = require('./crypto-helper');
const inviteRouter = require('./routes/invite');

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 1e7
});
const PORT = process.env.PORT || 3000;

// Доверять прокси (nginx/render/heroku) только если явно включено в .env
app.set('trust proxy', process.env.TRUST_PROXY === 'true');

// ---- Базовые заголовки безопасности ----
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
});

// ---- Простой rate limiter (в памяти) ----
const rateBuckets = {};
function rateLimit(key, limit, windowMs) {
    const now = Date.now();
    const bucket = rateBuckets[key] || { count: 0, resetAt: now + windowMs };
    if (bucket.resetAt < now) { bucket.count = 0; bucket.resetAt = now + windowMs; }
    bucket.count++;
    rateBuckets[key] = bucket;
    return bucket.count <= limit;
}
// Периодическая очистка истёкших корзин
setInterval(() => {
    const now = Date.now();
    Object.keys(rateBuckets).forEach(k => {
        if (rateBuckets[k].resetAt < now) delete rateBuckets[k];
    });
}, 10 * 60 * 1000);

// Действительный IP клиента.
// nginx проставляет X-Real-IP = $remote_addr (подделать нельзя), поэтому он приоритетнее.
// X-Forwarded-For берём СПРАВА: левые значения присылает клиент и их можно подделать.
function normalizeIp(ip) {
    const s = String(ip || '').trim();
    return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function getClientIp(req) {
    if (app.get('trust proxy')) {
        const realIp = req.headers['x-real-ip'];
        if (realIp) return normalizeIp(realIp);
        const xff = req.headers['x-forwarded-for'];
        if (xff) {
            const parts = String(xff).split(',').map(s => s.trim()).filter(Boolean);
            if (parts.length) return normalizeIp(parts[parts.length - 1]);
        }
    }
    return normalizeIp(req.socket.remoteAddress);
}

// Параметры auth-cookie — единое место
function authCookieOptions(maxAge) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE === 'true',
        maxAge: maxAge || 1000 * 60 * 60 * 24 * 30
    };
}

// --- Шифрование auth-куки (AES-256-GCM) ---
const AUTH_COOKIE_PREFIX = 'v1.';
const AUTH_COOKIE_KEY = crypto.scryptSync(
    process.env.COOKIE_SECRET || process.env.SESSION_SECRET || 'hyper-cookie-secret',
    'hyper-auth-cookie-salt',
    32
);

function encryptAuthCookie(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', AUTH_COOKIE_KEY, iv);
    const payload = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return AUTH_COOKIE_PREFIX + [iv.toString('base64url'), payload.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
}

function decryptAuthCookie(raw) {
    if (typeof raw !== 'string' || !raw.startsWith(AUTH_COOKIE_PREFIX)) return null;
    const parts = raw.slice(AUTH_COOKIE_PREFIX.length).split('.');
    if (parts.length !== 3) return null;
    try {
        const iv = Buffer.from(parts[0], 'base64url');
        const payload = Buffer.from(parts[1], 'base64url');
        const tag = Buffer.from(parts[2], 'base64url');
        const decipher = crypto.createDecipheriv('aes-256-gcm', AUTH_COOKIE_KEY, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
    } catch {
        return null;
    }
}

function setAuthCookie(res, email) {
    res.cookie('auth_user', encryptAuthCookie(email), authCookieOptions());
}

// --- Подписанная антибот-метка (HMAC), чтобы её нельзя было просто выставить руками ---
const HUMAN_COOKIE_SECRET = process.env.SESSION_SECRET || 'hyper-human-secret';

function signHuman(ts) {
    return crypto.createHmac('sha256', HUMAN_COOKIE_SECRET).update(String(ts)).digest('base64url');
}

function makeHumanCookie() {
    const ts = Date.now();
    return ts + '.' + signHuman(ts);
}

function isHumanCookie(value) {
    if (!value || typeof value !== 'string') return false;
    const parts = value.split('.');
    if (parts.length !== 2) return false;
    const [ts, sig] = parts;
    if (!/^\d+$/.test(ts)) return false;
    const expected = signHuman(ts);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    if (!crypto.timingSafeEqual(a, b)) return false;
    return Date.now() - Number(ts) < 24 * 60 * 60 * 1000;
}

// --- Подтверждение 2FA для админ-действий ---
const TWOFA_COOKIE_SECRET = process.env.SESSION_SECRET || 'hyper-2fa-secret';

function sign2fa(email) {
    return crypto.createHmac('sha256', TWOFA_COOKIE_SECRET).update(String(email).toLowerCase()).digest('base64url');
}

function setTwofaCookie(res, email) {
    res.cookie('hyper_2fa', String(email).toLowerCase() + '.' + sign2fa(email), {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE === 'true',
        maxAge: 1000 * 60 * 60 * 24 * 30
    });
}

function has2faCookie(req, email) {
    const raw = req.cookies && req.cookies.hyper_2fa;
    if (!raw) return false;
    const idx = raw.lastIndexOf('.');
    if (idx < 1) return false;
    const cookieEmail = raw.slice(0, idx).toLowerCase();
    if (cookieEmail !== String(email).toLowerCase()) return false;
    const expected = sign2fa(email);
    const a = Buffer.from(raw.slice(idx + 1));
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

// --- Код подтверждения входа по почте ---
const loginCodes = {};
const LOGIN_TICKET_SECRET = process.env.SESSION_SECRET || 'hyper-login-ticket';

setInterval(() => {
    const now = Date.now();
    Object.keys(loginCodes).forEach((k) => {
        if (!loginCodes[k] || loginCodes[k].expires < now) delete loginCodes[k];
    });
}, 10 * 60 * 1000);

function signLoginTicket(email, ts) {
    return crypto.createHmac('sha256', LOGIN_TICKET_SECRET)
        .update(String(email).toLowerCase() + ':' + ts).digest('base64url');
}

function setLoginTicket(res, email) {
    const ts = Date.now();
    res.cookie('hyper_login_ok', String(email).toLowerCase() + '|' + ts + '|' + signLoginTicket(email, ts), {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE === 'true',
        maxAge: 10 * 60 * 1000
    });
}

function hasLoginTicket(req, email) {
    const raw = req.cookies && req.cookies.hyper_login_ok;
    if (!raw) return false;
    const parts = String(raw).split('|');
    if (parts.length !== 3) return false;
    const [cookieEmail, ts, sig] = parts;
    if (cookieEmail !== String(email).toLowerCase()) return false;
    if (!/^\d+$/.test(ts) || Date.now() - Number(ts) > 10 * 60 * 1000) return false;
    const expected = signLoginTicket(email, ts);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

async function sendLoginCode(email, code) {
    return mailTransporter.sendMail({
        from: `"HYPER Messenger" <${process.env.EMAIL_USER}>`,
        to: email,
        subject: `Код входа в HYPER: ${code}`,
        html: `<p>Код для входа в аккаунт:</p><p style="font-size:22px;font-weight:700;letter-spacing:5px;">${code}</p><p>Код действует 10 минут. Если вы не пытались войти — смените пароль.</p>`
    });
}

// Админ ли пользователь (владельцы сервиса)
function isAdminUser(user) {
    return user && (user.role === 'admin' || user.username === 'Damiry947' || user.username === 'sen1x');
}

// ---- Проверка капчи: Cloudflare Turnstile (приоритет) или reCAPTCHA ----
// Если ни один секрет не настроен — пропускаем (dev-режим).
async function verifyCaptcha(token, ip) {
    const turnstileSecret = process.env.TURNSTILE_SECRET;
    if (turnstileSecret) {
        if (!token) return false;
        try {
            // Cloudflare принимает form-urlencoded тело (query-строка даёт bad-request)
            const form = new URLSearchParams({ secret: turnstileSecret, response: String(token) });
            if (ip) form.set('remoteip', ip);
            const resp = await axios.post('https://challenges.cloudflare.com/turnstile/v0/siteverify', form.toString(), {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 5000
            });
            if (!resp.data || !resp.data.success) {
                console.error('🔴 turnstile rejected:', JSON.stringify(resp.data && resp.data['error-codes']));
            }
            return !!(resp.data && resp.data.success);
        } catch (e) {
            console.error('🔴 turnstile verify error:', e.message);
            return false;
        }
    }
    const secret = process.env.RECAPTCHA_SECRET;
    if (!secret) return true; // не настроено — не блокируем
    if (!token) return false;
    try {
        const resp = await axios.post('https://www.google.com/recaptcha/api/siteverify', null, {
            params: { secret, response: token },
            timeout: 5000
        });
        const data = resp.data;
        return !!(data && data.success && data.score !== undefined ? data.score >= 0.5 : data.success);
    } catch (e) {
        console.error('🔴 recaptcha verify error:', e.message);
        return false;
    }
}

// Токен может приходить от Turnstile или от reCAPTCHA
function getCaptchaToken(req) {
    const body = req.body || {};
    return body['cf-turnstile-response'] || body['g-recaptcha-response'] || '';
}


const DATA_DIR = process.env.HYPER_DATA_DIR || __dirname;
const db = new sqlite3.Database(path.join(DATA_DIR, 'database.db'), (err) => {
    if (err) console.error('🔴 Ошибка подключения к SQLite:', err.message);
    else console.log('💾 БАЗА ДАННЫХ: Успешно подключена!');
});

// --- Производительность SQLite ---
db.run('PRAGMA journal_mode = WAL');
db.run('PRAGMA synchronous = NORMAL');
db.run('PRAGMA busy_timeout = 5000');
db.run('PRAGMA cache_size = -20000');
db.run('PRAGMA temp_store = MEMORY');
db.run('PRAGMA foreign_keys = ON');

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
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

    db.run(`CREATE TABLE IF NOT EXISTS private_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT,
        receiver TEXT,
        message TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS message_reactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL,
        message_type TEXT DEFAULT 'private',
        username TEXT NOT NULL,
        emoji TEXT NOT NULL,
        UNIQUE(message_id, message_type, username, emoji)
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS friends (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        friend_id INTEGER NOT NULL,
        status TEXT DEFAULT 'pending',
        FOREIGN KEY(user_id) REFERENCES users(id),
        FOREIGN KEY(friend_id) REFERENCES users(id),
        UNIQUE(user_id, friend_id)
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        creator TEXT NOT NULL,
        members TEXT DEFAULT '[]',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS group_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL,
        sender TEXT NOT NULL,
        message TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(group_id) REFERENCES groups(id)
    )`);

    // Избранное — отдельная таблица (вместо хака в private_messages)
    db.run(`CREATE TABLE IF NOT EXISTS favorites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Блокировка по IP (модерация)
    db.run(`CREATE TABLE IF NOT EXISTS ip_bans (
        ip TEXT PRIMARY KEY,
        reason TEXT DEFAULT '',
        created_by TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Каналы (аналог Telegram-каналов)
    db.run(`CREATE TABLE IF NOT EXISTS channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        owner TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS channel_subs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id INTEGER NOT NULL,
        username TEXT NOT NULL,
        UNIQUE(channel_id, username),
        FOREIGN KEY(channel_id) REFERENCES channels(id)
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS channel_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id INTEGER NOT NULL,
        sender TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(channel_id) REFERENCES channels(id)
    )`);

    // Боты (токены для API разработчиков)
    db.run(`CREATE TABLE IF NOT EXISTS bots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        owner TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Заявки в поддержку
    db.run("ALTER TABLE users ADD COLUMN login_without_code INTEGER DEFAULT 0", () => {});

    db.run(`CREATE TABLE IF NOT EXISTS support_tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT DEFAULT 'new',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Заявки на верификацию
    db.run(`CREATE TABLE IF NOT EXISTS verification_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        target_type TEXT NOT NULL,           -- person | company
        reason TEXT NOT NULL,                -- описание/обоснование
        status TEXT DEFAULT 'pending',       -- pending | approved | rejected
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Закреплённые сообщения в ЛС (chat_key = min(sender,receiver)|max(sender,receiver))
    db.run(`CREATE TABLE IF NOT EXISTS pinned_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL UNIQUE,
        message_id INTEGER NOT NULL,
        message TEXT NOT NULL,
        pinned_by TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    db.run(`ALTER TABLE users ADD COLUMN last_ip TEXT`, (err) => {
        if (err && !err.message.includes('duplicate')) console.log('Колонка last_ip уже существует.');
    });

    // Профиль: тип (человек/компания), описание, логотип, статус верификации
    db.run(`ALTER TABLE users ADD COLUMN account_type TEXT DEFAULT 'person'`, (err) => {});
    db.run(`ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''`, (err) => {});
    db.run(`ALTER TABLE users ADD COLUMN org_logo TEXT DEFAULT ''`, (err) => {});
    // verified: '' | 'pending' | 'blue' (готовая синяя) | 'blue_pending' (в процессе)
    //          | 'grey' (готовая серая) | 'grey_pending' (в процессе) | 'black' (бренд) | 'black_pending'
    db.run(`ALTER TABLE users ADD COLUMN verified TEXT DEFAULT ''`, (err) => {});
    // Публичный ключ для E2EE (только публичный; приватный не покидает клиент)
    db.run(`ALTER TABLE users ADD COLUMN pub_key TEXT DEFAULT ''`, (err) => {});
    // Модераторы каналов (кто ещё может публиковать посты)
    db.run(`ALTER TABLE channels ADD COLUMN moderators TEXT DEFAULT '[]'`, (err) => {});
});

// --- Индексы: ускоряют выборки сообщений, реакций и подписок ---
db.serialize(() => {
    db.run('CREATE INDEX IF NOT EXISTS idx_pm_sender ON private_messages(sender)');
    db.run('CREATE INDEX IF NOT EXISTS idx_pm_receiver ON private_messages(receiver)');
    db.run('CREATE INDEX IF NOT EXISTS idx_pm_pair ON private_messages(sender, receiver)');
    db.run('CREATE INDEX IF NOT EXISTS idx_pm_receiver_id ON private_messages(receiver, id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_gm_group ON group_messages(group_id, id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions(message_id, message_type)');
    db.run('CREATE INDEX IF NOT EXISTS idx_favorites_owner ON favorites(owner)');
    db.run('CREATE INDEX IF NOT EXISTS idx_channels_owner ON channels(owner)');
    db.run('CREATE INDEX IF NOT EXISTS idx_channel_posts_channel ON channel_posts(channel_id, id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_channel_subs_user ON channel_subs(username)');
    db.run('CREATE INDEX IF NOT EXISTS idx_group_messages_sender ON group_messages(sender)');
    db.run('CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)');
    db.run('CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)');
});

// Миграция старых "избранных" из private_messages в таблицу favorites
// (выполняется один раз; идемпотентно: INSERT OR IGNORE)
db.all("SELECT * FROM private_messages WHERE receiver = '__favorites__'", [], (err, rows) => {
    if (err) { console.error('🔴 Ошибка миграции избранного:', err.message); return; }
    if (!rows || rows.length === 0) return;
    const stmt = db.prepare("INSERT OR IGNORE INTO favorites (owner, message, created_at) VALUES (?, ?, ?)");
    rows.forEach(r => stmt.run(r.sender, encrypt(r.message), r.timestamp));
    stmt.finalize();
    db.run("DELETE FROM private_messages WHERE receiver = '__favorites__'", [], (e2) => {
        if (e2) return console.error('🔴 Ошибка очистки старых избранных:', e2.message);
        console.log(`🔄 Миграция избранного: перенесено ${rows.length} записей.`);
    });
});

const GIFTS_FILE = path.join(DATA_DIR, 'gifts.json');
function readGifts() {
    if (!fs.existsSync(GIFTS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(GIFTS_FILE, 'utf-8')); } catch { return {}; }
}
function writeGifts(data) {
    fs.writeFileSync(GIFTS_FILE, JSON.stringify(data, null, 4), 'utf-8');
}

const smtpPort = parseInt(process.env.EMAIL_PORT || '465');
const mailTransporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.yandex.ru',
    port: smtpPort,
    secure: smtpPort === 465,      // true только для SSL (465), false для STARTTLS (587)
    requireTLS: smtpPort === 587,  // принудительно STARTTLS для порта 587
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
    tls: { rejectUnauthorized: false }
});
mailTransporter.verify((error) => {
    if (error) {
        console.log('🔴 SMTP ошибка:', error.message);
        console.log('   Проверьте переменные EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_PASS в .env');
    } else {
        console.log('🟢 HYPER подключён к SMTP.');
    }
});

function buildCodeMail(to, subject, code, noteHtml, noteText) {
    const site = 'https://web.hyper-messenger.ru';
    const logo = site + '/assets/icon.png';
    const BG = '#07090f';
    const CARD = '#12161f';
    const TEXT = '#eef0f8';
    const MUTED = '#7d8899';
    const ACCENT = '#00c8d4';

    const lines = ['HYPER', '', 'Ваш код: ' + code, ''];
    if (noteText) lines.push(noteText, '');
    lines.push('Код действует 10 минут и срабатывает один раз.', '',
        'Если вы не запрашивали код — проигнорируйте письмо, ничего не изменится.', '',
        '--', 'HYPER — мессенджер', site);

    const noteBlock = noteHtml
        ? '<tr><td style="padding:0 28px 18px;font-size:14px;line-height:22px;color:' + MUTED + ';">' + noteHtml + '</td></tr>'
        : '';

    const html = '<!doctype html><html lang="ru"><head><meta charset="utf-8">'
        + '<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">'
        + '</head>'
        + '<body style="margin:0;padding:0;background:' + BG + ';">'
        + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + BG + '" '
        + 'style="width:100%;background:' + BG + ';margin:0;padding:0;">'
        + '<tr><td align="center" style="padding:32px 12px;background:' + BG + ';">'
        + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" bgcolor="' + CARD + '" '
        + 'style="width:100%;max-width:520px;background:' + CARD + ';border-radius:16px;border:1px solid #1d2431;">'
        + '<tr><td style="padding:28px 28px 0;">'
        + '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>'
        + '<td style="padding-right:12px;"><img src="' + logo + '" width="44" height="44" alt="HYPER" '
        + 'style="display:block;width:44px;height:44px;border-radius:12px;border:0;outline:none;"></td>'
        + '<td><div style="font-size:20px;font-weight:800;color:' + TEXT + ';letter-spacing:1px;">HYPER</div>'
        + '<div style="font-size:12px;color:' + MUTED + ';">Защищённые сообщения</div></td>'
        + '</tr></table>'
        + '</td></tr>'
        + '<tr><td style="padding:22px 28px 6px;font-size:13px;color:' + MUTED + ';">Код подтверждения</td></tr>'
        + '<tr><td style="padding:0 28px 18px;font-size:36px;line-height:44px;font-weight:800;letter-spacing:8px;color:' + ACCENT + ';">' + code + '</td></tr>'
        + noteBlock
        + '<tr><td style="padding:0 28px 22px;font-size:13px;line-height:21px;color:' + MUTED + ';">'
        + 'Код действует 10 минут и срабатывает один раз. Если вы не запрашивали код — проигнорируйте письмо, ничего не изменится.'
        + '</td></tr>'
        + '<tr><td style="padding:0 28px 28px;">'
        + '<div style="height:1px;background:#1d2431;margin-bottom:18px;"></div>'
        + '<div style="font-size:12px;line-height:19px;color:' + MUTED + ';">'
        + 'HYPER — мессенджер · <a href="' + site + '" style="color:' + ACCENT + ';text-decoration:none;">hyper-messenger.ru</a><br>'
        + 'Письмо отправлено автоматически, отвечать на него не нужно.'
        + '</div></td></tr>'
        + '</table></td></tr></table></body></html>';

    return {
        from: '"HYPER" <' + process.env.EMAIL_USER + '>',
        to: to,
        subject: subject,
        text: lines.join('\n'),
        html: html,
        replyTo: process.env.EMAIL_USER,
        headers: {
            'X-Entity-Ref-ID': crypto.randomBytes(8).toString('hex'),
            'Auto-Submitted': 'auto-generated',
            'List-Unsubscribe': '<mailto:' + process.env.EMAIL_USER + '?subject=unsubscribe>'
        }
    };
}

const activeConnections = {};
const verificationCodes = {};
const deleteAccountCodes = {};

// Кэш забаненных IP (обновляется при старте и при изменении через админ-API)
let bannedIps = new Set();
db.all("SELECT ip FROM ip_bans", [], (err, rows) => {
    if (!err) bannedIps = new Set((rows || []).map(r => r.ip));
});

app.use(compression ? compression({ threshold: 1024 }) : (req, res, next) => next());
app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());


// --- Хранилище медиа с дедупликацией по sha256 ---
db.run(`CREATE TABLE IF NOT EXISTS media(
    hash TEXT PRIMARY KEY,
    mime TEXT,
    size INTEGER,
    data BLOB,
    created_at INTEGER
)`);

// Сохраняет data:URL в хранилище и возвращает ссылку /media/<hash>.<ext>.
// Одинаковые файлы физически хранятся один раз.
function saveDataUrl(dataUrl) {
    const m = /^data:([^;,]+);base64,(.+)$/.exec(String(dataUrl || ""));
    if (!m) return null;
    const mime = m[1];
    let buf;
    try {
        buf = Buffer.from(m[2], "base64");
    } catch (e) {
        return null;
    }
    if (!buf || !buf.length) return null;
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    db.run("INSERT OR IGNORE INTO media(hash, mime, size, data, created_at) VALUES(?,?,?,?,?)",
        [hash, mime, buf.length, buf, Date.now()]);
    const sub = (mime.split("/")[1] || "bin").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
    return "/media/" + hash + "." + sub;
}

// Загрузка вложения: клиент присылает data:URL, получает ссылку /media/...
app.post('/api/upload', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    if (!rateLimit('upload:' + email, 30, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто, подождите минуту' });
    const body = req.body || {};
    const raw = String(body.dataUrl || body.file || body.image || '');
    if (!/^data:[^;,]+;base64,/.test(raw)) {
        return res.status(400).json({ error: 'Нужен data:<mime>;base64,<данные>' });
    }
    if (raw.length > 12 * 1024 * 1024) return res.status(413).json({ error: 'Файл больше 12 МБ' });
    const url = saveDataUrl(raw);
    if (!url) return res.status(400).json({ error: 'Не удалось сохранить файл' });
    const name = String(body.name || '').replace(/[\\/]/g, '').slice(0, 120);
    const size = Buffer.byteLength(String(raw.split(',')[1] || ''), 'base64');
    res.json({ success: true, path: url, url: absMedia(url, req), name: name, size: size });
});

app.get('/media/:name', (req, res) => {
    const name = String(req.params.name || "");
    const hash = name.split(".")[0].toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return res.status(404).end();
    db.get("SELECT mime, data FROM media WHERE hash = ?", [hash], (err, row) => {
        if (err || !row) return res.status(404).end();
        res.set("Content-Type", row.mime || "application/octet-stream");
        res.set("Cache-Control", "public, max-age=31536000, immutable");
        res.send(row.data);
    });
});

// --- Токены для мобильного приложения (Bearer) ---
db.run(`CREATE TABLE IF NOT EXISTS api_tokens(
    token TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    created_at INTEGER,
    expires_at INTEGER
)`);

function issueApiToken(email) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const ttl = 1000 * 60 * 60 * 24 * 30; // 30 дней
    db.run("INSERT INTO api_tokens(token, email, created_at, expires_at) VALUES(?,?,?,?)",
        [token, String(email).toLowerCase(), now, now + ttl]);
    return token;
}

// Принимаем Authorization: Bearer <token> и подставляем его как auth_user
app.use((req, res, next) => {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return next();
    const token = header.slice(7).trim();
    if (!token) return next();
    db.get("SELECT email, expires_at FROM api_tokens WHERE token = ?", [token], (err, row) => {
        if (!err && row && (!row.expires_at || row.expires_at > Date.now())) {
            if (!req.cookies) req.cookies = {};
            req.cookies.auth_user = row.email;
            req.apiToken = token;
        }
        next();
    });
});


// --- Сообщения: HTTP-API для мобильного приложения (офлайн-очередь) ---
db.run(`CREATE TABLE IF NOT EXISTS message_keys(
    client_msg_id TEXT PRIMARY KEY,
    msg_id INTEGER,
    kind TEXT,
    created_at INTEGER
)`);
db.run(`CREATE TABLE IF NOT EXISTS read_state(
    email TEXT NOT NULL,
    peer TEXT NOT NULL,
    last_id INTEGER DEFAULT 0,
    updated_at INTEGER,
    PRIMARY KEY (email, peer)
)`);

function apiUser(res, cb) {
    const email = (res.req && res.req.cookies && res.req.cookies.auth_user) || '';
    if (!email) { res.status(401).json({ success: false, message: 'Не авторизован' }); return; }
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, row) => {
        if (err || !row) { res.status(401).json({ success: false, message: 'Не авторизован' }); return; }
        cb(row.username);
    });
}

app.post('/api/messages', (req, res) => {
    const email = req.cookies && req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });

    const body = req.body || {};
    const to = typeof body.to === 'string' ? body.to.trim() : '';
    const groupId = body.groupId ? parseInt(body.groupId, 10) : 0;
    const text = typeof body.text === 'string' ? body.text : (typeof body.message === 'string' ? body.message : '');
    const clientMsgId = typeof body.client_msg_id === 'string' ? body.client_msg_id.slice(0, 64) : '';

    if (!text || text.length > 50000) {
        return res.status(400).json({ success: false, message: 'Пустое или слишком длинное сообщение' });
    }
    if (!groupId && !to) {
        return res.status(400).json({ success: false, message: 'Укажите получателя: to или groupId' });
    }
    if (!groupId && !/^[A-Za-z0-9_.\-]{2,32}$/.test(to)) {
        return res.status(400).json({ success: false, message: 'Некорректное имя получателя' });
    }

    db.get("SELECT username FROM users WHERE email = ?", [email], (e, user) => {
        if (e || !user) return res.status(401).json({ success: false, message: 'Не авторизован' });
        const me = user.username;

        if (!rateLimit('apimsg:' + me, 30, 10 * 1000)) {
            return res.status(429).json({ success: false, message: 'Слишком часто, подождите' });
        }

        const reply = (msgId, kind, duplicate) => {
            const payload = {
                success: true,
                id: msgId,
                kind: kind,
                sender: me,
                receiver: groupId ? null : to,
                group_id: groupId || null,
                timestamp: new Date().toISOString(),
                client_msg_id: clientMsgId || null
            };
            if (duplicate) payload.duplicate = true;
            res.json(payload);
            try {
                if (kind === 'private' && typeof activeConnections !== 'undefined' && activeConnections[to]) {
                    io.to(activeConnections[to]).emit('msg_receive', {
                        id: msgId, from: me, message: text, timestamp: payload.timestamp
                    });
                }
            } catch (ignored) {}
        };

        const insert = () => {
            let encText;
            try {
                encText = encrypt(text);
            } catch (e) {
                return res.status(500).json({ success: false, message: 'Шифрование сообщений не настроено на сервере' });
            }
            if (groupId) {
                db.run("INSERT INTO group_messages (group_id, sender, message) VALUES (?,?,?)",
                    [groupId, me, encText], function (err) {
                        if (err) return res.status(500).json({ success: false, message: 'Ошибка отправки' });
                        const id = this.lastID;
                        if (clientMsgId) {
                            db.run("INSERT OR REPLACE INTO message_keys(client_msg_id,msg_id,kind,created_at) VALUES(?,?,?,?)",
                                [clientMsgId, id, 'group', Date.now()]);
                        }
                        reply(id, 'group', false);
                    });
            } else {
                db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?,?,?)",
                    [me, to, encText], function (err) {
                        if (err) return res.status(500).json({ success: false, message: 'Ошибка отправки' });
                        const id = this.lastID;
                        if (clientMsgId) {
                            db.run("INSERT OR REPLACE INTO message_keys(client_msg_id,msg_id,kind,created_at) VALUES(?,?,?,?)",
                                [clientMsgId, id, 'private', Date.now()]);
                        }
                        reply(id, 'private', false);
                    });
            }
        };

        if (!clientMsgId) return insert();
        db.get("SELECT msg_id, kind FROM message_keys WHERE client_msg_id = ?", [clientMsgId], (e2, row) => {
            if (!e2 && row) return reply(row.msg_id, row.kind, true);
            insert();
        });
    });
});

app.get('/api/messages', (req, res) => {
    const email = req.cookies && req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });

    const chat = String(req.query.chat || '').trim();
    const groupId = req.query.groupId ? parseInt(req.query.groupId, 10) : 0;
    const before = req.query.before ? parseInt(req.query.before, 10) : 0;
    const limit = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200);

    db.get("SELECT username FROM users WHERE email = ?", [email], (e, user) => {
        if (e || !user) return res.status(401).json({ success: false, message: 'Не авторизован' });
        const me = user.username;

        const respond = (err, rows) => {
            if (err) return res.status(500).json({ success: false, message: 'Ошибка чтения' });
            const list = (rows || []).map(r => ({
                id: r.id,
                sender: r.sender,
                receiver: r.receiver || null,
                group_id: r.group_id || null,
                message: decrypt(r.message),
                timestamp: r.timestamp
            })).reverse();
            res.json({ success: true, messages: list, has_more: (rows || []).length === limit });
        };

        if (groupId) {
            db.all("SELECT * FROM group_messages WHERE group_id = ? AND (? = 0 OR id < ?) ORDER BY id DESC LIMIT ?",
                [groupId, before, before, limit], respond);
            return;
        }
        if (!chat) return res.status(400).json({ success: false, message: 'Укажите chat или groupId' });

        db.all(`SELECT * FROM private_messages
                 WHERE ((sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?))
                 AND (? = 0 OR id < ?)
                 AND NOT (sender = 'HYPER Auth' OR receiver = 'HYPER Auth')
                 ORDER BY id DESC LIMIT ?`,
            [me, chat, chat, me, before, before, limit], respond);
    });
});

app.post('/api/read', (req, res) => {
    const email = req.cookies && req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });

    const body = req.body || {};
    const groupId = body.groupId ? parseInt(body.groupId, 10) : 0;
    const chat = String(body.chat || '').trim();
    const lastId = parseInt(body.last_id, 10) || 0;
    const peer = groupId ? 'g:' + groupId : chat;

    if (!peer) return res.status(400).json({ success: false, message: 'Укажите chat или groupId' });

    db.run(`INSERT INTO read_state(email, peer, last_id, updated_at) VALUES(?,?,?,?)
            ON CONFLICT(email, peer) DO UPDATE SET
              last_id = MAX(read_state.last_id, excluded.last_id),
              updated_at = excluded.updated_at`,
        [String(email).toLowerCase(), peer, lastId, Date.now()], (err) => {
            if (err) return res.status(500).json({ success: false, message: 'Ошибка сохранения' });
            res.json({ success: true, peer: peer, last_id: lastId });
        });
});

app.get('/api/read', (req, res) => {
    const email = req.cookies && req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });
    db.all("SELECT peer, last_id, updated_at FROM read_state WHERE email = ?",
        [String(email).toLowerCase()], (err, rows) => {
            if (err) return res.status(500).json({ success: false, message: 'Ошибка чтения' });
            res.json({ success: true, reads: rows || [] });
        });
});

// Обмен cookie-сессии на токен
app.post('/api/auth/token', (req, res) => {
    const email = req.cookies && req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });
    res.json({ success: true, token: issueApiToken(email) });
});

// Выход: отзываем токен текущего клиента
app.post('/api/auth/logout', (req, res) => {
    const token = req.apiToken;
    if (token) db.run("DELETE FROM api_tokens WHERE token = ?", [token]);
    res.json({ success: true });
});


// Прозрачная расшифровка auth-куки: наружу кука зашифрована, внутри приложения — email.
// Старые (незашифрованные) куки продолжают работать, пока пользователь не войдёт заново.
app.use((req, res, next) => {
    const raw = req.cookies && req.cookies.auth_user;
    if (raw && raw.startsWith(AUTH_COOKIE_PREFIX)) {
        const email = decryptAuthCookie(raw);
        if (email) {
            req.cookies.auth_user = email;
        } else {
            delete req.cookies.auth_user;
            res.clearCookie('auth_user');
        }
    }
    next();
});

// Блокировка по IP. Админов не блокируем, чтобы не потерять доступ к управлению.
app.use((req, res, next) => {
    const ip = getClientIp(req);
    if (!ip || !bannedIps.has(ip)) return next();
    const deny = () => res.status(403).type('html').send(
        '<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Доступ заблокирован</title></head>' +
        '<body style="font-family:sans-serif;background:#0e1428;color:#eef0f8;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
        '<div style="max-width:420px;text-align:center;padding:24px"><h1 style="font-size:20px">Доступ заблокирован</h1>' +
        '<p style="color:#9aa7c7">Ваш IP заблокирован администрацией сервиса.</p></div></body></html>'
    );
    const email = req.cookies && req.cookies.auth_user;
    if (!email) return deny();
    db.get("SELECT role, username, twoFactorEnabled FROM users WHERE email = ?", [email], (e, u) => {
        if (u && isAdminUser(u)) return next();
        return deny();
    });
});
app.use(session({
    secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { secure: process.env.COOKIE_SECURE === 'true', httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 }
}));
app.use('/invite', inviteRouter);
app.use(express.static('public', { maxAge: '1h', etag: true }));
app.use('/css', express.static(path.join(__dirname, 'public', 'css'), { maxAge: '1d', etag: true }));
app.use('/js', express.static(path.join(__dirname, 'public', 'js'), { maxAge: '1d', etag: true }));

const avatarColors = ['#00adb5', '#ff5722', '#e91e63', '#9c27b0', '#4caf50', '#ffeb3b', '#3f51b5'];

// --- СТРАНИЦЫ ---
// Поддомен developer.* — сразу страница разработчика
function isDevSubdomain(req) {
    const host = (req.headers.host || '').toLowerCase();
    return host.startsWith('developer.');
}

app.get('/', (req, res) => {
    // Поддомен developer — открываем страницу разработчика без антибота
    if (isDevSubdomain(req)) {
        return res.sendFile(path.join(__dirname, 'public', 'views', 'developer.html'));
    }
    // Антибот: если ещё не проходил проверку в этой сессии — показать страницу проверки
    if (!isHumanCookie(req.cookies.hyper_human)) {
        return res.sendFile(path.join(__dirname, 'public', 'views', 'anti-bot.html'));
    }
    // Уже прошёл проверку (или вошёл в систему) — ведём дальше
    if (req.cookies.auth_user) return res.redirect('/home');
    return res.redirect('/login');
});

// Подтверждение прохождения антибот-проверки: ставим куку.
// ВАЖНО: НЕ httpOnly — иначе фронт не увидит её через document.cookie
// и будет вечный редирект (метка не секретная, это не токен авторизации).
app.post('/api/anti-bot/verify', async (req, res) => {
    if (!rateLimit('antibot:' + getClientIp(req), 20, 60 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много попыток' });
    }
    // Проверка капчи (Turnstile в приоритете, иначе reCAPTCHA). Если ничего не настроено — пропускаем.
    if (process.env.TURNSTILE_SECRET || process.env.RECAPTCHA_SECRET) {
        const ok = await verifyCaptcha(getCaptchaToken(req), getClientIp(req));
        if (!ok) return res.status(400).json({ success: false, message: 'Капча не пройдена' });
    }
    res.cookie('hyper_human', makeHumanCookie(), {
        httpOnly: false,
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE === 'true',
        maxAge: 1000 * 60 * 60 * 24 // 24 часа
    });
    res.json({ success: true });
});

// Согласие на обработку куки (GDPR/152-ФЗ): храним статус
app.post('/api/cookie-consent', (req, res) => {
    const { accepted } = req.body;
    const val = accepted === true ? 'accepted' : 'rejected';
    res.cookie('hyper_consent', val, {
        httpOnly: false, // чтобы JS на фронте мог читать
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE === 'true',
        maxAge: 1000 * 60 * 60 * 24 * 365 // 1 год
    });
    res.json({ success: true, status: val });
});

// Правовые страницы
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'terms.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'privacy.html')));
app.get('/policy', (req, res) => res.redirect('/privacy'));
app.get('/cookie-policy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'cookie-policy.html')));
app.get('/developer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', 'developer.html')));
app.get('/login', (req, res) => {
    // На поддомене developer — сразу страница разработчика
    if (isDevSubdomain(req)) return res.redirect('/developer');
    // сервис закрыт: страница доступна, чтобы показать уведомление
    res.sendFile(path.join(__dirname, 'public', 'views', 'login.html'));
});
app.get('/register', (req, res) => {
    if (isDevSubdomain(req)) return res.redirect('/developer');
    // сервис закрыт: страница доступна, чтобы показать уведомление
    res.sendFile(path.join(__dirname, 'public', 'views', 'register.html'));
});
app.get('/verify', (req, res) => {
    if (!req.cookies.reg_email || !verificationCodes[req.cookies.reg_email]) return res.redirect('/register');
    res.sendFile(path.join(__dirname, 'public', 'views', 'verify.html'));
});
app.get('/home', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
});
app.get('/home/chat/:id', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    const targetUsername = decodeURIComponent(req.params.id);
    db.get("SELECT email FROM users WHERE username = ?", [targetUsername], (err, row) => {
        // Если юзер не найден — проверяем бота (боты — тоже участники чатов)
        if (err || !row) {
            db.get("SELECT id FROM bots WHERE name = ?", [targetUsername], (err2, bot) => {
                if (err2 || !bot) return res.redirect('/404');
                res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
            });
            return;
        }
        res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
    });
});
app.get('/api/sessions', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.json([]);
    res.json(sessions[email] || []);
});
app.get('/home/group/:id', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    const groupId = parseInt(req.params.id);
    db.get("SELECT username FROM users WHERE email = ?", [req.cookies.auth_user], (err, user) => {
        if (err || !user) return res.redirect('/login');
        db.get("SELECT * FROM groups WHERE id = ?", [groupId], (err2, group) => {
            if (err2 || !group) return res.redirect('/home');
            let members = [];
            try { members = JSON.parse(group.members || '[]'); } catch {}
            if (!members.includes(user.username))
                return res.sendFile(path.join(__dirname, 'public', 'views', 'group-denied.html'));
            res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
        });
    });
});
app.get('/home/channel/:id', (req, res) => {
    if (!req.cookies.auth_user) return res.redirect('/login');
    const channelId = parseInt(req.params.id);
    db.get("SELECT * FROM channels WHERE id = ?", [channelId], (err, channel) => {
        if (err || !channel) return res.redirect('/home');
        // Просматривать канал может любой авторизованный
        res.sendFile(path.join(__dirname, 'public', 'views', 'home.html'));
    });
});
app.get('/api/groups/info/:id', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const groupId = parseInt(req.params.id);
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, me) => {
        if (err || !me) return res.status(401).json({ error: 'Не авторизован' });
        db.get("SELECT * FROM groups WHERE id = ?", [groupId], (err2, group) => {
            if (err2 || !group) return res.status(404).json({ error: 'Группа не найдена' });
            let members = [];
            try { members = JSON.parse(group.members || '[]'); } catch {}
            if (!members.includes(me.username)) return res.status(403).json({ error: 'Нет доступа' });

            // Дополнительно: получаем аватарки участников
            if (members.length === 0) {
                return res.json({ id: group.id, name: group.name, creator: group.creator, members: [], memberDetails: [] });
            }
            const ph = members.map(() => '?').join(',');
            db.all(`SELECT username, avatarColor, customAvatar FROM users WHERE username IN (${ph})`, members, (e, rows) => {
                const memberDetails = rows || [];
                res.json({ id: group.id, name: group.name, creator: group.creator, members, memberDetails });
            });
        });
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
app.get('/subscribe', (req, res) => {
    res.status(404).send('Not found');
});
app.get('/404', (req, res) => res.sendFile(path.join(__dirname, 'public', 'views', '404.html')));

// --- СЕССИИ И ПРОФИЛЬ ---
app.post('/api/logout', (req, res) => {
    res.clearCookie('auth_user');
    res.clearCookie('hyper_2fa');
    res.json({ success: true });
});

app.get('/api/me', (req, res) => {
    db.get("SELECT * FROM users WHERE email = ?", [req.cookies.auth_user], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const base = {
            username: user.username, email: user.email, role: user.role,
            avatarColor: user.avatarColor, customAvatar: absMedia(user.customAvatar, req),
            twoFactorEnabled: !!user.twoFactorEnabled, isPremium: !!user.isPremium,
            customStatusText: user.customStatusText, customStatusMedia: user.customStatusMedia,
            animationsEnabled: !!user.animationsEnabled,
            account_type: user.account_type || 'person', bio: user.bio || '', org_logo: user.org_logo || '',
            verified: user.verified || '', isAdmin: user.username === 'Damiry947'
        };
        const friendsEmails = JSON.parse(user.friends || '[]');
        if (friendsEmails.length === 0) {
            return res.json({ ...base, friendsList: [] });
        }
        const placeholders = friendsEmails.map(() => '?').join(',');
        db.all(`SELECT username FROM users WHERE email IN (${placeholders})`, friendsEmails, (err, rows) => {
            const names = rows ? rows.map(r => r.username) : [];
            res.json({ ...base, friendsList: names });
        });
    });
});

app.post('/api/update-profile', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });
    const { username, customAvatar } = req.body;
    if (typeof username !== 'string') return res.status(400).json({ success: false, message: 'Некорректный ник' });
    const clean = username.trim();
    if (clean.length < 2 || clean.length > 32) return res.status(400).json({ success: false, message: 'Ник должен быть от 2 до 32 символов' });
    if (!/^[A-Za-zА-Яа-яЁё0-9_.@-]+$/.test(clean)) return res.status(400).json({ success: false, message: 'Ник содержит недопустимые символы' });

    db.get("SELECT username FROM users WHERE email = ?", [email], (e0, me) => {
        if (e0 || !me) return res.status(401).json({ success: false, message: 'Не авторизован' });
        const reserved = ['HYPER Auth', 'HYPER Support', 'Damiry947', 'sen1x', 'meow'];
        if (reserved.includes(clean) && me.username !== clean) {
            return res.status(403).json({ success: false, message: 'Этот ник зарезервирован' });
        }
        db.run("UPDATE users SET username = ?, customAvatar = ? WHERE email = ?",
            [clean, (String(customAvatar || '').startsWith('data:') ? (saveDataUrl(customAvatar) || customAvatar) : (customAvatar || '')), email], (err) => {
            if (err) return res.status(400).json({ success: false, message: 'Такой ник уже занят' });
            res.json({ success: true });
        });
    });
});

// --- 2FA ---
app.post('/api/2fa/setup', async (req, res) => {
    db.get("SELECT email, username FROM users WHERE email = ?", [req.cookies.auth_user], async (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const accountLabel = 'HYPER:' + (user.username || user.email);
        const secret = speakeasy.generateSecret({ name: accountLabel, issuer: 'HYPER' });
        db.run("UPDATE users SET twoFactorSecret = ? WHERE email = ?", [secret.base32, req.cookies.auth_user], async (dbErr) => {
            if (dbErr) return res.status(500).json({ error: 'Ошибка сохранения' });
            try {
                const qrCodeImageUrl = await QRCode.toDataURL(secret.otpauth_url);
                res.json({ success: true, qrCode: qrCodeImageUrl, secret: secret.base32 });
            } catch { res.status(500).json({ success: false, message: 'Ошибка QR-кода' }); }
        });
    });
});

app.post('/api/2fa/verify-toggle', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const { token, enable, password } = req.body;
    db.get("SELECT twoFactorSecret, twoFactorEnabled, password FROM users WHERE email = ?", [email], async (err, user) => {
        if (!user) return res.status(401).json({ error: 'Не авторизован' });
        if (!enable) {
            if (!user.twoFactorEnabled) return res.json({ success: true, message: '2FA уже отключена.' });
            // Отключение 2FA требует подтверждения: код из приложения или пароль
            let ok = false;
            if (token && user.twoFactorSecret) {
                ok = speakeasy.totp.verify({ secret: user.twoFactorSecret, encoding: 'base32', token, window: 1 });
            }
            if (!ok && password) {
                try { ok = await bcrypt.compare(password, user.password); }
                catch { ok = (password === user.password); }
            }
            if (!ok) return res.status(400).json({ success: false, message: 'Подтвердите отключение кодом 2FA или паролем' });
            db.run("UPDATE users SET twoFactorEnabled = 0, twoFactorSecret = '' WHERE email = ?", [email], () => {
                return res.json({ success: true, message: '2FA отключена.' });
            });
            return;
        }
        const verified = speakeasy.totp.verify({ secret: user.twoFactorSecret, encoding: 'base32', token, window: 1 });
        if (verified) {
            db.run("UPDATE users SET twoFactorEnabled = 1 WHERE email = ?", [email], (dbErr) => {
                if (dbErr) return res.status(500).json({ success: false, message: 'Ошибка БД' });
                res.json({ success: true, message: '2FA активирована!' });
            });
        } else {
            res.status(400).json({ success: false, message: 'Неверный код!' });
        }
    });
});

// --- ДРУЗЬЯ ---
app.get('/api/friends/list', (req, res) => {
    db.get("SELECT friends, incomingRequests FROM users WHERE email = ?", [req.cookies.auth_user], (err, row) => {
        if (err || !row) return res.json({ friends: [], incoming: [], outgoing: [] });
        const fList = JSON.parse(row.friends || '[]');
        const incList = JSON.parse(row.incomingRequests || '[]');
        const loadUsers = (emails, callback) => {
            if (emails.length === 0) return callback([]);
            const ph = emails.map(() => '?').join(',');
            db.all(`SELECT email, username, avatarColor, customAvatar FROM users WHERE email IN (${ph})`, emails, (err, rows) => callback(rows || []));
        };
        loadUsers(fList, (friendsRes) => {
            loadUsers(incList, (incomingRes) => {
                db.get("SELECT username FROM users WHERE email = ?", [req.cookies.auth_user], (e0, meRow) => {
                    const meName = meRow ? meRow.username : '';
                    const finish = () => res.json({ friends: friendsRes, incoming: incomingRes, outgoing: [] });
                    if (!friendsRes.length) return finish();
                    let pending = friendsRes.length;
                    friendsRes.forEach((fr) => {
                        db.get("SELECT MAX(timestamp) AS t FROM private_messages WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)",
                            [meName, fr.username, fr.username, meName], (e1, r1) => {
                                fr.last_message_at = (r1 && r1.t) ? r1.t : null;
                                if (--pending === 0) finish();
                            });
                    });
                });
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
    const { targetUsername } = req.body;
    if (!myEmail) return res.status(401).json({ success: false });
    db.get("SELECT * FROM users WHERE username = ?", [targetUsername], (err, senderUser) => {
        if (err || !senderUser) return res.status(404).json({ success: false });
        db.get("SELECT * FROM users WHERE email = ?", [myEmail], (err2, meUser) => {
            if (err2 || !meUser) return res.status(401).json({ success: false });
            const myIncoming = JSON.parse(meUser.incomingRequests || '[]');
            if (!myIncoming.includes(senderUser.email)) return res.status(400).json({ success: false });
            const myFriends = JSON.parse(meUser.friends || '[]');
            const theirFriends = JSON.parse(senderUser.friends || '[]');
            if (!myFriends.includes(senderUser.email)) myFriends.push(senderUser.email);
            if (!theirFriends.includes(myEmail)) theirFriends.push(myEmail);
            const newMyIncoming = myIncoming.filter(e => e !== senderUser.email);
            const theirOutgoing = JSON.parse(senderUser.outgoingRequests || '[]').filter(e => e !== myEmail);
            db.run("UPDATE users SET friends = ?, incomingRequests = ? WHERE email = ?",
                [JSON.stringify(myFriends), JSON.stringify(newMyIncoming), myEmail], (e1) => {
                    db.run("UPDATE users SET friends = ?, outgoingRequests = ? WHERE email = ?",
                        [JSON.stringify(theirFriends), JSON.stringify(theirOutgoing), senderUser.email], (e2) => {
                            if (e1 || e2) return res.status(500).json({ success: false });
                            res.json({ success: true, message: 'Заявка принята!' });
                        });
                });
        });
    });
});

app.post('/api/friends/reject', (req, res) => {
    const myEmail = req.cookies.auth_user;
    const { targetUsername } = req.body;
    if (!myEmail || !targetUsername) return res.status(400).json({ success: false });
    db.get("SELECT * FROM users WHERE username = ?", [targetUsername], (err, senderUser) => {
        if (err || !senderUser) return res.status(404).json({ success: false });
        db.get("SELECT incomingRequests FROM users WHERE email = ?", [myEmail], (err2, meUser) => {
            if (err2 || !meUser) return res.status(401).json({ success: false });
            const myIncoming = JSON.parse(meUser.incomingRequests || '[]').filter(e => e !== senderUser.email);
            const theirOutgoing = JSON.parse(senderUser.outgoingRequests || '[]').filter(e => e !== myEmail);
            db.run("UPDATE users SET incomingRequests = ? WHERE email = ?", [JSON.stringify(myIncoming), myEmail], () => {
                db.run("UPDATE users SET outgoingRequests = ? WHERE email = ?", [JSON.stringify(theirOutgoing), senderUser.email], () => {
                    res.json({ success: true });
                });
            });
        });
    });
});

app.post('/api/friends/delete', (req, res) => {
    const { friendUsername, friendEmail, targetEmail, email } = req.body;
    const myEmail = req.cookies.auth_user;
    if (!myEmail) return res.status(401).json({ success: false });
    const anyIdentifier = friendUsername || friendEmail || targetEmail || email;
    if (!anyIdentifier) return res.status(400).json({ success: false });
    db.get("SELECT email, friends FROM users WHERE email = ?", [myEmail], (err, myRow) => {
        if (err || !myRow) return res.status(500).json({ success: false });
        db.get("SELECT email, friends FROM users WHERE username = ? OR email = ?", [anyIdentifier, anyIdentifier], (err2, friendRow) => {
            if (err2 || !friendRow) return res.status(404).json({ success: false });
            const resolvedFriendEmail = friendRow.email;
            if (myEmail === resolvedFriendEmail) return res.status(400).json({ success: false });
            let myFriends = [];
            let targetFriends = [];
            try { myFriends = JSON.parse(myRow.friends || '[]'); } catch { myFriends = []; }
            try { targetFriends = JSON.parse(friendRow.friends || '[]'); } catch { targetFriends = []; }
            myFriends = myFriends.filter(item => item !== resolvedFriendEmail);
            targetFriends = targetFriends.filter(item => item !== myEmail);
            db.run("UPDATE users SET friends = ? WHERE email = ?", [JSON.stringify(myFriends), myEmail], (e1) => {
                if (e1) return res.status(500).json({ success: false });
                db.run("UPDATE users SET friends = ? WHERE email = ?", [JSON.stringify(targetFriends), resolvedFriendEmail], (e2) => {
                    if (e2) return res.status(500).json({ success: false });
                    return res.json({ success: true, message: "Друг удалён!" });
                });
            });
        });
    });
});

// --- ПРЕМИУМ (отключено: подписка HYPER+ убрана из сервиса) ---
app.post('/api/premium/update', (req, res) => {
    res.status(404).json({ success: false, message: 'Функция недоступна' });
});

app.post('/api/premium/activate', (req, res) => {
    res.status(404).json({ success: false, message: 'Функция недоступна' });
});

// --- РЕАКЦИИ ---
app.get('/api/reactions/:type/:id', (req, res) => {
    if (!req.cookies.auth_user) return res.status(401).json({ reactions: {} });
    const { type, id } = req.params;
    db.all("SELECT emoji, username FROM message_reactions WHERE message_id = ? AND message_type = ?",
        [parseInt(id), type], (err, rows) => {
            if (err) return res.json({ reactions: {} });
            const grouped = {};
            (rows || []).forEach(r => {
                if (!grouped[r.emoji]) grouped[r.emoji] = [];
                grouped[r.emoji].push(r.username);
            });
            res.json({ reactions: grouped });
        });
});

app.post('/api/reactions/toggle', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (!user) return res.status(401).json({ error: 'Не авторизован' });
        const { messageId, messageType, emoji } = req.body;
        const username = user.username;
        db.get("SELECT id FROM message_reactions WHERE message_id = ? AND message_type = ? AND username = ? AND emoji = ?",
            [messageId, messageType, username, emoji], (err2, row) => {
                if (row) {
                    db.run("DELETE FROM message_reactions WHERE id = ?", [row.id], () => {
                        res.json({ success: true, action: 'removed' });
                    });
                } else {
                    db.run("INSERT INTO message_reactions (message_id, message_type, username, emoji) VALUES (?, ?, ?, ?)",
                        [messageId, messageType, username, emoji], (err3) => {
                            res.json({ success: !err3, action: 'added' });
                        });
                }
            });
    });
});

// --- РЕГИСТРАЦИЯ И АВТОРИЗАЦИЯ ---
app.post('/api/register', async (req, res) => {
    if (true) return res.status(503).json({ success: false, error: 'Сервис временно недоступен: заявление в Роскомнадзор подаётся' });
    if (!rateLimit('register:' + getClientIp(req), 5, 60 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много регистраций с этого адреса. Подождите час.' });
    }
    const captchaOk = await verifyCaptcha(getCaptchaToken(req), getClientIp(req));
    if (!captchaOk) {
        return res.status(400).json({ success: false, message: 'Проверка капчи не пройдена. Обновите страницу.' });
    }
    const { username, email, password, consent, age18, terms } = req.body;
    if (age18 !== true && age18 !== 'true') {
        return res.status(400).json({ success: false, message: 'Регистрация доступна только с 18 лет.' });
    }
    if (terms !== true && terms !== 'true') {
        return res.status(400).json({ success: false, message: 'Нужно принять Пользовательское соглашение.' });
    }
    if (consent !== true && consent !== 'true') {
        return res.status(400).json({ success: false, message: 'Нужно согласие на обработку персональных данных.' });
    }
    // Минимальные проверки данных до обращения к БД
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Некорректный email!' });
    }
    if (!username || username.length < 2 || username.length > 32) {
        return res.status(400).json({ success: false, message: 'Имя пользователя от 2 до 32 символов!' });
    }
    if (!password || password.length < 6) {
        return res.status(400).json({ success: false, message: 'Пароль минимум 6 символов!' });
    }
    db.get("SELECT email FROM users WHERE email = ?", [email], async (err, row) => {
        if (row) return res.status(400).json({ success: false, message: 'Email занят!' });
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        verificationCodes[email] = { code, expires: Date.now() + 10 * 60 * 1000, attempts: 0 };
        const randColor = avatarColors[Math.floor(Math.random() * avatarColors.length)];
        const mailOptions = buildCodeMail(email, 'Код для входа в HYPER', code,
            'Введите этот код в приложении или на сайте, чтобы подтвердить аккаунт.',
            'Введите этот код в приложении или на сайте, чтобы подтвердить аккаунт.');
        let emailSent = false;
          try {
              await mailTransporter.sendMail(mailOptions);
              emailSent = true;
          } catch(e) {
              console.error('SMTP error:', e.message);
              // Код НЕ печатаем полностью — только последние 3 цифры как подсказку.
              // Полный код виден на странице /verify (введённые данные не логируются).
              const masked = String(code || '').replace(/./g, '*').slice(0, 3) + (code ? code.slice(-3) : '');
              console.log('📋 Код верификации (замаскирован): ***' + (code ? code.slice(-3) : ''));
              console.log('   Полный код выводится только при входе на /verify.');
          }

          // Пароли — ТОЛЬКО bcrypt (bcrypt — обязательная зависимость)
          const hashedPassword = await bcrypt.hash(password, 10);

          // Всегда требуем верификацию — не делаем авто-подтверждение при сбое SMTP
          db.run("INSERT INTO users (email, username, password, avatarColor, isVerified) VALUES (?, ?, ?, ?, ?)",
              [email, username, hashedPassword, randColor, 0], (err) => {
              if (err) return res.status(400).json({ success: false, message: 'Имя пользователя занято!' });
              res.cookie('reg_email', email, { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', maxAge: 1000 * 60 * 30 });
              if (!emailSent) {
                  // SMTP не настроен — код в консоли, пользователь идёт на /verify
                  return res.json({ success: true, smtpFailed: true, message: 'Код выведен в консоль сервера. Введите его на странице верификации.' });
              }
              res.json({ success: true, message: 'Код отправлен на почту' });
          });
    });
});


// Повторная отправка кода подтверждения для неподтверждённого аккаунта
app.post('/api/resend-verification', (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Укажите корректную почту.' });
    }
    if (!rateLimit('resend:' + getClientIp(req), 5, 10 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком часто. Подождите несколько минут.' });
    }
    db.get("SELECT email, isVerified FROM users WHERE email = ?", [email], async (err, user) => {
        if (err || !user) {
            return res.status(404).json({ success: false, message: 'Аккаунт с такой почтой не найден.' });
        }
        if (user.isVerified) {
            return res.status(400).json({ success: false, message: 'Аккаунт уже подтверждён — просто войдите.' });
        }
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        verificationCodes[email] = { code, expires: Date.now() + 10 * 60 * 1000, attempts: 0 };
        res.cookie('reg_email', email, {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.COOKIE_SECURE === 'true',
            maxAge: 1000 * 60 * 30
        });
        try {
            await mailTransporter.sendMail(buildCodeMail(email, 'Код для входа в HYPER', code,
                'Введите этот код, чтобы подтвердить аккаунт.',
                'Введите этот код, чтобы подтвердить аккаунт.'));
        } catch (e) {
            console.error('resend smtp:', e.message);
            return res.status(500).json({ success: false, message: 'Не удалось отправить письмо. Попробуйте позже.' });
        }
        res.json({ success: true, message: 'Код отправлен на почту.' });
    });
});

app.post('/api/verify', (req, res) => {
    const { code } = req.body;
    const email = req.cookies.reg_email;
    if (!email) return res.status(400).json({ success: false, message: 'Неверный код!' });
    if (!rateLimit('verify:' + getClientIp(req), 10, 10 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много попыток. Попробуйте позже.' });
    }
    const entry = verificationCodes[email];
    if (!entry || entry.expires < Date.now()) {
        delete verificationCodes[email];
        return res.status(400).json({ success: false, message: 'Код истёк. Зарегистрируйтесь снова.' });
    }
    entry.attempts = (entry.attempts || 0) + 1;
    if (entry.attempts > 10) {
        delete verificationCodes[email];
        return res.status(429).json({ success: false, message: 'Слишком много неверных попыток. Зарегистрируйтесь снова.' });
    }
    if (entry.code !== String(code)) return res.status(400).json({ success: false, message: 'Неверный код!' });
    delete verificationCodes[email];
    db.run("UPDATE users SET isVerified = 1 WHERE email = ?", [email], () => {
        res.clearCookie('reg_email');
        setAuthCookie(res, email);
        res.json({ success: true, token: issueApiToken(email) });
    });
});

function registerLoginSession(email, username, ip, userAgent) {
    const sessionId = crypto.randomBytes(16).toString('hex');
    const ua = useragent.parse(userAgent || '');
    const device = `${ua.family} на ${ua.os.family}`;
    const platform = ua.os.family.toLowerCase().includes('android') ? 'android'
        : ua.os.family.toLowerCase().includes('ios') ? 'ios'
        : ua.os.family.toLowerCase().includes('windows') ? 'windows' : 'desktop';
    if (!sessions[email]) sessions[email] = [];
    sessions[email].push({ id: sessionId, ip, device, platform, timestamp: new Date().toISOString() });

    const authMsg = JSON.stringify({ type: 'auth_notification', ip, timestamp: new Date().toISOString() });
    db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
        ['HYPER Auth', username, encrypt(authMsg)]);

    setTimeout(() => {
        if (activeConnections[username]) {
            io.to(activeConnections[username]).emit('hyper_auth_notification', { ip });
        }
    }, 2000);
}

// Публичная конфигурация (без секретов)
app.get('/api/public-config', (req, res) => {
    res.json({
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || '0x4AAAAAAFfTDTCIQzVCtbch',
        recaptchaSiteKey: process.env.RECAPTCHA_SITE_KEY || ''
    });
});

app.post('/api/login', async (req, res) => {
    if (true) return res.status(503).json({ success: false, error: 'Сервис временно недоступен: заявление в Роскомнадзор подаётся' });
    const ip = getClientIp(req);
    const rlKey = 'login:' + ip;
    if (!rateLimit(rlKey, 10, 10 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много попыток входа. Подождите 10 минут.' });
    }
    // Проверка капчи (Turnstile или reCAPTCHA — что настроено)
    const captchaToken = getCaptchaToken(req);
    const captchaOk = await verifyCaptcha(captchaToken, ip);
    if (!captchaOk) {
        return res.status(400).json({ success: false, message: 'Капча не пройдена. Обновите страницу и попробуйте снова.' });
    }
    const { email, password } = req.body;
    db.get("SELECT * FROM users WHERE email = ?", [email], async (err, user) => {
        if (err || !user) return res.status(400).json({ success: false, message: 'Неверный email или пароль!' });
        if (!user.isVerified) return res.status(400).json({ success: false, message: 'Аккаунт не подтверждён!' });

        let passwordMatch = false;
        try {
            passwordMatch = await bcrypt.compare(password, user.password);
        } catch {
            // Сравнение хэшей bcrypt не должно падать; если пароль в БД — не bcrypt-хэш —
            // это легаси-аккаунт с открытым паролем, сравниваем напрямую.
            passwordMatch = (password === user.password);
        }

        if (!passwordMatch) return res.status(400).json({ success: false, message: 'Неверный пароль!' });

        // Тестовые аккаунты могут входить без кода из письма
        if (Number(user.login_without_code) === 1) {
            setLoginTicket(res, user.email);
            if (user.twoFactorEnabled) return res.json({ success: true, require2fa: true });
            db.run("UPDATE users SET last_ip = ? WHERE email = ?", [ip, user.email]);
            registerLoginSession(user.email, user.username, ip, req.headers['user-agent']);
            setAuthCookie(res, user.email);
            res.clearCookie('hyper_login_ok');
            res.clearCookie('hyper_2fa');
            return res.json({ success: true, token: issueApiToken(user.email) });
        }

        // Код подтверждения на почту (первый фактор после пароля)
        if (!rateLimit('logincode:' + String(email).toLowerCase(), 5, 10 * 60 * 1000)) {
            return res.status(429).json({ success: false, message: 'Код уже отправлен. Подождите пару минут.' });
        }
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        loginCodes[String(email).toLowerCase()] = { code, expires: Date.now() + 10 * 60 * 1000, attempts: 0 };
        try {
            await sendLoginCode(email, code);
        } catch (e) {
            delete loginCodes[String(email).toLowerCase()];
            console.error('SMTP login code error:', e.message);
            return res.status(500).json({ success: false, message: 'Не удалось отправить код на почту. Попробуйте позже.' });
        }
        return res.json({ success: true, requireEmailCode: true, email: user.email });
    });
});

// Проверка кода из письма. Если у аккаунта включена 2FA — дальше запрос кода из приложения
app.post('/api/login-email-code', (req, res) => {
    const ip = getClientIp(req);
    if (!rateLimit('logincodecheck:' + ip, 20, 10 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много попыток. Подождите.' });
    }
    const email = String((req.body && req.body.email) || '').trim();
    const code = String((req.body && req.body.code) || '').trim();
    const key = email.toLowerCase();
    const entry = loginCodes[key];
    if (!entry || entry.expires < Date.now()) {
        delete loginCodes[key];
        return res.status(400).json({ success: false, message: 'Код истёк. Войдите заново.' });
    }
    entry.attempts = (entry.attempts || 0) + 1;
    if (entry.attempts > 10) {
        delete loginCodes[key];
        return res.status(429).json({ success: false, message: 'Слишком много неверных попыток. Войдите заново.' });
    }
    if (entry.code !== code) {
        return res.status(400).json({ success: false, message: 'Неверный код из письма' });
    }
    delete loginCodes[key];

    db.get("SELECT * FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(400).json({ success: false, message: 'Пользователь не найден' });
        setLoginTicket(res, user.email);
        if (user.twoFactorEnabled) {
            return res.json({ success: true, require2fa: true });
        }
        db.run("UPDATE users SET last_ip = ? WHERE email = ?", [ip, user.email]);
        registerLoginSession(user.email, user.username, ip, req.headers['user-agent']);
        setAuthCookie(res, user.email);
        res.clearCookie('hyper_login_ok');
        res.clearCookie('hyper_2fa');
        res.json({ success: true, token: issueApiToken(user.email) });
    });
});

app.post('/api/login-2fa', (req, res) => {
    const ip = getClientIp(req);
    if (!rateLimit('login2fa:' + ip, 10, 10 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много попыток. Подождите 10 минут.' });
    }
    const { email, token } = req.body;
    if (!hasLoginTicket(req, email)) {
        return res.status(400).json({ success: false, message: 'Сначала подтвердите код из письма' });
    }
    db.get("SELECT * FROM users WHERE email = ?", [email], (err, user) => {
        if (!user) return res.status(400).json({ success: false, message: 'Пользователь не найден' });
        const verified = speakeasy.totp.verify({ secret: user.twoFactorSecret, encoding: 'base32', token, window: 1 });
        if (!verified) return res.status(400).json({ success: false, message: 'Неверный код 2FA' });

        db.run("UPDATE users SET last_ip = ? WHERE email = ?", [ip, email]);
        registerLoginSession(email, user.username, ip, req.headers['user-agent']);
        setAuthCookie(res, email);
        setTwofaCookie(res, email);
        res.clearCookie('hyper_login_ok');
        res.json({ success: true });
    });
});

app.post('/api/sessions/close', (req, res) => {
    const email = req.cookies.auth_user;
    const { sessionId } = req.body;
    if (!email) return res.status(401).json({ success: false });
    if (sessions[email]) {
        sessions[email] = sessions[email].filter(s => s.id !== sessionId);
    }
    res.json({ success: true });
});

// --- ВХОД ЧЕРЕЗ ORBIT ID (единый аккаунт экосистемы) ---
const ORBIT_BASE_URL = (process.env.ORBIT_BASE_URL || 'https://orbit-id.ru').replace(/\/+$/, '');
const ORBIT_CLIENT_ID = process.env.ORBIT_CLIENT_ID || 'hyper';
const ORBIT_CLIENT_SECRET = process.env.ORBIT_CLIENT_SECRET || '';
const ORBIT_REDIRECT_URI = process.env.ORBIT_REDIRECT_URI || 'https://hyper-messenger.ru/orbit-callback';

function orbitStateCookieOptions(maxAge) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE === 'true',
        maxAge: maxAge || 10 * 60 * 1000
    };
}

function transliterateUsername(source) {
    const map = {
        'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh',
        'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o',
        'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts',
        'ч': 'ch', 'ш': 'sh', 'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya'
    };
    return String(source || '').toLowerCase()
        .split('').map(ch => (map[ch] !== undefined ? map[ch] : ch)).join('')
        .replace(/[^a-z0-9._-]/g, '')
        .replace(/^[._-]+|[._-]+$/g, '');
}

app.get('/orbit-login', (req, res) => {
    res.status(404).send('Not found');
});

app.get('/orbit-callback', async (req, res) => {
    const fail = (code) => res.redirect('/login?orbit=' + encodeURIComponent(code));
    const { code, state } = req.query;
    const expectedState = req.cookies.orbit_state;
    res.clearCookie('orbit_state');

    if (!ORBIT_CLIENT_SECRET) return fail('not_configured');
    if (req.query.error) return fail('denied');
    if (!code || !state || !expectedState || state !== expectedState) return fail('state');

    let payload = null;
    try {
        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: ORBIT_CLIENT_ID,
            client_secret: ORBIT_CLIENT_SECRET,
            code: String(code),
            redirect_uri: ORBIT_REDIRECT_URI
        });
        const resp = await axios.post(ORBIT_BASE_URL + '/oauth/token', body.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000
        });
        payload = resp.data;
    } catch (e) {
        console.error('🔴 Orbit token exchange:', e.message);
        return fail('token');
    }

    const orbitUser = payload && payload.user;
    const email = orbitUser && orbitUser.email ? String(orbitUser.email).trim().toLowerCase() : '';
    if (!email) return fail('no_email');

    const finishLogin = (user) => {
        const ip = getClientIp(req);
        db.run("UPDATE users SET last_ip = ? WHERE email = ?", [ip, user.email]);
        registerLoginSession(user.email, user.username, ip, req.headers['user-agent']);
        setAuthCookie(res, user.email);
        return res.redirect('/home');
    };

    db.get("SELECT * FROM users WHERE lower(email) = ?", [email], (err, existing) => {
        if (err) return fail('db');
        if (existing) return finishLogin(existing);

        const base = transliterateUsername(orbitUser.display_name || email.split('@')[0]) || 'orbit';
        const colors = ['#00adb5', '#5b7cfa', '#8b5cf6', '#23a55a', '#f59e0b', '#ef4444'];
        let attempt = 0;

        const createUser = () => {
            if (attempt > 50) return fail('db');
            const username = attempt === 0 ? base.slice(0, 24) : (base.slice(0, 20) + attempt);
            db.get("SELECT 1 FROM users WHERE lower(username) = lower(?)", [username], (e2, clash) => {
                if (e2) return fail('db');
                if (clash) { attempt += 1; return createUser(); }
                const randomPassword = crypto.randomBytes(32).toString('hex');
                bcrypt.hash(randomPassword, 10, (e3, hash) => {
                    if (e3) return fail('db');
                    const color = colors[Math.floor(Math.random() * colors.length)];
                    db.run(
                        "INSERT INTO users (email, username, password, avatarColor, isVerified) VALUES (?, ?, ?, ?, 1)",
                        [email, username, hash, color],
                        function (e4) {
                            if (e4) {
                                console.error('🔴 Orbit signup:', e4.message);
                                return fail('db');
                            }
                            db.get("SELECT * FROM users WHERE id = ?", [this.lastID], (e5, created) => {
                                if (e5 || !created) return fail('db');
                                finishLogin(created);
                            });
                        }
                    );
                });
            });
        };
        createUser();
    });
});

// --- СМЕНА ПАРОЛЯ ---
app.post('/api/change-password', async (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ success: false, message: 'Заполните все поля' });
    if (String(newPassword).length < 6) return res.status(400).json({ success: false, message: 'Пароль минимум 6 символов' });

    db.get("SELECT password, username FROM users WHERE email = ?", [email], async (err, user) => {
        if (err || !user) return res.status(401).json({ success: false, message: 'Не авторизован' });

        // Проверяем текущий пароль
        let match = false;
        try { match = await bcrypt.compare(currentPassword, user.password); }
        catch { match = (currentPassword === user.password); }
        if (!match) return res.status(400).json({ success: false, message: 'Текущий пароль неверен' });

        // Хэшируем новый
        const hashed = await bcrypt.hash(newPassword, 10);
        // Смена пароля отзывает все API-токены пользователя
        db.run("DELETE FROM api_tokens WHERE email = ?", [String(email).toLowerCase()]);
        db.run("UPDATE users SET password = ? WHERE email = ?", [hashed, email], (dbErr) => {
            if (dbErr) return res.status(500).json({ success: false, message: 'Ошибка сохранения' });
            // Уведомление ботом HYPER Auth
            const authMsg = JSON.stringify({ type: 'password_changed', timestamp: new Date().toISOString() });
            db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
                ['HYPER Auth', user.username, encrypt(authMsg)]);
            res.json({ success: true, message: 'Пароль изменён' });
        });
    });
});

// --- УДАЛЕНИЕ АККАУНТА (через код подтверждения) ---
app.post('/api/delete-account/request', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });
    db.get("SELECT email FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ success: false, message: 'Не авторизован' });
        // Генерируем код (6 цифр) и отправляем на почту
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        deleteAccountCodes[email] = { code, expires: Date.now() + 10 * 60 * 1000 };
        const mailOptions = buildCodeMail(email, 'Удаление аккаунта HYPER', code,
            'Код для удаления аккаунта. Если вы не запрашивали удаление — проигнорируйте письмо.',
            'Код для удаления аккаунта. Если вы не запрашивали удаление — проигнорируйте письмо.');
        mailTransporter.sendMail(mailOptions, (smtpErr) => {
            if (smtpErr) {
                console.error('SMTP error (delete):', smtpErr.message);
                return res.status(500).json({ success: false, message: 'Не удалось отправить код. Проверьте настройки SMTP.' });
            }
            res.json({ success: true, message: 'Код отправлен на почту' });
        });
    });
});

app.post('/api/delete-account/confirm', async (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ success: false, message: 'Не авторизован' });
    if (!rateLimit('delacc:' + getClientIp(req), 10, 10 * 60 * 1000)) {
        return res.status(429).json({ success: false, message: 'Слишком много попыток. Попробуйте позже.' });
    }
    const { code, password } = req.body;
    if (!code) return res.status(400).json({ success: false, message: 'Введите код' });
    const entry = deleteAccountCodes[email];
    if (!entry || entry.expires < Date.now()) {
        return res.status(400).json({ success: false, message: 'Код недействителен или истёк' });
    }
    if (entry.code !== String(code)) {
        return res.status(400).json({ success: false, message: 'Неверный код' });
    }

    db.get("SELECT password, username FROM users WHERE email = ?", [email], async (err, user) => {
        if (err || !user) return res.status(401).json({ success: false, message: 'Не авторизован' });
        // Дополнительно требуем пароль
        if (password) {
            let match = false;
            try { match = await bcrypt.compare(password, user.password); }
            catch { match = (password === user.password); }
            if (!match) return res.status(400).json({ success: false, message: 'Неверный пароль' });
        }

        const username = user.username;
        delete deleteAccountCodes[email];
        delete sessions[email];

        // Удаляем данные пользователя
        db.serialize(() => {
            db.run("DELETE FROM private_messages WHERE sender = ? OR receiver = ?", [username, username]);
            db.run("DELETE FROM favorites WHERE owner = ?", [email]);
            db.run("DELETE FROM friends WHERE user_id = (SELECT id FROM users WHERE email = ?)", [email]);
            db.run("DELETE FROM group_messages WHERE sender = ?", [username]);
            // Удаляем из списков друзей других пользователей
            db.all("SELECT email FROM users WHERE email != ?", [email], (errAll, others) => {
                if (errAll || !others) return;
                others.forEach(o => {
                    db.get("SELECT friends, incomingRequests, outgoingRequests FROM users WHERE email = ?", [o.email], (e, r) => {
                        if (e || !r) return;
                        const newFriends = JSON.parse(r.friends || '[]').filter(f => f !== email);
                        const newInc = JSON.parse(r.incomingRequests || '[]').filter(f => f !== email);
                        const newOut = JSON.parse(r.outgoingRequests || '[]').filter(f => f !== email);
                        db.run("UPDATE users SET friends = ?, incomingRequests = ?, outgoingRequests = ? WHERE email = ?",
                            [JSON.stringify(newFriends), JSON.stringify(newInc), JSON.stringify(newOut), o.email]);
                    });
                });
            });
            // Наконец, сам пользователь (включая группы, где он участник — не трогаем группы, просто удаляем юзера)
            db.run("DELETE FROM users WHERE email = ?", [email], (delErr) => {
                if (delErr) return res.status(500).json({ success: false, message: 'Ошибка удаления' });
                res.clearCookie('auth_user');
                res.clearCookie('reg_email');
                res.json({ success: true, message: 'Аккаунт удалён' });
            });
        });
    });
});

// --- ONLINE STATUS ---
// ICE-конфигурация для WebRTC-звонков (временные креды TURN)
app.get('/api/call/config', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const secret = process.env.TURN_SECRET || '';
    const host = process.env.TURN_HOST || '31.56.211.174';
    const ttl = 3600;
    const iceServers = [{ urls: ['stun:' + host + ':3478'] }];
    if (secret) {
        const username = Math.floor(Date.now() / 1000) + ttl + ':hyper';
        const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
        iceServers.push({
            urls: [
                'turn:' + host + ':3478?transport=udp',
                'turn:' + host + ':3478?transport=tcp'
            ],
            username: username,
            credential: credential
        });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ iceServers: iceServers, ttl: ttl, turnEnabled: !!secret });
});

// Страница капчи для мобильного приложения: решает виджет и возвращает токен в приложение
function renderCaptchaPage(cbUrl) {
    const siteKey = process.env.TURNSTILE_SITE_KEY || '0x4AAAAAAFfTDTCIQzVCtbch';
    const target = /^(hyper:\/\/|https:\/\/)/i.test(String(cbUrl || '')) ? cbUrl : 'hyper://captcha';
    return '<!doctype html><html lang="ru"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<title>Проверка · HYPER</title>'
        + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
        + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
        + 'background:#0f1115;color:#e8eaed;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif}'
        + '.box{padding:28px 24px;background:#161a21;border-radius:16px;text-align:center;max-width:360px}'
        + 'h1{font-size:17px;margin:0 0 6px}p{font-size:13px;color:#9aa0a6;margin:0 0 18px}'
        + '.st{font-size:12px;color:#6b7280;margin-top:14px}</style></head><body>'
        + '<div class="box"><h1>Подтвердите, что вы человек</h1>'
        + '<p>Проверка займёт пару секунд</p>'
        + '<div class="cf-turnstile" data-sitekey="' + siteKey + '" data-theme="dark" data-callback="hyperDone"></div>'
        + '<div class="st" id="st"></div></div>'
        + '<script>'
        + 'function hyperDone(t){var u=' + JSON.stringify(target) + ';'
        + 'document.getElementById("st").textContent="Готово, возвращаемся…";'
        + 'try{if(window.HyperCaptcha&&window.HyperCaptcha.onToken)window.HyperCaptcha.onToken(t);}catch(e){}'
        + 'setTimeout(function(){window.location.href=u+(u.indexOf("?")>=0?"&":"?")+"token="+encodeURIComponent(t);},250);}'
        + '</script></body></html>';
}

function captchaPageHandler(req, res) {
    const fromQuery = req.query && req.query.cb;
    const fromBody = req.body && req.body.cb;
    const cb = String(fromQuery || fromBody || 'hyper://captcha');
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(renderCaptchaPage(cb));
}
app.get('/api/captcha/page', captchaPageHandler);
app.post('/api/captcha/page', captchaPageHandler);

// Абсолютные ссылки на медиа для мобильного приложения
function absMedia(url, req) {
    const v = String(url || '');
    if (!v.startsWith('/media/')) return v;
    let base = process.env.PUBLIC_BASE_URL || '';
    if (!base && req && req.headers && req.headers.host) {
        const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
        base = proto + '://' + req.headers.host;
    }
    return base + v;
}

// Загрузка аватарки по HTTP (Android без socket.io)
app.post('/api/avatar', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    if (!rateLimit('avatar:' + email, 10, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто, подождите минуту' });
    const raw = String((req.body && (req.body.image || req.body.avatar || req.body.dataUrl)) || '');
    if (!/^data:image\/(png|jpe?g|gif|webp);base64,/.test(raw)) {
        return res.status(400).json({ error: 'Нужен data:image/(png|jpeg|gif|webp);base64,...' });
    }
    if (raw.length > 8 * 1024 * 1024) return res.status(413).json({ error: 'Файл больше 8 МБ' });
    const stored = saveDataUrl(raw) || raw;
    db.run("UPDATE users SET customAvatar = ? WHERE email = ?", [stored, email], (e) => {
        if (e) return res.status(500).json({ error: 'Ошибка БД' });
        res.json({ success: true, customAvatar: absMedia(stored, req) });
    });
});

app.delete('/api/avatar', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.run("UPDATE users SET customAvatar = '' WHERE email = ?", [email], (e) => {
        if (e) return res.status(500).json({ error: 'Ошибка БД' });
        res.json({ success: true });
    });
});

// Редактирование сообщения по HTTP
app.post('/api/messages/edit', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const id = Number(req.body && req.body.id);
    const text = String((req.body && req.body.message) || '');
    if (!id || !text || text.length > 50000) return res.status(400).json({ error: 'Нужны id и message' });
    if (!rateLimit('editmsg:' + email, 30, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        db.run("UPDATE private_messages SET message = ? WHERE id = ? AND sender = ?", [encrypt(text), id, me.username], function (e2) {
            if (e2) return res.status(500).json({ error: 'Ошибка БД' });
            if (!this.changes) return res.status(404).json({ error: 'Сообщение не найдено или не ваше' });
            res.json({ success: true, id: id });
        });
    });
});

// Удаление сообщения по HTTP
app.post('/api/messages/delete', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const id = Number(req.body && req.body.id);
    if (!id) return res.status(400).json({ error: 'Нужен id' });
    if (!rateLimit('delmsg:' + email, 30, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        db.run("DELETE FROM private_messages WHERE id = ? AND sender = ?", [id, me.username], function (e2) {
            if (e2) return res.status(500).json({ error: 'Ошибка БД' });
            if (!this.changes) return res.status(404).json({ error: 'Сообщение не найдено или не ваше' });
            res.json({ success: true, id: id });
        });
    });
});

// Редактирование сообщения в группе
app.post('/api/groups/messages/edit', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const id = Number(req.body && req.body.id);
    const text = String((req.body && req.body.message) || '');
    if (!id || !text || text.length > 50000) return res.status(400).json({ error: 'Нужны id и message' });
    if (!rateLimit('gedit:' + email, 30, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        db.get("SELECT gm.id, gm.sender, gm.group_id, g.members FROM group_messages gm JOIN groups g ON g.id = gm.group_id WHERE gm.id = ?", [id], (e2, row) => {
            if (e2 || !row) return res.status(404).json({ error: 'Сообщение не найдено' });
            let members = [];
            try { members = JSON.parse(row.members || '[]'); } catch {}
            if (!members.includes(me.username)) return res.status(403).json({ error: 'Вы не участник группы' });
            if (row.sender !== me.username) return res.status(403).json({ error: 'Можно править только свои сообщения' });
            db.run("UPDATE group_messages SET message = ? WHERE id = ?", [encrypt(text), id], function (e3) {
                if (e3) return res.status(500).json({ error: 'Ошибка БД' });
                res.json({ success: true, id: id, groupId: row.group_id });
            });
        });
    });
});

// Удаление сообщения в группе
app.post('/api/groups/messages/delete', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const id = Number(req.body && req.body.id);
    if (!id) return res.status(400).json({ error: 'Нужен id' });
    if (!rateLimit('gdel:' + email, 30, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        db.get("SELECT gm.id, gm.sender, gm.group_id, g.members FROM group_messages gm JOIN groups g ON g.id = gm.group_id WHERE gm.id = ?", [id], (e2, row) => {
            if (e2 || !row) return res.status(404).json({ error: 'Сообщение не найдено' });
            let members = [];
            try { members = JSON.parse(row.members || '[]'); } catch {}
            if (!members.includes(me.username)) return res.status(403).json({ error: 'Вы не участник группы' });
            if (row.sender !== me.username) return res.status(403).json({ error: 'Можно удалять только свои сообщения' });
            db.run("DELETE FROM group_messages WHERE id = ?", [id], function (e3) {
                if (e3) return res.status(500).json({ error: 'Ошибка БД' });
                res.json({ success: true, id: id, groupId: row.group_id });
            });
        });
    });
});

// Ответ поддержки: владелец пишет пользователю в его обычный чат с HYPER Support
app.post('/api/support/reply', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    if (!rateLimit('supreply:' + email, 60, 60 * 1000)) return res.status(429).json({ error: 'Слишком часто' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        if (me.username !== 'Damiry947') return res.status(403).json({ error: 'Нет доступа' });
        const ticketId = Number(req.body && req.body.ticketId);
        const text = String((req.body && req.body.message) || '').trim();
        if (!ticketId || !text) return res.status(400).json({ error: 'Нужны ticketId и message' });
        if (text.length > 5000) return res.status(400).json({ error: 'До 5000 символов' });
        db.get("SELECT id, username, status FROM support_tickets WHERE id = ?", [ticketId], (e2, ticket) => {
            if (e2 || !ticket) return res.status(404).json({ error: 'Заявка не найдена' });
            if (ticket.status === 'closed') return res.status(409).json({ error: 'Заявка закрыта' });
            db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
                ['HYPER Support', ticket.username, encrypt(text)], function (e3) {
                    if (e3) return res.status(500).json({ error: 'Ошибка БД' });
                    const msgId = this.lastID;
                    db.run("UPDATE support_tickets SET status = 'answered' WHERE id = ?", [ticketId], () => {});
                    const sock = activeConnections[ticket.username];
                    if (sock) {
                        io.to(sock).emit('msg_receive', {
                            id: msgId, from: 'HYPER Support', message: text, avatarColor: '#8b5cf6', customAvatar: ''
                        });
                    }
                    res.json({ success: true, ticketId: ticketId, msgId: msgId, to: ticket.username });
                });
        });
    });
});

// Закрытие заявки владельцем
app.post('/api/support/close', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        if (me.username !== 'Damiry947') return res.status(403).json({ error: 'Нет доступа' });
        const ticketId = Number(req.body && req.body.ticketId);
        if (!ticketId) return res.status(400).json({ error: 'Нужен ticketId' });
        db.run("UPDATE support_tickets SET status = 'closed' WHERE id = ?", [ticketId], function (e2) {
            if (e2) return res.status(500).json({ error: 'Ошибка БД' });
            if (!this.changes) return res.status(404).json({ error: 'Заявка не найдена' });
            res.json({ success: true, ticketId: ticketId, status: 'closed' });
        });
    });
});

// Свои заявки: история обращений пользователя
app.get('/api/support/my', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (e, me) => {
        if (e || !me) return res.status(401).json({ error: 'Не авторизован' });
        db.all("SELECT id, message, status, created_at FROM support_tickets WHERE username = ? ORDER BY id DESC LIMIT 50",
            [me.username], (e2, rows) => {
                if (e2) return res.status(500).json({ error: 'Ошибка БД' });
                res.json({ tickets: rows || [] });
            });
    });
});

app.get('/api/status', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    res.json({ online: Object.keys(activeConnections) });
});

// --- HYPER AUTH BOT MESSAGES ---
app.get('/api/hyper-auth-messages', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        db.all("SELECT * FROM private_messages WHERE sender = 'HYPER Auth' AND receiver = ? ORDER BY id ASC LIMIT 100",
            [user.username], (err2, rows) => {
                const decrypted = (rows || []).map(r => ({ ...r, message: decrypt(r.message) }));
                res.json({ messages: decrypted });
            });
    });
});

// --- ИЗБРАННОЕ (таблица favorites) ---
app.get('/api/favorites', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.all("SELECT id, message, created_at as timestamp FROM favorites WHERE owner = ? ORDER BY id DESC LIMIT 200",
        [email], (err, rows) => {
            const decrypted = (rows || []).map(r => ({ ...r, message: decrypt(r.message) }));
            res.json({ messages: decrypted });
        });
});

app.post('/api/favorites/save', (req, res) => {
    const email = req.cookies.auth_user;
    const { message } = req.body;
    if (!email || !message || typeof message !== 'string') return res.status(400).json({ error: 'Нет данных' });
    if (message.length > 50000) return res.status(400).json({ error: 'Слишком длинное сообщение' });
    db.run("INSERT INTO favorites (owner, message) VALUES (?, ?)",
        [email, encrypt(message)], function(err) {
            res.json({ success: !err, id: err ? null : this.lastID });
        });
});

app.post('/api/favorites/delete', (req, res) => {
    const email = req.cookies.auth_user;
    const { messageId } = req.body;
    if (!email || !messageId) return res.status(400).json({ error: 'Нет данных' });
    db.run("DELETE FROM favorites WHERE id = ? AND owner = ?",
        [messageId, email], (err) => { res.json({ success: !err }); });
});

// --- КАНАЛЫ ---
// Создать канал
app.post('/api/channels/create', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const { name, description } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ error: 'Название обязательно' });
        if (name.length > 40) return res.status(400).json({ error: 'Название до 40 символов' });
        db.run("INSERT INTO channels (name, description, owner) VALUES (?, ?, ?)",
            [name.trim(), description || '', user.username], function(err) {
                if (err) return res.status(400).json({ error: 'Канал с таким названием уже существует' });
                // Владелец автоматически подписан
                db.run("INSERT OR IGNORE INTO channel_subs (channel_id, username) VALUES (?, ?)", [this.lastID, user.username]);
                res.json({ success: true, id: this.lastID, name: name.trim() });
            });
    });
});

// Список доступных каналов + мои подписки
app.get('/api/channels/list', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        db.all("SELECT * FROM channels ORDER BY id DESC LIMIT 200", [], (err, channels) => {
            if (err) return res.status(500).json({ error: 'Ошибка БД' });
            const ph = channels.map(() => '?').join(',');
            const ids = channels.map(c => c.id);
            if (ids.length === 0) return res.json({ channels: [] });
            db.all(`SELECT channel_id, username FROM channel_subs WHERE channel_id IN (${ph})`, ids, (e2, subs) => {
                const subMap = {};
                (subs || []).forEach(s => { if (!subMap[s.channel_id]) subMap[s.channel_id] = []; subMap[s.channel_id].push(s.username); });
                const myUsername = user.username;
                const result = channels.map(c => ({
                    id: c.id, name: c.name, description: c.description, owner: c.owner,
                    subscribers: (subMap[c.id] || []).length,
                    subscribed: (subMap[c.id] || []).includes(myUsername)
                }));
                let cpending = result.length;
                if (cpending === 0) return res.json({ channels: [] });
                result.forEach((c) => {
                    db.get("SELECT MAX(created_at) AS t FROM channel_posts WHERE channel_id = ?", [c.id], (e3, r3) => {
                        c.last_message_at = (r3 && r3.t) ? r3.t : null;
                        if (--cpending === 0) res.json({ channels: result });
                    });
                });
            });
        });
    });
});

// Подписаться / отписаться
app.post('/api/channels/toggle-sub', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const { channelId, subscribe } = req.body;
        if (!channelId) return res.status(400).json({ error: 'Нет данных' });
        if (subscribe) {
            db.run("INSERT OR IGNORE INTO channel_subs (channel_id, username) VALUES (?, ?)", [channelId, user.username], () => {
                res.json({ success: true, subscribed: true });
            });
        } else {
            db.run("DELETE FROM channel_subs WHERE channel_id = ? AND username = ?", [channelId, user.username], () => {
                res.json({ success: true, subscribed: false });
            });
        }
    });
});

// Посты канала
app.get('/api/channels/:id/posts', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const channelId = parseInt(req.params.id);
    db.get("SELECT * FROM channels WHERE id = ?", [channelId], (err, channel) => {
        if (err || !channel) return res.status(404).json({ error: 'Канал не найден' });
        // Читать посты может любой авторизованный (как в Telegram)
        db.all("SELECT * FROM channel_posts WHERE channel_id = ? ORDER BY id ASC LIMIT 200", [channelId], (e2, rows) => {
            res.json({ posts: rows || [], channel });
        });
    });
});

// Пост в канал (только владелец)
app.post('/api/channels/:id/post', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const channelId = parseInt(req.params.id);
        const { message } = req.body;
        if (!message || typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'Пустое сообщение' });
        if (message.length > 50000) return res.status(400).json({ error: 'Слишком длинное' });
        db.get("SELECT * FROM channels WHERE id = ?", [channelId], (err2, channel) => {
            if (err2 || !channel) return res.status(404).json({ error: 'Канал не найден' });
            let channelMods = [];
            try { channelMods = JSON.parse(channel.moderators || '[]'); } catch {}
            if (channel.owner !== user.username && !channelMods.includes(user.username)) {
                return res.status(403).json({ error: 'Писать в канал могут только владелец и модераторы' });
            }
            db.run("INSERT INTO channel_posts (channel_id, sender, message) VALUES (?, ?, ?)",
                [channelId, user.username, message], function(err3) {
                    if (err3) return res.status(500).json({ error: 'Ошибка БД' });
                    const postId = this.lastID;
                    // Уведомляем подписчиков через socket (они онлайн)
                    db.all("SELECT username FROM channel_subs WHERE channel_id = ?", [channelId], (e4, subs) => {
                        (subs || []).forEach(s => {
                            if (s.username !== user.username && activeConnections[s.username]) {
                                io.to(activeConnections[s.username]).emit('channel_post', { channelId, postId, channelName: channel.name, from: user.username, message });
                            }
                        });
                    });
                    res.json({ success: true, id: postId });
                });
        });
    });
});

// Назначить/снять модератора канала (только владелец)
app.post('/api/channels/:id/moderators', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, me) => {
        if (err || !me) return res.status(401).json({ error: 'Не авторизован' });
        const channelId = parseInt(req.params.id);
        const { action, username } = req.body || {};
        if (!username || typeof username !== 'string') return res.status(400).json({ error: 'Укажите ник' });
        db.get("SELECT * FROM channels WHERE id = ?", [channelId], (err2, channel) => {
            if (err2 || !channel) return res.status(404).json({ error: 'Канал не найден' });
            if (channel.owner !== me.username) return res.status(403).json({ error: 'Только владелец управляет модераторами' });
            db.get("SELECT username FROM users WHERE username = ?", [username.trim()], (err3, target) => {
                if (err3 || !target) return res.status(404).json({ error: 'Пользователь не найден' });
                if (target.username === channel.owner) return res.status(400).json({ error: 'Владелец уже может писать' });
                let mods = [];
                try { mods = JSON.parse(channel.moderators || '[]'); } catch {}
                if (action === 'add') {
                    if (!mods.includes(target.username)) mods.push(target.username);
                } else if (action === 'remove') {
                    mods = mods.filter(m => m !== target.username);
                } else {
                    return res.status(400).json({ error: 'Неизвестное действие' });
                }
                db.run("UPDATE channels SET moderators = ? WHERE id = ?", [JSON.stringify(mods), channelId], (err4) => {
                    if (err4) return res.status(500).json({ error: 'Ошибка БД' });
                    res.json({ success: true, moderators: mods });
                });
            });
        });
    });
});

// --- БОТЫ И API ДЛЯ РАЗРАБОТЧИКОВ ---
// Создать бота (токен для API)
app.post('/api/bots/create', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const { name } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ error: 'Название обязательно' });
        if (name.length > 32) return res.status(400).json({ error: 'Название до 32 символов' });
        const token = 'hyper_' + crypto.randomBytes(24).toString('hex');
        db.run("INSERT INTO bots (name, token, owner) VALUES (?, ?, ?)",
            [name.trim(), token, user.username], function(err2) {
                if (err2) return res.status(500).json({ error: 'Ошибка создания бота' });
                res.json({ success: true, id: this.lastID, name: name.trim(), token });
            });
    });
});

// Список моих ботов
app.get('/api/bots/list', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        db.all("SELECT id, name, token, created_at FROM bots WHERE owner = ?", [user.username], (err2, rows) => {
            if (err2) return res.status(500).json({ error: 'Ошибка БД' });
            res.json({ bots: rows || [] });
        });
    });
});

// Список имён ВСЕХ ботов (для открытия чатов с ботами)
app.get('/api/bots/names', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.all("SELECT name FROM bots ORDER BY name", [], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });
        res.json({ names: (rows || []).map(r => r.name) });
    });
});
app.post('/api/bots/delete', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const { botId } = req.body;
        db.run("DELETE FROM bots WHERE id = ? AND owner = ?", [botId, user.username], (err2) => {
            if (err2) return res.status(500).json({ error: 'Ошибка удаления' });
            res.json({ success: true });
        });
    });
});

// === ПУБЛИЧНОЕ API ДЛЯ БОТОВ (по токену) ===
// POST /api/bot/send — отправить сообщение от имени бота пользователю
// Формат: Authorization: Bearer <token>
app.post('/api/bot/send', (req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Токен обязателен' });

    db.get("SELECT * FROM bots WHERE token = ?", [token], (err, bot) => {
        if (err || !bot) return res.status(401).json({ error: 'Недействительный токен' });
        if (!rateLimit('botsend:' + token, 30, 60 * 1000)) return res.status(429).json({ error: 'Слишком много отправок, попробуйте позже' });
        const { to, message } = req.body;
        if (!to || !message) return res.status(400).json({ error: 'Нужны поля to и message' });
        if (typeof message !== 'string' || message.length === 0 || message.length > 50000)
            return res.status(400).json({ error: 'Некорректное сообщение' });

        // Проверяем, что получатель существует
        db.get("SELECT username FROM users WHERE username = ?", [to], (err2, target) => {
            if (err2 || !target) return res.status(404).json({ error: 'Пользователь не найден' });

            const botName = bot.name;
            db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
                [botName, to, encrypt(message)], function(err3) {
                    if (err3) return res.status(500).json({ error: 'Ошибка БД' });
                    const msgId = this.lastID;
                    const targetSocketId = activeConnections[to];
                    if (targetSocketId) {
                        io.to(targetSocketId).emit('msg_receive', {
                            id: msgId,
                            from: botName,
                            message,
                            avatarColor: '#8b5cf6',
                            customAvatar: ''
                        });
                    }
                    io.to('user_' + to).emit('global_notification', {
                        from: botName,
                        message,
                        chatUrl: '/home/chat/' + encodeURIComponent(botName),
                        avatarColor: '#8b5cf6'
                    });
                    res.json({ success: true, id: msgId });
                });
        });
    });
});

// GET /api/bot/me — информация о боте по токену
app.get('/api/bot/me', (req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Токен обязателен' });
    db.get("SELECT id, name, owner, created_at FROM bots WHERE token = ?", [token], (err, bot) => {
        if (err || !bot) return res.status(401).json({ error: 'Недействительный токен' });
        res.json({ id: bot.id, name: bot.name, owner: bot.owner, created_at: bot.created_at });
    });
});

// --- ПОДДЕРЖКА (заявки) ---
// Отправить заявку в поддержку: сообщение уходит боту HYPER Support
// и сохраняется в support_tickets (уведомления приходят владельцу сервиса).
app.post('/api/support/ticket', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const { message } = req.body;
        if (!message || typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'Пустое сообщение' });
        if (message.length > 5000) return res.status(400).json({ error: 'Слишком длинное сообщение (до 5000)' });

        // Сохраняем заявку
        db.run("INSERT INTO support_tickets (username, message) VALUES (?, ?)",
            [user.username, message.trim()], function(err2) {
                if (err2) return res.status(500).json({ error: 'Ошибка БД' });
                const ticketId = this.lastID;

                // Уведомляем только владельца сервиса (Damiry947)
                const ownerSocket = activeConnections['Damiry947'];
                if (ownerSocket) {
                    io.to(ownerSocket).emit('support_ticket', {
                        ticketId,
                        from: user.username,
                        message: message.trim()
                    });
                }

                // Подтверждение пользователю от бота HYPER Support
                const confirmMsg = `Ваша заявка №${ticketId} принята! Мы ответим вам в ближайшее время.`;
                db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
                    ['HYPER Support', user.username, encrypt(confirmMsg)], function(err4) {
                        if (err4) return;
                        const msgId = this.lastID;
                        const mySocket = activeConnections[user.username];
                        if (mySocket) {
                            io.to(mySocket).emit('msg_receive', {
                                id: msgId, from: 'HYPER Support', message: confirmMsg, avatarColor: '#8b5cf6', customAvatar: ''
                            });
                        }
                    });
                res.json({ success: true, ticketId });
            });
    });
});

// Список заявок (только владелец сервиса)
app.get('/api/support/tickets', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    require2faIfEnabled(req, res, email, () => {
    db.get("SELECT username, role FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        if (user.username !== 'Damiry947') {
            return res.status(403).json({ error: 'Нет доступа' });
        }
        db.all("SELECT * FROM support_tickets ORDER BY id DESC LIMIT 200", [], (err2, rows) => {
            res.json({ tickets: rows || [] });
        });
    });
    });
});

// --- ВЕРИФИКАЦИЯ ---
// Подать заявку на верификацию
app.post('/api/verify/request', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username, verified FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        if (user.verified && user.verified !== 'pending' && user.verified !== 'blue_pending' && user.verified !== 'grey_pending' && user.verified !== 'black_pending') {
            return res.status(400).json({ error: 'Вы уже верифицированы' });
        }
        const { targetType, reason } = req.body;
        const type = targetType === 'company' ? 'company' : 'person';
        if (!reason || typeof reason !== 'string' || reason.trim().length < 10)
            return res.status(400).json({ error: 'Опишите, почему вам нужна верификация (минимум 10 символов)' });
        db.run("INSERT INTO verification_requests (username, target_type, reason) VALUES (?, ?, ?)",
            [user.username, type, reason.trim()], function(err2) {
                if (err2) return res.status(500).json({ error: 'Ошибка БД' });
                // Ставим статус pending
                const statusMap = { person: 'blue_pending', company: 'black_pending' };
                db.run("UPDATE users SET verified = ?, account_type = ? WHERE username = ?",
                    [statusMap[type], type, user.username], () => {
                        // Уведомляем только владельца сервиса
                        const ownerSock = activeConnections['Damiry947'];
                        if (ownerSock) {
                            io.to(ownerSock).emit('admin_verification', { from: user.username, type });
                        }
                        res.json({ success: true, message: 'Заявка отправлена на модерацию' });
                    });
            });
    });
});

// Мой статус верификации + инфо профиля (работает для любого авторизованного)
app.get('/api/verify/my', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username, account_type, bio, org_logo, verified FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        res.json({
            username: user.username,
            account_type: user.account_type || 'person',
            bio: user.bio || '',
            org_logo: user.org_logo || '',
            verified: user.verified || ''
        });
    });
});

// Список заявок на верификацию (только админ)
app.get('/api/verify/requests', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username, role FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        if (user.username !== 'Damiry947') return res.status(403).json({ error: 'Нет доступа' });
        db.all("SELECT * FROM verification_requests ORDER BY id DESC LIMIT 200", [], (err2, rows) => {
            res.json({ requests: rows || [] });
        });
    });
});

// Решить заявку: approve (дать нужный badge) / reject
app.post('/api/verify/decide', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    require2faIfEnabled(req, res, email, () => {
    db.get("SELECT username, role FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        if (user.username !== 'Damiry947') return res.status(403).json({ error: 'Нет доступа' });
        const { requestId, action, badge } = req.body;
        db.get("SELECT * FROM verification_requests WHERE id = ?", [requestId], (e2, reqRow) => {
            if (e2 || !reqRow) return res.status(404).json({ error: 'Заявка не найдена' });
            if (action === 'reject') {
                db.run("UPDATE verification_requests SET status = 'rejected' WHERE id = ?", [requestId], () => {
                    db.run("UPDATE users SET verified = '' WHERE username = ?", [reqRow.username]);
                    res.json({ success: true, message: 'Заявка отклонена' });
                });
            } else {
                // badge: 'blue' | 'grey' | 'black'
                const allowed = ['blue', 'grey', 'black'];
                if (!allowed.includes(badge)) return res.status(400).json({ error: 'Некорректный бейдж' });
                db.run("UPDATE verification_requests SET status = 'approved' WHERE id = ?", [requestId], () => {
                    db.run("UPDATE users SET verified = ? WHERE username = ?", [badge, reqRow.username], () => {
                        res.json({ success: true, message: 'Верификация выдана' });
                    });
                });
            }
        });
    });
    });
});

// Обновить профиль (описание/логотип/тип) — для любого, верификация не обязательна
app.post('/api/profile/update', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const { bio, org_logo, account_type } = req.body;
    if (bio && bio.length > 200) return res.status(400).json({ error: 'Описание до 200 символов' });
    if (org_logo && org_logo.length > 500000) return res.status(400).json({ error: 'Логотип слишком большой' });
    if (account_type && !['person', 'company'].includes(account_type)) return res.status(400).json({ error: 'Некорректный тип' });
    db.run("UPDATE users SET bio = COALESCE(?, bio), org_logo = COALESCE(?, org_logo), account_type = COALESCE(?, account_type) WHERE email = ?",
        [bio !== undefined ? bio : null, org_logo !== undefined ? org_logo : null, account_type !== undefined ? account_type : null, email],
        (err) => res.json({ success: !err }));
});

// --- E2EE: ОБМЕН ПУБЛИЧНЫМИ КЛЮЧАМИ ---
// Сервер хранит ТОЛЬКО публичные ключи (ими можно шифровать, но не расшифровать).
// Приватные ключи никогда не покидают клиент — сервер физически не может прочитать E2EE-сообщения.

// Сохранить свой публичный ключ
app.post('/api/e2ee/key', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const { publicKey } = req.body;
    // Валидация: base64 raw-ключ P-256 = 64 байта → ~88 символов, допускаем 80–200
    if (!publicKey || typeof publicKey !== 'string' || !/^[A-Za-z0-9+/=]{80,200}$/.test(publicKey)) {
        return res.status(400).json({ error: 'Некорректный ключ' });
    }
    db.run("UPDATE users SET pub_key = ? WHERE email = ?", [publicKey, email], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });
        res.json({ success: true });
    });
});

// Получить публичный ключ пользователя
app.get('/api/e2ee/key/:username', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    const username = req.params.username;
    db.get("SELECT pub_key FROM users WHERE username = ?", [username], (err, user) => {
        if (err || !user) return res.status(404).json({ error: 'Пользователь не найден' });
        res.json({ publicKey: user.pub_key || null });
    });
});

// Экспорт всей БД в JSON (для десктоп-синхронизации; только для админа)
app.get('/api/export/db', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    require2faIfEnabled(req, res, email, () => {
    db.get("SELECT username, role, twoFactorEnabled FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        if (!isAdminUser(user)) return res.status(403).json({ error: 'Нет доступа' });
        if (Number(user.twoFactorEnabled) !== 1) {
            return res.status(403).json({ error: 'Для экспорта базы включите двухфакторную аутентификацию' });
        }

        const dump = {};
        const tables = ['users', 'private_messages', 'message_reactions', 'friends', 'groups', 'group_messages', 'favorites', 'channels', 'channel_subs', 'channel_posts', 'bots', 'support_tickets', 'verification_requests', 'pinned_messages'];
        let pending = tables.length;
        tables.forEach(t => {
            db.all("SELECT * FROM " + t, [], (err2, rows) => {
                dump[t] = rows || [];
                pending--;
                if (pending === 0) {
                    // Не выгружаем пароли (секреты)
                    if (dump.users) {
                        dump.users = dump.users.map(u => ({ ...u, password: undefined }));
                    }
                    res.json({ success: true, exportedAt: new Date().toISOString(), dump });
                }
            });
        });
    });
    });
});

// Импорт данных юзера на десктоп: возвращает профиль, друзей и ВСЕ сообщения пользователя
// (только после успешного логина; используется десктоп-приложением для офлайн-режима)
app.post('/api/desktop/import', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Нет данных' });
    db.get("SELECT * FROM users WHERE email = ?", [email], async (err, user) => {
        if (err || !user) return res.status(400).json({ error: 'Неверный email или пароль!' });
        let match = false;
        try { match = await bcrypt.compare(password, user.password); }
        catch { match = (password === user.password); }
        if (!match) return res.status(400).json({ error: 'Неверный email или пароль!' });
        if (!user.isVerified) return res.status(400).json({ error: 'Аккаунт не подтверждён!' });
        if (user.twoFactorEnabled) return res.status(403).json({ error: 'Для аккаунта включена 2FA — войдите через обычную форму' });

        const username = user.username;
        // Все ЛС-сообщения пользователя
        db.all("SELECT * FROM private_messages WHERE (sender = ? OR receiver = ?) AND sender != 'HYPER Auth' AND receiver != 'HYPER Auth' ORDER BY id ASC LIMIT 2000",
            [username, username], (e1, msgs) => {
            const decryptedMsgs = (msgs || []).map(m => ({ ...m, message: decrypt(m.message) }));
            // Друзья (список юзеров)
            const friendEmails = JSON.parse(user.friends || '[]');
            const loadFriends = (cb) => {
                if (friendEmails.length === 0) return cb([]);
                const ph = friendEmails.map(() => '?').join(',');
                db.all(`SELECT username, email, avatarColor, customAvatar, customStatusText, verified, account_type, bio, org_logo FROM users WHERE email IN (${ph})`, friendEmails, (e2, rows) => cb(rows || []));
            };
            loadFriends((friends) => {
                friends = (friends || []).map(f => Object.assign({}, f, { customAvatar: absMedia(f.customAvatar, req) }));
                res.json({
                    success: true,
                    profile: {
                        username, email: user.email, avatarColor: user.avatarColor, customAvatar: absMedia(user.customAvatar, req),
                        verified: user.verified || '', account_type: user.account_type || 'person',
                        bio: user.bio || '', org_logo: user.org_logo || '', isPremium: !!user.isPremium,
                        customStatusText: user.customStatusText || '', animationsEnabled: !!user.animationsEnabled
                    },
                    friends,
                    messages: decryptedMsgs || []
                });
            });
        });
    });
});

// --- МОДЕРАЦИЯ: БЛОКИРОВКА ПО IP ---
function requireAdmin(req, res, cb) {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT role, username FROM users WHERE email = ?", [email], (e, u) => {
        if (e || !u) return res.status(401).json({ error: 'Не авторизован' });
        if (!isAdminUser(u)) return res.status(403).json({ error: 'Нет доступа' });
        cb(u);
    });
}

// Для аккаунтов с включённой 2FA требуем подтверждённую вторым фактором сессию
function require2faIfEnabled(req, res, email, next) {
    db.get("SELECT twoFactorEnabled FROM users WHERE email = ?", [email], (e, u) => {
        if (u && u.twoFactorEnabled && !has2faCookie(req, email)) {
            return res.status(403).json({ error: 'Требуется подтверждение 2FA. Войдите заново с кодом из приложения.' });
        }
        next();
    });
}

// Админ + обязательная 2FA (для аккаунтов, где она включена)
function requireAdminStrict(req, res, cb) {
    requireAdmin(req, res, (u) => {
        db.get("SELECT twoFactorEnabled FROM users WHERE email = ?", [req.cookies.auth_user], (e2, row) => {
            if (e2 || !row || Number(row.twoFactorEnabled) !== 1) {
                return res.status(403).json({ error: 'Для админ-функций включите двухфакторную аутентификацию в настройках' });
            }
            require2faIfEnabled(req, res, req.cookies.auth_user, () => cb(u));
        });
    });
}

app.get('/api/admin/ip-bans', (req, res) => {
    requireAdminStrict(req, res, () => {
        db.all("SELECT ip, reason, created_by, created_at FROM ip_bans ORDER BY created_at DESC LIMIT 500", [], (e, rows) => {
            if (e) return res.status(500).json({ error: 'Ошибка БД' });
            res.json({ bans: rows || [] });
        });
    });
});

app.post('/api/admin/ip-bans', (req, res) => {
    requireAdminStrict(req, res, (admin) => {
        const ip = String((req.body && req.body.ip) || '').trim();
        const reason = String((req.body && req.body.reason) || '').slice(0, 200);
        if (!net.isIP(ip)) return res.status(400).json({ error: 'Некорректный IP' });
        db.run("INSERT INTO ip_bans (ip, reason, created_by) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason",
            [ip, reason, admin.username], (e) => {
                if (e) return res.status(500).json({ error: 'Ошибка БД' });
                bannedIps.add(ip);
                res.json({ success: true, ip, reason });
            });
    });
});

app.delete('/api/admin/ip-bans', (req, res) => {
    requireAdminStrict(req, res, () => {
        const ip = String((req.body && req.body.ip) || '').trim();
        if (!net.isIP(ip)) return res.status(400).json({ error: 'Некорректный IP' });
        db.run("DELETE FROM ip_bans WHERE ip = ?", [ip], (e) => {
            if (e) return res.status(500).json({ error: 'Ошибка БД' });
            bannedIps.delete(ip);
            res.json({ success: true, ip });
        });
    });
});

// --- ЗАКРЕПЛЁННЫЕ СООБЩЕНИЯ ---
function chatKey(a, b) { return [a, b].sort().join('|'); }

// Получить закреп для чата
app.get('/api/pinned/:user', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, me) => {
        if (err || !me) return res.status(401).json({ error: 'Не авторизован' });
        const other = req.params.user;
        if (!other || other === '__favorites__' || other === '__hyperauth__') return res.json({ pinned: null });
        const key = chatKey(me.username, other);
        db.get("SELECT * FROM pinned_messages WHERE chat_key = ?", [key], (e2, row) => {
            res.json({ pinned: row || null });
        });
    });
});

// Закрепить сообщение
app.post('/api/pinned/set', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, me) => {
        if (err || !me) return res.status(401).json({ error: 'Не авторизован' });
        const { to, messageId, message } = req.body;
        if (!to || !messageId || !message) return res.status(400).json({ error: 'Нет данных' });
        const key = chatKey(me.username, to);
        db.run(`INSERT INTO pinned_messages (chat_key, message_id, message, pinned_by) VALUES (?, ?, ?, ?)
                ON CONFLICT(chat_key) DO UPDATE SET message_id = excluded.message_id, message = excluded.message, pinned_by = excluded.pinned_by, created_at = CURRENT_TIMESTAMP`,
            [key, messageId, message, me.username], (e2) => {
                if (e2) return res.status(500).json({ error: 'Ошибка БД' });
                res.json({ success: true });
            });
    });
});

// Открепить
app.post('/api/pinned/remove', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, me) => {
        if (err || !me) return res.status(401).json({ error: 'Не авторизован' });
        const { to } = req.body;
        if (!to) return res.status(400).json({ error: 'Нет данных' });
        const key = chatKey(me.username, to);
        db.run("DELETE FROM pinned_messages WHERE chat_key = ?", [key], () => {
            res.json({ success: true });
        });
    });
});

// --- ГРУППЫ ---
app.post('/api/groups/create', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        const { name, members } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ error: 'Название обязательно' });
        const creator = user.username;
        const allMembers = [...new Set([creator, ...(members || [])])];
        db.run("INSERT INTO groups (name, creator, members) VALUES (?, ?, ?)",
            [name.trim(), creator, JSON.stringify(allMembers)], function(err) {
                if (err) return res.status(500).json({ error: 'Ошибка создания группы' });
                res.json({ success: true, groupId: this.lastID, name: name.trim() });
            });
    });
});

app.get('/api/groups/list', (req, res) => {
    const email = req.cookies.auth_user;
    if (!email) return res.status(401).json({ error: 'Не авторизован' });
    db.get("SELECT username FROM users WHERE email = ?", [email], (err, user) => {
        if (err || !user) return res.status(401).json({ error: 'Не авторизован' });
        db.all("SELECT * FROM groups", [], (err, rows) => {
            if (err) return res.status(500).json({ error: 'Ошибка БД' });
            const myGroups = rows.filter(g => {
                try { return JSON.parse(g.members || '[]').includes(user.username); }
                catch { return false; }
            }).map(g => {
                let members = [];
                try { members = JSON.parse(g.members || '[]'); } catch {}
                return { id: g.id, name: g.name, creator: g.creator, member_count: members.length };
            });
            let gpending = myGroups.length;
            if (gpending === 0) return res.json({ groups: [] });
            myGroups.forEach((g) => {
                db.get("SELECT MAX(timestamp) AS t FROM group_messages WHERE group_id = ?", [g.id], (e2, r2) => {
                    g.last_message_at = (r2 && r2.t) ? r2.t : null;
                    if (--gpending === 0) res.json({ groups: myGroups });
                });
            });
        });
    });
});

// API: получить аватарки пользователей по именам (для групп)
app.post('/api/users/batch', (req, res) => {
    if (!req.cookies.auth_user) return res.status(401).json({ users: [] });
    const { usernames } = req.body;
    if (!usernames || !Array.isArray(usernames) || usernames.length === 0)
        return res.json({ users: [] });
    const ph = usernames.map(() => '?').join(',');
    db.all(`SELECT username, avatarColor, customAvatar FROM users WHERE username IN (${ph})`, usernames, (err, rows) => {
        res.json({ users: (rows || []).map(r => Object.assign({}, r, { customAvatar: absMedia(r.customAvatar, req) })) });
    });
});

// ==========================================
// 🤖 ЛОГИКА БОТОВ (meow и другие)
// ==========================================
// Команды бота meow
function getMeowCommand(text, senderName) {
    const t = (text || '').trim().toLowerCase();
    if (t === '/start' || t === 'привет' || t === 'hello' || t === 'мяу') {
        return 'Мяу! 😸 Я кот meow. Напиши мне что-нибудь — и я замяукаю!\n\nКоманды:\n/start — приветствие\n/help — список команд\n/топ-мяу — 10 раз мяу\n/whoami — кто ты\n/факт — интересный факт о котах\n//лапка — передать лапку 🐾';
    }
    if (t === '/help' || t === 'help' || t === 'команды') {
        return 'Мяу-меню: 😺\n/start — приветствие\n/help — это меню\n/топ-мяу — громкое мяу x10\n/whoami — узнай себя\n/факт — факт о котах\n/лапка — лапа дружбы 🐾\n\nПросто пиши текст — я буду мяукать в ответ!';
    }
    if (t === '/топ-мяу' || t === 'топ-мяу') {
        return 'МЯУ! '.repeat(10).trim() + ' 😹';
    }
    if (t === '/whoami' || t === 'whoami') {
        return senderName + ', ты — человек, который гладит меня за монитором. Мяу 😸💙';
    }
    if (t === '/факт' || t === 'факт') {
        const facts = [
            'Коты спят около 70% своей жизни. Мяу 🐱💤',
            'У котов 32 мышцы в каждом ухе — они слышат тебя даже когда не хотят отвечать.',
            'Кошка может издавать около 100 разных звуков, а собака — только 10.',
            'В среднем коты проводят 1/3 бодрствования, вылизывая себя.',
            'Мурлыканье кота имеет частоту 25–150 Гц — говорят, это помогает заживлению костей.'
        ];
        return facts[Math.floor(Math.random() * facts.length)] + ' Мяу!';
    }
    if (t === '/лапка' || t === 'лапка') {
        return '🐾 Лапка дружбы передана тебе, ' + senderName + '! Мяу ❤️';
    }
    // Ни одна команда не совпала — обычное мяуканье
    const meows = ['Мяу! 😸', 'Мррр-мяу 🐾', 'Мяу-мяу! 😺', 'Мряу? 🐱', 'Мур-мяу 🐈', 'МЯУ! 😼', 'Мяу... (гладит тебя) 🥰', 'Мррр... мяу 👀'];
    return meows[Math.floor(Math.random() * meows.length)];
}

// Обработка ЛС: если получатель — бот, отвечаем от его имени
function handleBotMessage(senderName, botName, rawText) {
    // Сообщение может быть E2EE-шифрованным — бот не может его прочитать, игнорируем
    if (rawText && typeof rawText === 'string' && rawText.startsWith('[E2EE]')) return;

    db.get("SELECT id, name, owner FROM bots WHERE name = ?", [botName], (err, bot) => {
        if (err || !bot) return; // не бот — обычный чат

        let reply;
        if (bot.name.toLowerCase() === 'meow') {
            reply = getMeowCommand(rawText, senderName);
        } else {
            // Универсальный ответ для других ботов
            reply = 'Привет! Я ' + bot.name + ' 🤖. Мяу-режим не настроен.';
        }

        // Отправляем ответ от имени бота
        const replyEnc = encrypt(reply);
        db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
            [bot.name, senderName, replyEnc], function(e2) {
                if (e2) return;
                const replyId = this.lastID;
                const senderSocket = activeConnections[senderName];
                if (senderSocket) {
                    io.to(senderSocket).emit('msg_receive', {
                        id: replyId,
                        from: bot.name,
                        message: reply,
                        avatarColor: '#8b5cf6',
                        customAvatar: ''
                    });
                }
                // Глобальное уведомление
                io.to('user_' + senderName).emit('global_notification', {
                    from: bot.name,
                    message: reply,
                    chatUrl: '/home/chat/' + encodeURIComponent(bot.name),
                    avatarColor: '#8b5cf6'
                });
            });
    });
}

// ==========================================
// 💡 WEBSOCKETS
// ==========================================
io.on('connection', (socket) => {
    let currentUsername = '';

    // Аутентификация сокета: username обязан совпадать с куки-сессией (auth_user = email).
    // Это не даёт прикидываться другим пользователем.
    socket.on('identify', (username) => {
        if (typeof username !== 'string' || !username) return;
        const hsIp = normalizeIp(String(
            socket.handshake.headers['x-real-ip'] ||
            String(socket.handshake.headers['x-forwarded-for'] || '').split(',').pop() ||
            socket.handshake.address || ''
        ).trim());
        if (bannedIps.has(hsIp)) {
            socket.emit('auth_error', { message: 'Доступ заблокирован' });
            return;
        }
        db.get("SELECT email, username FROM users WHERE username = ?", [username], (err, user) => {
            if (err || !user) {
                socket.emit('auth_error', { message: 'Пользователь не найден' });
                return;
            }
            const rawCookie = (socket.handshake.headers.cookie || '').match(/auth_user=([^;]+)/);
            const rawValue = rawCookie ? decodeURIComponent(rawCookie[1]) : '';
            const cookieEmailValue = rawValue.startsWith(AUTH_COOKIE_PREFIX) ? decryptAuthCookie(rawValue) : rawValue;
            if (!cookieEmailValue || cookieEmailValue !== user.email) {
                socket.emit('auth_error', { message: 'Не авторизован' });
                return;
            }
            currentUsername = user.username;
            activeConnections[username] = socket.id;
            socket.join('user_' + username);
            console.log(`🟢 [Socket] Пользователь вошёл в сеть (${(username || '').slice(0, 1)}***).`);
        });
    });

    // Индикатор печати
    socket.on('typing', ({ roomId, isGroup }) => {
        if (!currentUsername) return;
        if (isGroup) {
            // Рассылаем всем кроме себя
            db.get("SELECT * FROM groups WHERE id = ?", [roomId], (err, group) => {
                if (err || !group) return;
                let members = [];
                try { members = JSON.parse(group.members || '[]'); } catch {}
                members.forEach(m => {
                    if (m !== currentUsername && activeConnections[m]) {
                        io.to(activeConnections[m]).emit('user_typing', { roomId, username: currentUsername, isGroup: true });
                    }
                });
            });
        } else {
            // DM: roomId это имя собеседника
            const targetSocket = activeConnections[roomId];
            if (targetSocket) {
                io.to(targetSocket).emit('user_typing', { roomId: currentUsername, username: currentUsername, isGroup: false });
            }
        }
    });

    // История личных сообщений
    socket.on('get_chat_history', (withUser) => {
        if (!currentUsername) return;
        if (typeof withUser !== 'string' || !withUser) return;
        // Не отдаём чужие служебные чаты (HYPER Auth) и служебные receiver
        if (withUser === 'HYPER Auth' || withUser === '__favorites__' || withUser === '__hyperauth__') return;
        const query = `SELECT * FROM private_messages 
            WHERE ((sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?))
            AND NOT (sender = 'HYPER Auth' OR receiver = 'HYPER Auth')
            ORDER BY id ASC LIMIT 100`;
        db.all(query, [currentUsername, withUser, withUser, currentUsername], (err, rows) => {
            if (err) return;
            const decryptedRows = (rows || []).map(r => ({ ...r, message: decrypt(r.message) }));
            const usernames = [...new Set(decryptedRows.map(r => r.sender).filter(n => n && n !== 'HYPER Auth'))];
            if (usernames.length === 0) {
                return socket.emit('chat_history_response', { withUser, history: decryptedRows, avatars: {} });
            }
            const ph = usernames.map(() => '?').join(',');
            db.all(`SELECT username, avatarColor, customAvatar FROM users WHERE username IN (${ph})`, usernames, (e2, users) => {
                const avatars = {};
                (users || []).forEach(u => { avatars[u.username] = { color: u.avatarColor, customAvatar: u.customAvatar }; });
                socket.emit('chat_history_response', { withUser, history: decryptedRows, avatars });
            });
        });
    });

    // Личное сообщение
    socket.on('private_message', ({ to, message }) => {
        if (!currentUsername || !to || typeof message !== 'string') return;
        if (message.length === 0 || message.length > 50000) return;
        if (!rateLimit('msg:' + currentUsername, 30, 10 * 1000)) return;
        // Аватарка отправителя берётся из БД, а не из данных клиента
        db.get("SELECT avatarColor, customAvatar FROM users WHERE username = ?", [currentUsername], (err, me) => {
            const senderAvatarColor = me ? me.avatarColor : '#00adb5';
            const senderCustomAvatar = me ? me.customAvatar : '';
            db.run("INSERT INTO private_messages (sender, receiver, message) VALUES (?, ?, ?)",
                [currentUsername, to, encrypt(message)], function(err) {
                    const msgId = this ? this.lastID : null;
                    const targetSocketId = activeConnections[to];
                    if (targetSocketId) {
                        io.to(targetSocketId).emit('msg_receive', {
                            id: msgId,
                            from: currentUsername,
                            message,
                            avatarColor: senderAvatarColor,
                            customAvatar: senderCustomAvatar
                        });
                    }
                    // Глобальное уведомление (на любой странице)
                    io.to('user_' + to).emit('global_notification', {
                        from: currentUsername,
                        message,
                        chatUrl: '/home/chat/' + encodeURIComponent(currentUsername),
                        avatarColor: senderAvatarColor
                    });

                    // Если получатель — бот (meow и другие), обрабатываем командой
                    handleBotMessage(currentUsername, to, message);
                });
        });
    });

    // Удаление своего ЛС-сообщения (для всех)
    socket.on('msg_delete', ({ id, to }) => {
        if (!currentUsername || !id) return;
        db.get("SELECT sender, receiver FROM private_messages WHERE id = ?", [id], (err, msg) => {
            if (err || !msg) return;
            // Можно удалить только своё ЛС-сообщение (не групповое, не служебное)
            if (msg.sender !== currentUsername) return;
            if (msg.receiver === '__favorites__' || msg.sender === 'HYPER Auth') return;
            db.run("DELETE FROM private_messages WHERE id = ?", [id], () => {
                // Оповещаем собеседника (если он онлайн), чтобы и у него исчезло
                const targetSocketId = activeConnections[msg.receiver];
                if (targetSocketId) {
                    io.to(targetSocketId).emit('msg_deleted', { id, from: currentUsername });
                }
                socket.emit('msg_deleted', { id, from: currentUsername });
            });
        });
    });

    // Аватарка
    socket.on('avatar_upload_stream', ({ base64Data }) => {
        if (!currentUsername || typeof base64Data !== 'string') return;
        if (!rateLimit('avatar:' + currentUsername, 5, 60 * 1000)) return;
        if (!base64Data.startsWith('data:image/') || base64Data.length > 5 * 1024 * 1024) return;
        const storedAvatar = saveDataUrl(base64Data) || base64Data;
        db.run("UPDATE users SET customAvatar = ? WHERE username = ?", [storedAvatar, currentUsername], () => {
            socket.emit('avatar_update_success', { url: storedAvatar });
        });
    });

    // WebRTC звонки
    socket.on('call_offer', ({ to, offer }) => {
        if (!currentUsername) return;
        if (!rateLimit('call:' + currentUsername, 10, 60 * 1000)) return;
        const t = activeConnections[to];
        if (t) io.to(t).emit('call_incoming', { from: currentUsername, offer });
    });
    socket.on('call_answer', ({ to, answer }) => {
        const t = activeConnections[to];
        if (t) io.to(t).emit('call_answered', { from: currentUsername, answer });
    });
    socket.on('call_ice', ({ to, candidate }) => {
        const t = activeConnections[to];
        if (t) io.to(t).emit('call_ice', { from: currentUsername, candidate });
    });
    socket.on('call_end', ({ to }) => {
        const t = activeConnections[to];
        if (t) io.to(t).emit('call_ended', { from: currentUsername });
    });
    socket.on('call_reject', ({ to }) => {
        const t = activeConnections[to];
        if (t) io.to(t).emit('call_rejected', { from: currentUsername });
    });

    // Групповые сообщения
    socket.on('group_message', ({ groupId, message }) => {
        if (!currentUsername || !groupId || typeof message !== 'string') return;
        if (message.length === 0 || message.length > 50000) return;
        if (!rateLimit('gmsg:' + currentUsername, 30, 10 * 1000)) return;
        db.get("SELECT * FROM groups WHERE id = ?", [groupId], (err, group) => {
            if (err || !group) return;
            let members = [];
            try { members = JSON.parse(group.members || '[]'); } catch {}
            if (!members.includes(currentUsername)) return;
            db.run("INSERT INTO group_messages (group_id, sender, message) VALUES (?, ?, ?)",
                [groupId, currentUsername, encrypt(message)], function(err) {
                    const msgId = this ? this.lastID : null;
                    members.forEach(memberName => {
                        if (memberName !== currentUsername && activeConnections[memberName]) {
                            io.to(activeConnections[memberName]).emit('group_msg_receive', {
                                id: msgId, groupId, from: currentUsername, message
                            });
                            // Глобальное уведомление
                            io.to('user_' + memberName).emit('global_notification', {
                                from: currentUsername,
                                message: `[${group.name}] ${message}`,
                                chatUrl: '/home/group/' + groupId,
                                isGroup: true,
                                groupName: group.name
                            });
                        }
                    });
                });
        });
    });

    // История групп
    socket.on('get_group_history', ({ groupId }) => {
        if (!currentUsername || !groupId) return;
        db.get("SELECT * FROM groups WHERE id = ?", [groupId], (err, group) => {
            if (err || !group) return;
            let members = [];
            try { members = JSON.parse(group.members || '[]'); } catch {}
            if (!members.includes(currentUsername)) return;
            db.all("SELECT * FROM group_messages WHERE group_id = ? ORDER BY id ASC LIMIT 100",
                [groupId], (err, rows) => {
                    if (err) return;
                    const decryptedRows = (rows || []).map(r => ({ ...r, message: decrypt(r.message) }));
                    socket.emit('group_history_response', { groupId, history: decryptedRows });
                });
        });
    });

    socket.on('disconnect', () => {
        if (currentUsername) {
            // Снимаем active только если это наше соединение (не перетёртое новым)
            if (activeConnections[currentUsername] === socket.id) {
                delete activeConnections[currentUsername];
            }
            console.log(`🔴 [Socket] Пользователь вышел (${(currentUsername || '').slice(0, 1)}***).`);
        }
    });
});

// Единый обработчик ошибок: наружу не уходят стектрейсы и пути к файлам
app.use((err, req, res, next) => {
    console.error('🔴 UNHANDLED:', err && err.message);
    if (res.headersSent) return next(err);
    const status = err && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'Ошибка сервера' : 'Некорректный запрос' });
});

server.listen(PORT, () => console.log(`🚀 HYPER запущен: http://localhost:${PORT}`));
