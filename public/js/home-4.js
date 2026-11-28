let currentChannelView = null;

        async function openChannelsModal() {
            document.getElementById('channelsModal').classList.add('active');
            await loadChannelsList();
        }

        function closeChannelsModal() {
            document.getElementById('channelsModal').classList.remove('active');
        }

        async function loadChannelsList() {
            const container = document.getElementById('channelsList');
            try {
                const res = await fetch('/api/channels/list');
                const data = await res.json();
                const chans = data.channels || [];
                if (chans.length === 0) {
                    container.innerHTML = '<p style="color:var(--text-muted); font-size:13px;">Каналов пока нет. Создайте первый!</p>';
                    return;
                }
                container.innerHTML = chans.map(c => `
                    <div style="display:flex; align-items:center; gap:12px; padding:12px 14px; background:var(--bg-elevated); border:1.5px solid var(--border); border-radius:var(--radius-md); cursor:pointer;"
                         onclick="openChannelChat(${c.id})">
                        <div style="width:40px;height:40px;border-radius:12px;background:linear-gradient(135deg,#8b5cf6,#d946ef);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:16px;flex-shrink:0;">${escapeHtml(c.name.charAt(0).toUpperCase())}</div>
                        <div style="flex:1;min-width:0;">
                            <div style="font-weight:700;color:var(--text-primary);font-size:14px;">${escapeHtml(c.name)}</div>
                            <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(c.description || 'Без описания')} · ${c.subscribers} подписчиков</div>
                        </div>
                        <button onclick="event.stopPropagation(); toggleChannelSub(${c.id}, ${!c.subscribed}, this)"
                            style="padding:7px 14px;border-radius:var(--radius-full);border:1.5px solid ${c.subscribed ? 'rgba(255,71,87,0.3)' : 'var(--border-accent)'};background:${c.subscribed ? 'rgba(255,71,87,0.1)' : 'var(--accent-subtle)'};color:${c.subscribed ? '#ff4757' : 'var(--accent)'};font-size:12px;font-weight:700;cursor:pointer;flex-shrink:0;">
                            ${c.subscribed ? 'Отписаться' : 'Подписаться'}
                        </button>
                    </div>
                `).join('');
            } catch (e) {
                container.innerHTML = '<p style="color:var(--text-muted); font-size:13px;">Ошибка загрузки</p>';
            }
        }

        async function createChannel() {
            const name = document.getElementById('newChannelName').value.trim();
            if (!name) return alert('Введите название');
            try {
                const res = await fetch('/api/channels/create', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name })
                });
                const data = await res.json();
                if (data.success) {
                    document.getElementById('newChannelName').value = '';
                    await loadChannelsList();
                } else {
                    alert(data.error || 'Ошибка создания');
                }
            } catch (e) { alert('Ошибка сети'); }
        }

        async function toggleChannelSub(channelId, subscribe, btn) {
            try {
                const res = await fetch('/api/channels/toggle-sub', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ channelId, subscribe })
                });
                const data = await res.json();
                if (data.success) await loadChannelsList();
            } catch (e) {}
        }

        async function openChannelChat(channelId) {
            // Закрываем модалку каналов и переходим в чат канала
            document.getElementById('channelsModal').classList.remove('active');
            currentGroupId = null;
            currentChatPartner = '__channel_' + channelId + '__';
            document.getElementById('activeChatZone').style.display = 'flex';
            document.getElementById('emptyChatZone').style.display = 'none';
            document.getElementById('privacyBlockedZone').style.display = 'none';
            document.getElementById('callBtn').style.display = 'none';
            document.getElementById('appRoot').classList.add('chat-open');
            history.pushState(null, '', '/home/channel/' + channelId);
            await loadChannelPostsIntoChat(channelId);
        }

        async function loadChannelPostsIntoChat(channelId) {
            const container = document.getElementById('messagesContainer');
            try {
                const res = await fetch('/api/channels/' + channelId + '/posts');
                const data = await res.json();
                if (!data.channel) { alert('Канал не найден'); return; }
                currentChannelView = data.channel;
                document.getElementById('chatTitle').innerHTML = `<svg class="ico ico-broadcast" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M7.5 4.2a9 9 0 0 0 0 15.6"/><path d="M3.5 2a13.5 13.5 0 0 0 0 20"/><path d="M16.5 4.2a9 9 0 0 1 0 15.6"/><path d="M20.5 2a13.5 13.5 0 0 1 0 20"/></svg> ${escapeHtml(data.channel.name)}`;
                let channelMods = [];
                try { channelMods = JSON.parse(data.channel.moderators || '[]'); } catch (e) { channelMods = []; }
                const isOwner = data.channel.owner === myInfo.username;
                const canPost = isOwner || channelMods.includes(myInfo.username);
                document.getElementById('sidebarMembersZone').style.display = 'none';
                container.innerHTML = '';
                // Поле ввода для владельца
                const inputBar = document.getElementById('bottomInputBar');
                if (inputBar) inputBar.style.display = 'none';
                const oldExtra = document.getElementById('channelPostComposer');
                if (oldExtra) oldExtra.remove();
                if (canPost) {
                    const comp = document.createElement('div');
                    comp.id = 'channelPostComposer';
                    comp.style.cssText = 'display:flex; gap:8px; padding:0 0 10px;';
                    comp.innerHTML = `
                        <input type="text" id="newPostInput" placeholder="Написать пост в канал..." style="flex:1; background:var(--bg-surface); border:1.5px solid var(--border); border-radius:var(--radius-md); padding:9px 12px; color:var(--text-primary); font-size:14px; outline:none;">
                        <button onclick="postToChannelFromChat()" style="padding:9px 18px;border-radius:var(--radius-md);background:var(--accent);color:#000;font-weight:700;border:none;cursor:pointer;">Пост</button>`;
                    inputBar.parentNode.insertBefore(comp, inputBar);
                    document.getElementById('newPostInput').addEventListener('keydown', (e) => {
                        if (e.key === 'Enter') { e.preventDefault(); postToChannelFromChat(); }
                    });
                    if (isOwner) {
                        const modBtn = document.createElement('button');
                        modBtn.type = 'button';
                        modBtn.textContent = 'Модераторы';
                        modBtn.style.cssText = 'padding:9px 12px;border-radius:var(--radius-md);background:var(--bg-surface);border:1px solid var(--border);color:var(--text-secondary);font-size:13px;cursor:pointer;white-space:nowrap;';
                        modBtn.onclick = manageChannelModerators;
                        comp.appendChild(modBtn);
                    }
                }
                const posts = data.posts || [];
                if (posts.length === 0) {
                    container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:36px;margin-bottom:10px;"><svg class="ico ico-broadcast" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M7.5 4.2a9 9 0 0 0 0 15.6"/><path d="M3.5 2a13.5 13.5 0 0 0 0 20"/><path d="M16.5 4.2a9 9 0 0 1 0 15.6"/><path d="M20.5 2a13.5 13.5 0 0 1 0 20"/></svg></div><div style="font-size:15px;font-weight:700;">Постов пока нет</div></div>';
                } else {
                    posts.forEach(p => {
                        const senderLabel = p.sender === myInfo.username ? 'Вы' : p.sender;
                        renderMessage(senderLabel, p.message, '#8b5cf6', '', p.id, false, p.created_at);
                    });
                }
                container.scrollTop = container.scrollHeight;
            } catch (e) { alert('Ошибка загрузки канала'); }
        }

        async function manageChannelModerators() {
            if (!currentChannelView) return;
            const input = prompt('Ник модератора. Чтобы снять — начните с минуса (например: -nick):', '');
            if (!input || !input.trim()) return;
            let action = 'add';
            let username = input.trim();
            if (username.startsWith('-')) { action = 'remove'; username = username.slice(1).trim(); }
            if (!username) return;
            try {
                const res = await fetch('/api/channels/' + currentChannelView.id + '/moderators', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action, username })
                });
                const data = await res.json();
                if (data.success) {
                    currentChannelView.moderators = JSON.stringify(data.moderators || []);
                    showGlobalToast('Модераторы', (action === 'add' ? 'Добавлен: ' : 'Снят: ') + username, null);
                } else {
                    alert(data.error || 'Ошибка');
                }
            } catch (e) { alert('Ошибка сети'); }
        }

        async function postToChannelFromChat() {
            if (!currentChannelView) return;
            const input = document.getElementById('newPostInput');
            const msg = input.value.trim();
            if (!msg) return;
            try {
                const res = await fetch('/api/channels/' + currentChannelView.id + '/post', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: msg })
                });
                const data = await res.json();
                if (data.success) {
                    input.value = '';
                    renderMessage('Вы', msg, '#8b5cf6', '', data.id, true);
                } else {
                    alert(data.error || 'Ошибка');
                }
            } catch (e) { alert('Ошибка сети'); }
        }

        function closeChannelView() {
            document.getElementById('channelViewModal').classList.remove('active');
            currentChannelView = null;
            const bar = document.getElementById('bottomInputBar');
            if (bar) bar.style.display = '';
        }

    // ПОДДЕРЖКА: логика
        function openSupportModal() {
            document.getElementById('supportMessage').value = '';
            document.getElementById('supportModal').classList.add('active');
            setTimeout(() => document.getElementById('supportMessage').focus(), 100);
        }

        function closeSupportModal() {
            document.getElementById('supportModal').classList.remove('active');
        }

        async function sendSupportTicket() {
            const msg = document.getElementById('supportMessage').value.trim();
            if (!msg) return alert('Опишите вашу проблему');
            try {
                const res = await fetch('/api/support/ticket', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: msg })
                });
                const data = await res.json();
                if (data.success) {
                    closeSupportModal();
                    alert('Заявка №' + data.ticketId + ' отправлена! Ответ придёт в чат от HYPER Support.');
                } else {
                    alert(data.error || 'Ошибка');
                }
            } catch (e) { alert('Ошибка сети'); }
        }

        // Новая заявка в поддержку (для админов) — регистрируем в основном сокет-блоке
