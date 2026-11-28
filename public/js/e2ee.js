// ==========================================
// HYPER E2EE — клиентское шифрование "секретные чаты"
// ECDH P-256 + AES-256-GCM через Web Crypto API
// Приватный ключ хранится ТОЛЬКО в IndexedDB браузера,
// на сервер уходит лишь публичный ключ.
// ==========================================
window.E2EE = (function () {
    const DB_NAME = 'hyper-e2ee';
    const STORE = 'keys';

    function openDb() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    function txDone(tx) {
        return new Promise((res, rej) => {
            tx.oncomplete = res;
            tx.onerror = () => rej(tx.error);
        });
    }

    const b64ToBytes = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const bytesToB64 = (bytes) => {
        let s = '';
        bytes.forEach(b => s += String.fromCharCode(b));
        return btoa(s);
    };

    // Генерация пары ключей
    async function generateKeys() {
        const kp = await crypto.subtle.generateKey(
            { name: 'ECDH', namedCurve: 'P-256' },
            true,
            ['deriveBits']
        );
        const pubRaw = await crypto.subtle.exportKey('raw', kp.publicKey);
        const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
        return { publicKeyB64: bytesToB64(new Uint8Array(pubRaw)), privateKeyJwk: privJwk };
    }

    async function savePrivateKey(id, jwk) {
        const db = await openDb();
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ id, jwk, createdAt: Date.now() });
        await txDone(tx);
    }

    async function loadPrivateKey(id) {
        const db = await openDb();
        return new Promise((res, rej) => {
            const req = db.transaction(STORE).objectStore(STORE).get(id);
            req.onsuccess = () => res(req.result ? req.result.jwk : null);
            req.onerror = () => rej(req.error);
        });
    }

    // Регистрация ключа на сервере (вызывается при первом входе / включении E2EE)
    async function ensureKeyRegistered(username) {
        let jwk = await loadPrivateKey(username);
        if (!jwk) {
            const keys = await generateKeys();
            await savePrivateKey(username, keys.privateKeyJwk);
            await fetch('/api/e2ee/key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ publicKey: keys.publicKeyB64 })
            });
            return jwk = keys.privateKeyJwk;
        }
        // Если ключ есть в IndexedDB, но на сервере его нет — загружаем
        const meRes = await fetch('/api/e2ee/key/' + encodeURIComponent(username));
        const meData = await meRes.json();
        if (!meData.publicKey) {
            const pub = await crypto.subtle.exportKey('raw', await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']));
            const pubRaw = new Uint8Array(pub);
            let s = ''; pubRaw.forEach(b => s += String.fromCharCode(b));
            await fetch('/api/e2ee/key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ publicKey: btoa(s) })
            });
        }
        return jwk;
    }

    // Вычислить общий AES-ключ (мой приватный + чужой публичный)
    async function deriveAesKey(myJwk, peerPubB64) {
        const myPriv = await crypto.subtle.importKey('jwk', myJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        const peerPub = await crypto.subtle.importKey('raw', b64ToBytes(peerPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPub }, myPriv, 256);
        return crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    }

    // Шифрование текста для собеседника
    async function encryptFor(peerUsername, myUsername, plaintext) {
        const myJwk = await loadPrivateKey(myUsername);
        if (!myJwk) return null;
        const res = await fetch('/api/e2ee/key/' + encodeURIComponent(peerUsername));
        const data = await res.json();
        const peerPub = data.publicKey;
        if (!peerPub) return null; // у собеседника E2EE не включён

        const aesKey = await deriveAesKey(myJwk, peerPub);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const enc = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv },
            aesKey,
            new TextEncoder().encode(String(plaintext))
        );
        const ivB64 = bytesToB64(iv);
        const ctB64 = bytesToB64(new Uint8Array(enc));
        return '[E2EE]' + ivB64 + ':' + ctB64 + ':' + peerUsername;
    }

    // Дешифровка входящего сообщения
    async function decryptMessage(raw, myUsername) {
        if (!raw || typeof raw !== 'string' || !raw.startsWith('[E2EE]')) return null;
        try {
            const body = raw.slice(6);
            const parts = body.split(':');
            if (parts.length < 3) return null;
            const ivB64 = parts[0], ctB64 = parts[1], senderName = parts[2];

            const myJwk = await loadPrivateKey(myUsername);
            if (!myJwk) return null;

            // публичный ключ ОТПРАВИТЕЛЯ
            const res = await fetch('/api/e2ee/key/' + encodeURIComponent(senderName));
            const data = await res.json();
            if (!data.publicKey) return null;

            const aesKey = await deriveAesKey(myJwk, data.publicKey);
            const dec = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: b64ToBytes(ivB64) },
                aesKey,
                b64ToBytes(ctB64)
            );
            return new TextDecoder().decode(dec);
        } catch (e) {
            console.warn('E2EE расшифровка не удалась');
            return null;
        }
    }

    // Включён ли E2EE для клиента
    function isEnabled() {
        return localStorage.getItem('hyper_e2ee') === '1';
    }

    return {
        generateKeys, savePrivateKey, loadPrivateKey,
        ensureKeyRegistered, encryptFor, decryptMessage, isEnabled
    };
})();