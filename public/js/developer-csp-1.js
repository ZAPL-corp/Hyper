function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    async function testToken() {
        const input = document.getElementById('testTokenInput').value.trim();
        const out = document.getElementById('testTokenResult');
        if (!input) { out.innerHTML = '<span style="color:#ff4757;">Введите токен</span>'; return; }
        out.innerHTML = '<span style="color:var(--text-muted);">Проверяем...</span>';
        try {
            const res = await fetch('/api/bot/me', { headers: { 'Authorization': 'Bearer ' + input } });
            const data = await res.json();
            if (res.ok) {
                out.innerHTML = '<span style="color:#2dc76d;">✓ Токен рабочий. Бот: <strong>' + escapeHtml(data.name) + '</strong> · владелец: ' + escapeHtml(data.owner) + '</span>';
            } else {
                out.innerHTML = '<span style="color:#ff4757;">✗ ' + escapeHtml(data.error || 'Недействительный токен') + '</span>';
            }
        } catch (e) { out.innerHTML = '<span style="color:#ff4757;">Ошибка сети</span>'; }
    }

    async function loadBots() {
        try {
            const res = await fetch('/api/bots/list');
            if (res.status === 401) {
                document.getElementById('botsList').innerHTML = '<div class="empty">Войдите в аккаунт, чтобы управлять ботами. <a href="/login" style="color:var(--accent)">Войти</a></div>';
                return;
            }
            const data = await res.json();
            const container = document.getElementById('botsList');
            const bots = data.bots || [];
            if (bots.length === 0) {
                container.innerHTML = '<div class="empty">Ботов пока нет. Создайте первого!</div>';
                return;
            }
            container.innerHTML = bots.map(b => `
                <div class="bot-row">
                    <div class="info">
                        <div class="name">${escapeHtml(b.name)}</div>
                        <div class="token">${escapeHtml(b.token)}</div>
                    </div>
                    <button class="btn btn-secondary" onclick="copyToken('${b.token}')">Копировать токен</button>
                    <button class="btn btn-danger" onclick="deleteBot(${b.id}, this)">Удалить</button>
                </div>
            `).join('');
        } catch (e) {}
    }

    function copyToken(token) {
        navigator.clipboard.writeText(token).then(() => alert('Токен скопирован')).catch(() => alert(token));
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
                alert('Бот создан! Токен:\n\n' + data.token + '\n\nСохраните его — показывается один раз.');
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
            if (res.ok) loadBots();
        } catch (e) {}
    }

    loadBots();
