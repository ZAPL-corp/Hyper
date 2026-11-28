const crypto = require('crypto');

// Ключ шифрования сообщений — MSG_SECRET из .env (64 hex = 32 байта)
function getKey() {
    const secret = process.env.MSG_SECRET || '';
    const key = Buffer.from(secret, 'hex');
    if (key.length !== 32) {
        throw new Error('MSG_SECRET должен быть 64 hex-символа (32 байта). Сгенерируйте: openssl rand -hex 32');
    }
    return key;
}

// Шифрование текста AES-256-GCM
// Формат хранения: iv(12b hex):authTag(16b hex):ciphertext(hex)
function encrypt(text) {
    const key = getKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(String(text == null ? '' : text), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc.toString('hex');
}

// Расшифровка (с проверкой подлинности через GCM-тег)
function decrypt(stored) {
    if (!stored || typeof stored !== 'string') return '';
    // Поддержка уже зашифрованных строк: iv:tag:data
    const parts = stored.split(':');
    if (parts.length !== 3) return stored; // не шифрованное (легаси) — вернуть как есть
    try {
        const key = getKey();
        const iv = Buffer.from(parts[0], 'hex');
        const tag = Buffer.from(parts[1], 'hex');
        const data = Buffer.from(parts[2], 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch (e) {
        // Не смогли расшифровать — возвращаем как есть (не ломаем чтение старых записей)
        return stored;
    }
}

module.exports = { encrypt, decrypt, getKey };