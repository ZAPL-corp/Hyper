let is2faEnabledGlobal = false;
let currentUserData = null;

// ==========================================
// MOBILE NAVIGATION
// ==========================================
const isMobile = () => window.innerWidth <= 768;

function switchPane(el, paneId) {
    document.querySelectorAll('.s-nav-item').forEach(i => i.classList.remove('active'));
    document.querySelectorAll('.s-pane').forEach(p => p.classList.remove('active'));
    el.classList.add('active');
    const pane = document.getElementById(paneId);
    pane.classList.add('active');

    // Ленивая загрузка данных при открытии панели
    if (paneId === 'pane-dev') loadBots();

    if (isMobile()) {
        document.getElementById('sRoot').classList.add('pane-open');
        // Scroll to top of pane
        document.querySelector('.s-main').scrollTop = 0;
    }
}

function closeMobilePane() {
    document.getElementById('sRoot').classList.remove('pane-open');
}

// ==========================================
// QR SCANNER (mobile camera)
// ==========================================
let qrScanStream = null;
let qrScanAnimFrame = null;
let qrScanDone = false;

async function loadJsQR() {
    if (window.jsQR) return; // already loaded
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
        s.onload = resolve;
        s.onerror = () => reject(new Error('Не удалось загрузить jsQR'));
        document.body.appendChild(s);
    });
}

async function openQrScanner() {
    const modal = document.getElementById('qrScanModal');
    const video = document.getElementById('qrScanVideo');
    const statusEl = document.getElementById('qrScanStatusText');

    modal.classList.add('active');
    qrScanDone = false;
    statusEl.textContent = 'Загрузка сканера…';
    statusEl.className = 'qr-scan-status';

    // Load jsQR on demand (non-blocking at startup)
    try {
        await loadJsQR();
    } catch (e) {
        statusEl.textContent = 'Нет интернета для загрузки сканера';
        statusEl.className = 'qr-scan-status error';
        return;
    }

    statusEl.textContent = 'Запрос доступа к камере…';

    try {
        qrScanStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
        });
        video.srcObject = qrScanStream;
        video.play();
        video.onloadedmetadata = () => {
            statusEl.textContent = 'Наведите на QR-код экрана входа';
            scanQrFrame();
        };
    } catch (err) {
        statusEl.textContent = 'Нет доступа к камере';
        statusEl.className = 'qr-scan-status error';
    }
}

function scanQrFrame() {
    if (qrScanDone) return;
    const video  = document.getElementById('qrScanVideo');
    const canvas = document.getElementById('qrScanCanvas');
    const ctx    = canvas.getContext('2d');

    if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width  = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: 'dontInvert'
        });

        if (code && code.data) {
            qrScanDone = true;
            handleQrResult(code.data);
            return;
        }
    }

    qrScanAnimFrame = requestAnimationFrame(scanQrFrame);
}

async function handleQrResult(qrData) {
    const statusEl = document.getElementById('qrScanStatusText');
    statusEl.textContent = 'QR-код найден! Подтверждение…';
    statusEl.className = 'qr-scan-status';

    // Extract token — can be a URL with ?token= or just the token string
    let token = qrData;
    try {
        const url = new URL(qrData);
        token = url.searchParams.get('token') || qrData;
    } catch (e) {
        // Not a URL, use as-is
    }

    try {
        const res = await fetch('/api/qr-login/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
        });
        const data = await res.json();
        if (res.ok && data.success) {
            statusEl.innerHTML = '<svg class="ico ico-check-circle" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> Устройство авторизовано!';
            statusEl.className = 'qr-scan-status success';
            setTimeout(() => closeQrScanner(), 2200);
        } else {
            statusEl.textContent = data.message || 'Ошибка подтверждения';
            statusEl.className = 'qr-scan-status error';
            setTimeout(() => {
                qrScanDone = false;
                statusEl.textContent = 'Наведите на QR-код экрана входа';
                statusEl.className = 'qr-scan-status';
                scanQrFrame();
            }, 2500);
        }
    } catch (e) {
        statusEl.textContent = 'Ошибка сети';
        statusEl.className = 'qr-scan-status error';
        setTimeout(() => {
            qrScanDone = false;
            statusEl.textContent = 'Наведите на QR-код экрана входа';
            statusEl.className = 'qr-scan-status';
            scanQrFrame();
        }, 2500);
    }
}

function closeQrScanner() {
    const modal = document.getElementById('qrScanModal');
    modal.classList.remove('active');
    qrScanDone = true;
    if (qrScanAnimFrame) { cancelAnimationFrame(qrScanAnimFrame); qrScanAnimFrame = null; }
    if (qrScanStream) {
        qrScanStream.getTracks().forEach(t => t.stop());
        qrScanStream = null;
    }
    const video = document.getElementById('qrScanVideo');
    video.srcObject = null;
}

// ==========================================
// SETTINGS FUNCTIONS
// ==========================================
function setTheme(theme) {
    const validThemes = ['dark', 'light'];
    const t = validThemes.includes(theme) ? theme : 'dark';
    localStorage.setItem('hyper_theme', t);
    document.body.classList.remove('light-theme');
    if (t === 'light') document.body.classList.add('light-theme');
    document.querySelectorAll('.s-theme-option').forEach(o => o.classList.remove('active'));
    const el = document.getElementById('theme-' + t);
    if (el) el.classList.add('active');
}

function setSendMode(mode) { localStorage.setItem('hyper_send_mode', mode); }

async function start2faSetup() {
    if (is2faEnabledGlobal) {
        if (!confirm('Отключить двухфакторную аутентификацию?')) return;
        const password = prompt('Введите пароль для подтверждения отключения');
        if (!password) return;
        const res = await fetch('/api/2fa/verify-toggle', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ enable: false, password })
        });
        if (res.ok) location.reload();
        else {
            const data = await res.json().catch(() => ({}));
            alert(data.message || 'Не удалось отключить 2FA');
        }
        return;
    }
    document.getElementById('btn2fa').style.display = 'none';
    document.getElementById('qrLoadText').style.display = 'block';
    setTimeout(async () => {
        const res = await fetch('/api/2fa/setup', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
            document.getElementById('qrLoadText').style.display = 'none';
            document.getElementById('qrCodeImg').src = data.qrCode;
            document.getElementById('qrZone').style.display = 'block';
        }
    }, 1200);
}

async function confirm2faActivation() {
    const token = document.getElementById('token2faInput').value.trim();
    const res = await fetch('/api/2fa/verify-toggle', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ token, enable: true })
    });
    if (res.ok) { alert('Google Authenticator привязан!'); location.reload(); }
    else { alert('Неверный код!'); }
}

function previewAvatar(input) {
    const file = input.files[0];
    if (!file) return;
    document.getElementById('avatarFileName').textContent = file.name;
    const reader = new FileReader();
    reader.onload = (e) => {
        const prev = document.getElementById('settingsAvatarPreview');
        prev.style.backgroundImage = `url(${e.target.result})`;
        prev.style.backgroundSize = 'cover';
        prev.style.backgroundPosition = 'center';
        prev.textContent = '';
    };
    reader.readAsDataURL(file);
}

async function saveProfile() {
    const fileInput = document.getElementById('avatarFileInput');
    const username  = document.getElementById('settingUsername').value;
    const doSave = (avatarBase64) => {
        fetch('/api/update-profile', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ username, customAvatar: avatarBase64 || '' })
        }).then(r => { if (r.ok) showSaved('Профиль сохранён!'); });
    };
    if (fileInput.files.length > 0) {
        const reader = new FileReader();
        reader.onload = (ev) => doSave(ev.target.result);
        reader.readAsDataURL(fileInput.files[0]);
    } else {
        doSave('');
    }
}

async function loadSessions() {
    const res = await fetch('/api/sessions');
    if (!res.ok) return;
    const sessions = await res.json();
    const container = document.getElementById('sessionsList');
    if (!sessions || sessions.length === 0) {
        container.innerHTML = '<div class="s-empty"><div class="s-empty-icon"><svg class="ico ico-monitor" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg></div><div class="s-empty-text">Нет активных сессий</div></div>';
        return;
    }
    container.innerHTML = sessions.map((s, i) => {
        let icon = '<svg class="ico ico-laptop" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"/></svg>';
        if (s.platform === 'android') icon = '<svg class="ico ico-mobile" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
        else if (s.platform === 'ios') icon = '<svg class="ico ico-apple" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.94c1.5 0 2.75 1.06 4 1.06 3 0 6-8 6-12.22A4.91 4.91 0 0 0 17 5c-2.22 0-4 1.44-5 2-1-.56-2.78-2-5-2a4.9 4.9 0 0 0-5 4.78C2 14 5 22 8 22c1.25 0 2.5-1.06 4-1.06Z"/><path d="M10 2c1 .5 2 2 2 5"/></svg>';
        else if (s.platform === 'windows') icon = '<svg class="ico ico-grid" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
        const isFirst = i === 0;
        const timeStr = s.timestamp ? new Date(s.timestamp).toLocaleString('ru-RU') : '';
        return `
        <div class="s-session-card" id="sc_${s.id}">
            <div class="s-session-icon">${icon}</div>
            <div class="s-session-info">
                <div class="s-session-device">${escapeHtml(s.device || 'Неизвестное устройство')} ${isFirst ? '<span style="font-size:11px;color:#2dc76d;margin-left:4px;">● Текущая</span>' : ''}</div>
                <div class="s-session-meta">${escapeHtml(s.ip || '')} ${timeStr ? '· ' + escapeHtml(timeStr) : ''}</div>
            </div>
            ${!isFirst ? `<button class="s-session-close" onclick="closeSession('${s.id}')">Завершить</button>` : ''}
        </div>`;
    }).join('');
}

async function closeSession(sessionId) {
    const res = await fetch('/api/sessions/close', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ sessionId })
    });
    if (res.ok) {
        const el = document.getElementById('sc_' + sessionId);
        if (el) { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; setTimeout(() => el.remove(), 300); }
    }
}

async function closeAllSessions() {
    if (!confirm('Завершить все сессии кроме текущей?')) return;
    const res = await fetch('/api/sessions');
    const sessions = await res.json();
    for (let i = 1; i < sessions.length; i++) {
        await closeSession(sessions[i].id);
    }
    await loadSessions();
}

async function savePrivacy() {
    const settings = {
        showOnline: document.getElementById('privOnline').checked,
        showLastSeen: document.getElementById('privLastSeen').checked,
        showAvatar: document.getElementById('privAvatar').checked,
        msgFriendsOnly: document.getElementById('privMsgFriends').checked,
        readReceipt: document.getElementById('privReadReceipt').checked,
        groupsAddedBy: document.getElementById('privGroups').value
    };
    localStorage.setItem('hyper_privacy', JSON.stringify(settings));
    showSaved('Конфиденциальность сохранена');
}

async function saveNotifs() {
    const settings = {
        dm: document.getElementById('notifDM').checked,
        sound: document.getElementById('notifSound').checked,
        groups: document.getElementById('notifGroups').checked,
        mentions: document.getElementById('notifMentions').checked,
        security: document.getElementById('notifSecurity').checked
    };
    localStorage.setItem('hyper_notifs', JSON.stringify(settings));
    showSaved('Уведомления сохранены');
}

async function saveAppearance() {
    const settings = {
        animations: document.getElementById('appAnimations').checked,
        compact: document.getElementById('compactMode').checked,
        fontSize: document.getElementById('fontSize').value
    };
    localStorage.setItem('hyper_premium_anims', settings.animations ? 'true' : 'false');
    localStorage.setItem('hyper_compact', settings.compact ? 'true' : 'false');
    if (settings.fontSize) {
        localStorage.setItem('hyper_scale', settings.fontSize + 'px');
        document.documentElement.style.fontSize = settings.fontSize + 'px';
    }
    localStorage.setItem('hyper_appearance', JSON.stringify(settings));
    showSaved('Внешний вид сохранён');
}

async function saveChatParams() {
    setSendMode(document.getElementById('sendModeSelect').value);
    localStorage.setItem('hyper_link_preview', document.getElementById('linkPreview').checked);
    showSaved('Параметры чата сохранены');
}

async function changePassword() {
    const cur = document.getElementById('currentPwd').value;
    const n   = document.getElementById('newPwd').value;
    const c   = document.getElementById('confirmPwd').value;
    if (!cur || !n) return alert('Заполните все поля!');
    if (n !== c) return alert('Пароли не совпадают!');
    if (n.length < 6) return alert('Пароль минимум 6 символов!');
    try {
        const res = await fetch('/api/change-password', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ currentPassword: cur, newPassword: n })
        });
        const data = await res.json();
        if (data.success) {
            showSaved('Пароль изменён');
            document.getElementById('currentPwd').value = '';
            document.getElementById('newPwd').value = '';
            document.getElementById('confirmPwd').value = '';
        } else {
            alert(data.message || 'Ошибка');
        }
    } catch (e) { alert('Ошибка сети'); }
}

async function confirmDeleteAccount() {
    if (!confirm('Вы уверены? Это действие НЕОБРАТИМО. Аккаунт будет удалён навсегда.')) return;
    // Шаг 1: запрос кода на почту
    try {
        const res = await fetch('/api/delete-account/request', { method: 'POST' });
        const data = await res.json();
        if (!data.success) {
            alert(data.message || 'Не удалось запросить код');
            return;
        }
        // Шаг 2: ввод кода и пароля
        const code = prompt('На вашу почту отправлен код подтверждения удаления. Введите его:');
        if (!code) return;
        if (!confirm('Всё ваши сообщения, чаты и данные будут удалены безвозвратно. Продолжить?')) return;
        const pass = prompt('Введите ваш пароль для подтверждения:');
        const res2 = await fetch('/api/delete-account/confirm', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ code: code.trim(), password: pass || '' })
        });
        const data2 = await res2.json();
        if (data2.success) {
            alert('Аккаунт удалён. До свидания!');
            window.location.href = '/';
        } else {
            alert(data2.message || 'Ошибка удаления');
        }
    } catch (e) { alert('Ошибка сети'); }
}

function clearCache() {
    const keys = Object.keys(localStorage).filter(k => k.startsWith('hyper_'));
    keys.forEach(k => localStorage.removeItem(k));
    showSaved('Кэш очищен');
}

async function exportData() {
    try {
        const [meRes, friendsRes, msgsRes] = await Promise.all([
            fetch('/api/me'), fetch('/api/friends/list'), fetch('/api/hyper-auth-messages')
        ]);
        const me = await meRes.json();
        const friendsData = await friendsRes.json();
        const authMsgs = await msgsRes.json();
        const exportObj = {
            exportedAt: new Date().toISOString(),
            account: { username: me.username, email: me.email, avatarColor: me.avatarColor, isPremium: me.isPremium },
            friends: (friendsData.friends || []).map(f => f.username),
            hyperAuthLog: (authMsgs.messages || []).map(m => {
                try { return JSON.parse(m.message); } catch { return m.message; }
            }),
            preferences: {
                theme: localStorage.getItem('hyper_theme') || 'dark',
                animations: localStorage.getItem('hyper_premium_anims') === 'true',
                sendMode: localStorage.getItem('hyper_send_mode') || 'enter',
                fontSize: localStorage.getItem('hyper_scale') || '16px'
            }
        };
        const blob = new Blob([JSON.stringify(exportObj, null, 2)], { type: 'application/json' });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href = url; a.download = `hyper-export-${me.username}-${Date.now()}.json`;
        a.click(); URL.revokeObjectURL(url);
        showSaved('Данные экспортированы');
    } catch (e) { alert('Ошибка экспорта: ' + e.message); }
}

async function logoutSession() {
    if (!confirm('Выйти из профиля?')) return;
    const res = await fetch('/api/logout', { method: 'POST' });
    if (res.ok) window.location.href = '/login';
}

function showSaved(msg) {
    const toast = document.createElement('div');
    toast.style.cssText = 'position:fixed;bottom:24px;right:24px;background:#0d1018;border:1px solid rgba(0,200,212,0.3);border-radius:12px;padding:12px 20px;font-size:13.5px;font-weight:600;color:#00c8d4;z-index:9999;box-shadow:0 8px 32px rgba(0,0,0,0.4);animation:slideInUp 0.22s ease;display:flex;align-items:center;gap:8px;';
    toast.innerHTML = '<span class="material-symbols-rounded" style="font-size:18px;">check_circle</span>' + msg;
    document.body.appendChild(toast);
    setTimeout(() => { toast.style.opacity = '0'; toast.style.transition = 'opacity 0.3s'; setTimeout(() => toast.remove(), 300); }, 2500);
}

async function loadBots() {
    try {
        const res = await fetch('/api/bots/list');
        const data = await res.json();
        const container = document.getElementById('botsList');
        const bots = data.bots || [];
        if (bots.length === 0) {
            container.innerHTML = '<div class="s-empty-text">Ботов пока нет. Создайте первого!</div>';
            return;
        }
        container.innerHTML = bots.map(b => `
            <div style="display:flex; align-items:center; gap:12px; padding:10px 12px; background:var(--bg-elevated); border:1px solid var(--border); border-radius:var(--radius-md); margin-bottom:8px; flex-wrap:wrap;">
                <div style="flex:1; min-width:150px;">
                    <div style="font-weight:700; color:var(--text-primary); font-size:14px;">${escapeHtml(b.name)}</div>
                    <div style="font-size:11px; color:var(--text-muted); word-break:break-all; user-select:all;">${escapeHtml(b.token)}</div>
                </div>
                <button class="s-btn s-btn-danger" onclick="deleteBot(${b.id}, this)" style="padding:6px 12px; font-size:12px;">Удалить</button>
            </div>
        `).join('');
    } catch (e) {}
}

function escapeHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function createBot() {
    const name = document.getElementById('newBotName').value.trim();
    if (!name) return alert('Введите имя бота');
    try {
        const res = await fetch('/api/bots/create', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
        });
        const data = await res.json();
        if (data.success) {
            document.getElementById('newBotName').value = '';
            alert('Бот создан! Токен:\n\n' + data.token + '\n\nСохраните его — он показывается только один раз.');
            loadBots();
        } else {
            alert(data.error || 'Ошибка');
        }
    } catch (e) { alert('Ошибка сети'); }
}

async function deleteBot(botId, btn) {
    if (!confirm('Удалить бота? Токен перестанет работать.')) return;
    try {
        const res = await fetch('/api/bots/delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ botId })
        });
        if (res.ok) { btn.closest('div').remove(); loadBots(); }
    } catch (e) {}
}

// ---- Верификация в настройках ----
    let settingsVerifyType = 'person';
    function selectSettingsVerifyType(t) {
        settingsVerifyType = t;
        document.getElementById('svtPerson').style.borderColor = t === 'person' ? 'var(--accent)' : 'var(--border)';
        document.getElementById('svtCompany').style.borderColor = t === 'company' ? 'var(--accent)' : 'var(--border)';
    }
    function openSettingsVerifyModal() {
        const user = currentUserData || {};
        // Если уже верифицирован или в процессе — сообщаем
        if (user.verified && ['blue','black','grey'].includes(user.verified)) {
            alert('Вы уже верифицированы!');
            return;
        }
        if (user.verified && ['pending','blue_pending','black_pending','grey_pending'].includes(user.verified)) {
            alert('Ваша заявка уже на рассмотрении. Ожидайте решения администрации.');
            return;
        }
        settingsVerifyType = 'person';
        document.getElementById('svtPerson').style.borderColor = 'var(--accent)';
        document.getElementById('svtCompany').style.borderColor = 'var(--border)';
        document.getElementById('settingsVerifyReason').value = '';
        document.getElementById('settingsVerifyModal').style.display = 'flex';
    }
    function closeSettingsVerifyModal() {
        document.getElementById('settingsVerifyModal').style.display = 'none';
    }
    async function submitSettingsVerifyRequest() {
        const reason = document.getElementById('settingsVerifyReason').value.trim();
        if (reason.length < 10) return alert('Опишите подробнее (минимум 10 символов)');
        try {
            const res = await fetch('/api/verify/request', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ targetType: settingsVerifyType, reason })
            });
            const data = await res.json();
            if (data.success) {
                closeSettingsVerifyModal();
                alert('Заявка отправлена на модерацию!');
                updateVerificationUI();
            } else {
                alert(data.error || 'Ошибка');
            }
        } catch (e) { alert('Ошибка сети'); }
    }
    function updateVerificationUI() {
        const user = currentUserData || {};
        const badge = document.getElementById('verifBadge');
        const desc = document.getElementById('verifDesc');
        const btn = document.getElementById('btnVerify');
        const v = user.verified || '';
        if (!v) {
            badge.textContent = '● Не верифицирован';
            badge.className = 's-badge s-badge-off';
            btn.style.display = '';
        } else if (['pending','blue_pending','black_pending','grey_pending'].includes(v)) {
            badge.textContent = '⏳ На рассмотрении';
            badge.className = 's-badge s-badge-off';
            btn.style.display = 'none';
            desc.textContent = 'Заявка на получение галочки отправлена. Ожидайте решения.';
        } else if (v === 'blue') {
            badge.innerHTML = '● <img src="/assets/badge-blue.png" style="display:inline-block;width:13px;height:13px;border-radius:50%;vertical-align:middle;"> Верифицирован (синяя)';
            badge.className = 's-badge s-badge-on';
            btn.style.display = 'none';
        } else if (v === 'black') {
            badge.innerHTML = '● <img src="/assets/badge-black.png" style="display:inline-block;width:13px;height:13px;border-radius:50%;vertical-align:middle;"> Верифицирован (чёрная)';
            badge.className = 's-badge s-badge-on';
            btn.style.display = 'none';
        }
    }

async function loadPage() {
    const res = await fetch('/api/me');
    if (!res.ok) return;
    const user = await res.json();
    currentUserData = user;

    document.getElementById('settingUsername').value = user.username || '';
    document.getElementById('displayUsername').textContent = user.username || '...';
    document.getElementById('displayEmail').textContent = user.email || '';

    // Avatar
    const prev = document.getElementById('settingsAvatarPreview');
    if (user.customAvatar) {
        prev.style.backgroundImage = `url(${user.customAvatar})`;
        prev.style.backgroundSize = 'cover';
        prev.style.backgroundPosition = 'center';
    } else {
        prev.textContent = (user.username || '?').charAt(0).toUpperCase();
        prev.style.background = user.avatarColor || 'var(--bg-elevated)';
        prev.style.display = 'flex'; prev.style.alignItems = 'center';
        prev.style.justifyContent = 'center'; prev.style.fontSize = '24px';
        prev.style.fontWeight = '800'; prev.style.color = '#fff';
    }

    is2faEnabledGlobal = !!user.twoFactorEnabled;
    const badge = document.getElementById('status2faBadge');
    const btn   = document.getElementById('btn2fa');
    if (is2faEnabledGlobal) {
        badge.textContent = '● Включено';
        badge.className = 's-badge s-badge-on';
        btn.textContent = 'Отключить';
        btn.style.display = '';
    }

    const theme = localStorage.getItem('hyper_theme') || 'dark';
    setTheme(theme);
    document.getElementById('sendModeSelect').value = localStorage.getItem('hyper_send_mode') || 'enter';

    const animsEnabled = localStorage.getItem('hyper_premium_anims') === 'true';
    document.getElementById('appAnimations').checked = animsEnabled;

    const compactEnabled = localStorage.getItem('hyper_compact') === 'true';
    document.getElementById('compactMode').checked = compactEnabled;

    const savedScale = localStorage.getItem('hyper_scale');
    if (savedScale) {
        const sz = parseInt(savedScale);
        const fontSel = document.getElementById('fontSize');
        if (fontSel && sz) fontSel.value = sz;
    }

    await loadSessions();
    updateVerificationUI();
    // E2EE: восстановить состояние тумблера
    const e2eeEl = document.getElementById('privE2EE');
    if (e2eeEl) e2eeEl.checked = localStorage.getItem('hyper_e2ee') === '1';
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (document.getElementById('qrScanModal').classList.contains('active')) {
            closeQrScanner();
        } else if (isMobile() && document.getElementById('sRoot').classList.contains('pane-open')) {
            closeMobilePane();
        } else {
            window.location.href = '/home';
        }
    }
});

window.onload = loadPage;

// ---- E2EE ----
async function toggleE2EE(checked) {
    localStorage.setItem('hyper_e2ee', checked ? '1' : '0');
    if (checked && currentUserData && typeof E2EE !== 'undefined') {
        try {
            await E2EE.ensureKeyRegistered(currentUserData.username);
            showSaved('E2EE включён, ключи сгенерированы 🔒');
        } catch (e) {
            alert('Не удалось сгенерировать ключи: ' + e.message);
            localStorage.setItem('hyper_e2ee', '0');
            const el = document.getElementById('privE2EE');
            if (el) el.checked = false;
        }
    } else {
        showSaved(checked ? 'E2EE включён' : 'E2EE выключен');
    }
}
