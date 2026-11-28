let socket;
        let myInfo = {};
        let botNames = [];
        let currentChatPartner = '';
        let partnerInfo = {};
        let currentGroupId = null;

        function applyPreferences() {
            // Тема
            const theme = localStorage.getItem('hyper_theme');
            if (theme === 'light') {
                document.body.classList.add('light-theme');
            } else {
                document.body.classList.remove('light-theme');
            }
            // Масштаб шрифта
            const savedScale = localStorage.getItem('hyper_scale') || '16px';
            document.documentElement.style.fontSize = savedScale;
            // Анимации
            const hasAnims = localStorage.getItem('hyper_premium_anims') === 'true';
            document.body.classList.toggle('hyper-animations-active', hasAnims);
        }

        // Наблюдатель за сменой собеседника
        let lastCheckedPartner = null;
        setInterval(() => {
            if (typeof currentChatPartner !== 'undefined' && currentChatPartner && currentChatPartner !== lastCheckedPartner) {
                lastCheckedPartner = currentChatPartner;
                if (typeof socket !== 'undefined' && socket) {
                    socket.emit('get_chat_history', currentChatPartner);
                }
                updateE2eeBadge();
            }
        }, 300);

        function createAvatarHtml(username, color, customUrl) {
            const safeColor = String(color || '#00adb5').replace(/[^a-zA-Z0-9#,.()\s]/g, '');
            const safeCustom = (customUrl && (/^data:image\/(png|jpe?g|gif|webp);base64,/.test(customUrl) || /^(?:https?:\/\/[^/]+)?\/media\/[a-z0-9]+\.(png|jpe?g|gif|webp)$/i.test(customUrl))) ? customUrl : '';
            const safeName = String(username || '?').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
            if (safeCustom) return `<div class="avatar-circle" style="background-image: url('${safeCustom}')"></div>`;
            return `<div class="avatar-letter" style="background-color: ${safeColor}">${safeName.charAt(0).toUpperCase()}</div>`;
        }

        // Бейджи верификации — PNG из assets
        //  blue          — синяя ровная (верифицирован)
        //  blue_pending  — синяя кривая (в процессе)
        //  black         — чёрная ровная (бренд верифицирован)
        //  black_pending — чёрная кривая/полупрозрачная (бренд в процессе)
        //  grey          — серая ровная
        //  grey_pending  — серая полупрозрачная
        function verifiedBadge(status) {
            if (!status) return '';
            let src = '';
            let opacity = 1;
            if (status === 'blue') src = '/assets/badge-blue.png';
            else if (status === 'blue_pending') { src = '/assets/badge-blue-pending.png'; opacity = 0.65; }
            else if (status === 'black') src = '/assets/badge-black.png';
            else if (status === 'black_pending') { src = '/assets/badge-black.png'; opacity = 0.55; }
            else if (status === 'grey') src = '/assets/badge-grey.png';
            else if (status === 'grey_pending') { src = '/assets/badge-grey.png'; opacity = 0.55; }
            if (!src) return '';
            const pending = status.includes('pending');
            return `<img src="${src}" alt="✓" title="${pending ? 'Верификация на проверке' : 'Верифицированный аккаунт'}" style="display:inline-block;vertical-align:middle;margin-left:5px;width:22px;height:22px;opacity:${opacity};flex-shrink:0;border-radius:50%;object-fit:contain;">`;
        }

        function closeMobileChat() {
            document.getElementById('appRoot').classList.remove('chat-open');
            history.pushState(null, '', '/home');
            location.reload();
        }

        document.getElementById('messageInput').addEventListener('keydown', (e) => {
            // Enter — отправить; Shift+Enter — новая строка
            if (e.key === 'Enter' && !e.shiftKey && localStorage.getItem('hyper_send_mode') !== 'button') {
                e.preventDefault();
                handleSend();
            }
        });

        // Авторасширение textarea по мере ввода
        function autoGrowInput() {
            const el = document.getElementById('messageInput');
            if (!el) return;
            el.style.height = 'auto';
            el.style.height = Math.min(el.scrollHeight, 120) + 'px';
        }
        document.getElementById('messageInput').addEventListener('input', () => {
            autoGrowInput();
            if (!socket || (!currentChatPartner && !currentGroupId)) return;
            if (currentGroupId) {
                socket.emit('typing', { roomId: currentGroupId, isGroup: true });
            } else if (currentChatPartner && currentChatPartner !== '__favorites__') {
                socket.emit('typing', { roomId: currentChatPartner, isGroup: false });
            }
        });

        function handleSend() {
            const input = document.getElementById('messageInput');
            if (!input.value.trim() || !currentChatPartner) return;
            handleSendMessage(input.value, currentChatPartner, false);
            input.value = '';
        }

        // Единая отправка ЛС с поддержкой E2EE
        async function handleSendMessage(text, to, isGroupMsg) {
            let payload = text;
            let encrypted = false;
            const isSpecial = to === '__favorites__' || to === '__hyperauth__';
            if (!isGroupMsg && !isSpecial && typeof E2EE !== 'undefined' && E2EE.isEnabled()) {
                let enc = null;
                try { enc = await E2EE.encryptFor(to, myInfo.username, text); } catch (e) { enc = null; }
                if (!enc) {
                    alert('Сообщение не отправлено: у собеседника нет ключа E2EE. Попросите его включить шифрование в настройках.');
                    return;
                }
                payload = enc;
                encrypted = true;
            }
            const display = encrypted ? '🔒 ' + text : text;
            socket.emit('private_message', { to, message: payload, senderAvatarColor: myInfo.avatarColor, senderCustomAvatar: myInfo.customAvatar });
            window.renderMessage('Вы', display, myInfo.avatarColor, myInfo.customAvatar, null, true);
        }

        function formatMsgTime(ts) {
            if (!ts) return new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
            const d = new Date(ts);
            if (isNaN(d.getTime())) return new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
            return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        }

        let msgIdCounter = Date.now();
        function renderMessage(sender, text, color, avatarUrl, msgId, isNew, ts) {
            const id = msgId || ('local_' + (msgIdCounter++));
            const container = document.getElementById('messagesContainer');
            const msgType = currentGroupId ? 'group' : 'private';
            const animClass = isNew ? 'msg-row msg-new-in' : 'msg-row';
            const safeSender = String(sender == null ? '' : sender).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
            const safeColor = String(color || '#00adb5').replace(/[^a-zA-Z0-9#,.()\s]/g, '');
            const safeCustom = (avatarUrl && (/^data:image\/(png|jpe?g|gif|webp);base64,/.test(avatarUrl) || /^(?:https?:\/\/[^/]+)?\/media\/[a-z0-9]+\.(png|jpe?g|gif|webp)$/i.test(avatarUrl))) ? avatarUrl : '';
            // Ссылки в тексте → кликабельные (после экранирования, безопасно)
            const linkified = String(text == null ? '' : text)
                .replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
                .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer" class="msg-link">$1</a>');
            const timeStr = formatMsgTime(ts);
            container.insertAdjacentHTML('beforeend', `
                <div class="${animClass}" id="msgrow_${id}" data-msg-id="${id}" data-msg-type="${msgType}">
                    ${createAvatarHtml(safeSender, safeColor, safeCustom)}
                    <div class="msg-bubble">
                        <h5>${safeSender} <span class="msg-time">${timeStr}</span></h5>
                        <p>${linkified}</p>
                        <div class="msg-reactions" id="reactions_${id}"></div>
                    </div>
                    <div class="react-trigger" onclick="toggleReactionPicker(event, '${id}', '${msgType}')"><svg class="ico ico-smile" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg></div>
                </div>
            `);
            container.scrollTop = container.scrollHeight;
            if (msgId && !String(msgId).startsWith('local_')) {
                loadReactions(msgId, msgType);
            }
        }

        async function loadReactions(msgId, msgType) {
            try {
                const r = await fetch(`/api/reactions/${msgType}/${msgId}`);
                const data = await r.json();
                renderReactions(msgId, data.reactions || {});
            } catch(e) {}
        }

        function renderReactions(msgId, reactions) {
            const zone = document.getElementById('reactions_' + msgId);
            if (!zone) return;
            zone.innerHTML = '';
            Object.entries(reactions).forEach(([emoji, users]) => {
                const isMine = users.includes(myInfo.username);
                const badge = document.createElement('span');
                badge.className = 'reaction-badge' + (isMine ? ' mine' : '');
                badge.title = users.join(', ');
                badge.innerHTML = `${emoji} <span>${users.length}</span>`;
                badge.onclick = () => sendReaction(msgId, document.getElementById('msgrow_' + msgId)?.dataset.msgType || 'private', emoji);
                zone.appendChild(badge);
            });
        }

        let activePickerMsgId = null;
        function toggleReactionPicker(e, msgId, msgType) {
            e.stopPropagation();
            // Закрываем старый
            document.querySelectorAll('.reaction-picker-popup.active').forEach(p => p.remove());
            activePickerMsgId = null;

            const trigger = e.currentTarget;
            const picker = document.createElement('div');
            picker.className = 'reaction-picker-popup active';
            const emojis = ['👍','❤️','😂','😮','😢','😡','🔥','👏'];
            emojis.forEach(emoji => {
                const btn = document.createElement('span');
                btn.className = 'reaction-pick-btn';
                btn.textContent = emoji;
                btn.onclick = (ev) => {
                    ev.stopPropagation();
                    sendReaction(msgId, msgType, emoji);
                    picker.remove();
                };
                picker.appendChild(btn);
            });
            trigger.parentElement.style.position = 'relative';
            trigger.parentElement.appendChild(picker);
            activePickerMsgId = msgId;

            setTimeout(() => {
                document.addEventListener('click', () => { picker.remove(); activePickerMsgId = null; }, { once: true });
            }, 10);
        }

        async function sendReaction(msgId, msgType, emoji) {
            if (String(msgId).startsWith('local_')) return; // Нельзя ставить реакции на несохранённые сообщения
            try {
                await fetch('/api/reactions/toggle', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ messageId: msgId, messageType: msgType, emoji })
                });
                await loadReactions(msgId, msgType);
            } catch(e) {}
        }

        function toggleEmojiPicker(e) { e.stopPropagation(); document.getElementById('emojiPicker').classList.toggle('active'); }
        document.addEventListener('click', () => document.getElementById('emojiPicker').classList.remove('active'));
        function insertEmoji(emoji) {
            const input = document.getElementById('messageInput');
            input.value += emoji;
            input.focus();
            autoGrowInput();
        }

        // Глобальное toast уведомление (работает на любой странице)
        function showGlobalToast(from, message, chatUrl, avatarColor) {
            // Проверяем: если мы уже в этом чате — не показываем
            if (chatUrl && window.location.pathname === chatUrl) return;
            if (currentChatPartner === from && window.location.pathname.includes('/home/chat/')) return;

            const toast = document.createElement('div');
            toast.className = 'hyper-toast';
            const safeFrom = escapeHtml(from);
            const safeMsg = escapeHtml((message || '').substring(0, 60));
            const safeColor = String(avatarColor || '#00adb5').replace(/[^a-zA-Z0-9#,.()\s]/g, '');
            toast.innerHTML = `
                <div class="toast-avatar" style="background:${safeColor}">${escapeHtml((from || '?').charAt(0).toUpperCase())}</div>
                <div class="toast-body">
                    <div class="toast-from">${safeFrom}</div>
                    <div class="toast-msg">${safeMsg}</div>
                </div>
            `;
            toast.onclick = () => { window.location.href = chatUrl || '/home'; toast.remove(); };
            document.body.appendChild(toast);
            // Браузерное уведомление
            if ('Notification' in window && Notification.permission === 'granted') {
                const n = new Notification('HYPER — ' + from, {
                    body: message.substring(0, 80),
                    icon: '/assets/icon.png',
                    tag: 'hyper-' + from
                });
                n.onclick = () => { window.focus(); window.location.href = chatUrl; n.close(); };
            }
            setTimeout(() => { toast.style.opacity = '0'; toast.style.transition = 'opacity 0.4s'; setTimeout(() => toast.remove(), 400); }, 5000);
        }

        function showDesktopNotification(from, message) {
            showGlobalToast(from, message, '/home/chat/' + encodeURIComponent(from));
        }

        function connectWebSockets(username) {
            socket = io();

            socket.emit('identify', username);
            // повторная идентификация после обрыва связи: сервер теряет привязку socket.id
            if (!socket.__identifyHooked) {
                socket.__identifyHooked = true;
                socket.on('connect', () => {
                    try { socket.emit('identify', username); } catch (e) {}
                });
                socket.on('disconnect', () => {});
            }

            // История личных сообщений
            socket.on('chat_history_response', ({ withUser, history, avatars }) => {
                if (withUser !== currentChatPartner) return;
                const container = document.getElementById('messagesContainer');
                container.innerHTML = '';
                const avatarsMap = avatars || {};
                // Дешифруем E2EE-сообщения в истории
                history.forEach(async (msg) => {
                    const isMe = msg.sender === username;
                    const displayName = isMe ? 'Вы' : msg.sender;
                    const av = avatarsMap[msg.sender] || {};
                    let text = msg.message;
                    let locked = false;
                    if (typeof E2EE !== 'undefined' && typeof text === 'string' && text.startsWith('[E2EE]')) {
                        try {
                            const dec = await E2EE.decryptMessage(text, username);
                            if (dec !== null) { text = dec; locked = true; }
                            else text = '🔒 Не удалось расшифровать (возможно, ключ утерян)';
                        } catch (e) { text = '🔒 Не удалось расшифровать'; }
                    }
                    renderMessage(displayName, (locked ? '🔒 ' : '') + text, av.color || (isMe ? myInfo.avatarColor : ''), av.customAvatar || (isMe ? myInfo.customAvatar : ''), msg.id, false, msg.timestamp);
                });
                container.scrollTop = container.scrollHeight;
            });

            // Получение нового личного сообщения
            socket.on('msg_receive', ({ id, from, message, avatarColor, customAvatar }) => {
                const renderNow = (text) => {
                    if (currentChatPartner === from) {
                        window.renderMessage(from, text, avatarColor, customAvatar, id, true);
                    } else {
                        showDesktopNotification(from, text.replace(/^🔒 /, ''));
                    }
                };
                // E2EE: пробуем расшифровать
                if (typeof E2EE !== 'undefined' && typeof message === 'string' && message.startsWith('[E2EE]') && typeof username !== 'undefined') {
                    E2EE.decryptMessage(message, username).then(dec => {
                        if (dec !== null) renderNow('🔒 ' + dec);
                        else renderNow('🔒 Не удалось расшифровать');
                    }).catch(() => renderNow('🔒 Не удалось расшифровать'));
                } else {
                    renderNow(message);
                }
            });

            // Удаление сообщения (собеседник удалил) — убрать с экрана
            socket.on('msg_deleted', ({ id }) => {
                const row = document.getElementById('msgrow_' + id);
                if (row) row.remove();
            });

            // Новый пост в канале (для подписчиков)
            socket.on('channel_post', ({ channelName, from, message }) => {
                showGlobalToast('📢 ' + channelName, (message || '').substring(0, 60), null, '#8b5cf6');
            });

            // Новая заявка в поддержку (для админов/владельцев)
            socket.on('support_ticket', ({ from, message }) => {
                showGlobalToast('🛟 Заявка от ' + from, (message || '').substring(0, 60), null, '#23a55a');
            });

            // Индикатор печати
            socket.on('user_typing', ({ roomId, username: typingUser, isGroup }) => {
                const indicator = document.getElementById('typingIndicator');
                if (!indicator) return;
                const isRelevant = isGroup ? (roomId == currentGroupId) : (currentChatPartner === typingUser);
                if (isRelevant) {
                    indicator.textContent = typingUser + ' печатает...';
                    clearTimeout(window._typingHideTimer);
                    window._typingHideTimer = setTimeout(() => { indicator.textContent = ''; }, 3000);
                }
            });

            // Глобальные уведомления (работают на home/friends/любой странице)
            socket.on('global_notification', ({ from, message, chatUrl, isGroup, groupName }) => {
                // Если мы уже смотрим этот чат — не показываем toast
                const alreadyHere = (
                    (!isGroup && currentChatPartner === from) ||
                    (isGroup && chatUrl && window.location.pathname === chatUrl)
                );
                if (!alreadyHere) {
                    const displayFrom = isGroup ? (groupName || from) : from;
                    const displayMsg = isGroup ? message.replace(/^\[.*?\] /, '') : message;
                    showGlobalToast(displayFrom, displayMsg, chatUrl || '/home', null);
                }
                // Счётчик непрочитанных (только если не в этом чате)
                if (!alreadyHere && !isGroup && from && from !== myInfo.username) {
                    if (!window._unreadCounts) window._unreadCounts = {};
                    window._unreadCounts[from] = (window._unreadCounts[from] || 0) + 1;
                    updateUnreadBadges();
                }
            });

            // Сброс непрочитанных при открытии чата (сервер шлёт историю)
            socket.on('chat_history_response', ({ withUser }) => {
                if (window._unreadCounts && window._unreadCounts[withUser]) {
                    window._unreadCounts[withUser] = 0;
                    updateUnreadBadges();
                }
            });

            // Алёрт безопасности (вход с нового IP)
            socket.on('security_alert', ({ message }) => {
                const toast = document.createElement('div');
                toast.className = 'hyper-toast';
                toast.style.borderColor = '#ff4d4d';
                toast.innerHTML = `<div class="toast-avatar" style="background:#ff4d4d"><svg class="ico ico-warn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg></div><div class="toast-body"><div class="toast-from">Безопасность</div><div class="toast-msg">${escapeHtml(message)}</div></div>`;
                document.body.appendChild(toast);
                setTimeout(() => toast.remove(), 10000);
            });

            // HYPER Auth — уведомление о входе
            socket.on('hyper_auth_notification', ({ ip }) => {
                showHyperAuthNotification(ip);
            });

            socket.on('avatar_update_success', () => { location.reload(); });
        }

        async function initApp() {
            if ("Notification" in window && Notification.permission === "default") {
                Notification.requestPermission();
            }
            applyPreferences();

            // Retry fetch /api/me up to 8 times (handles server not ready yet)
            let res;
            for (let attempt = 0; attempt < 8; attempt++) {
                try {
                    res = await fetch('/api/me');
                    if (res.ok) break;
                    if (res.status === 401) { window.location.href = '/login'; return; }
                } catch (e) {
                    // Server not ready yet, wait and retry
                    if (attempt < 7) {
                        await new Promise(r => setTimeout(r, 600));
                        continue;
                    }
                    // Show error after all retries exhausted
                    document.getElementById('profileName').innerHTML = '<svg class="ico ico-warn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> Нет связи';
                    return;
                }
                await new Promise(r => setTimeout(r, 600));
            }
            if (!res || !res.ok) { window.location.href = '/login'; return; }

            try { myInfo = await res.json(); } catch(e) { window.location.href = '/login'; return; }

            document.getElementById('profileName').innerHTML = escapeHtml(myInfo.username) + verifiedBadge(myInfo.verified || '');
            document.getElementById('myAvatarZone').innerHTML = createAvatarHtml(myInfo.username, myInfo.avatarColor, myInfo.customAvatar);

            // Админ-кнопка «Заявки» — только для админов
            if (myInfo.isAdmin) {
                document.getElementById('adminVerifyLink').style.display = 'flex';
            }

            connectWebSockets(myInfo.username);

            // E2EE: если тумблер включён — гарантируем наличие ключа на сервере
            if (typeof E2EE !== 'undefined' && E2EE.isEnabled() && myInfo.username) {
                E2EE.ensureKeyRegistered(myInfo.username).catch(() => {});
            }

            if ('Notification' in window && Notification.permission === 'default') {
                Notification.requestPermission();
            }

            // Обработка активного чата
            const path = window.location.pathname;
            if (path.includes('/home/chat/')) {
                currentChatPartner = decodeURIComponent(path.split('/').pop());
                document.getElementById('appRoot').classList.add('chat-open');
                document.getElementById('emptyChatZone').style.display = 'none';
                const isFriend = myInfo.friendsList.includes(currentChatPartner);
                const isBot = botNames.includes(currentChatPartner);
                if (!isFriend && !isBot && currentChatPartner !== myInfo.username) {
                    document.getElementById('activeChatZone').style.display = 'none';
                    document.getElementById('privacyBlockedZone').style.display = 'flex';
                } else {
                    document.getElementById('activeChatZone').style.display = 'flex';
                    document.getElementById('sidebarMembersZone').style.display = 'flex';
                    document.getElementById('chatTitle').innerHTML = `<svg class="ico ico-chat" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg> ${currentChatPartner}`;
                    socket.emit('get_chat_history', currentChatPartner);
                    loadPinnedForChat();
                    updateE2eeBadge();
                    updateDmInfoPanel(currentChatPartner);
                }
            } else if (path.includes('/home/group/')) {
                const gid = parseInt(path.split('/').pop());
                currentGroupId = gid;
                document.getElementById('appRoot').classList.add('chat-open');
                document.getElementById('emptyChatZone').style.display = 'none';
                document.getElementById('activeChatZone').style.display = 'flex';
                document.getElementById('sidebarMembersZone').style.display = 'flex';
                socket.emit('get_group_history', { groupId: gid });
                loadGroupInfoPanel(gid);
            } else if (path.includes('/home/channel/')) {
                const cid = parseInt(path.split('/').pop());
                if (!isNaN(cid)) {
                    await openChannelChat(cid);
                }
            }

            // Список друзей
            const friendsRes = await fetch('/api/friends/list');
            const data = await friendsRes.json();
            let onlineUsers = [];
            // Список ботов (чтобы можно было открыть чат с ботом напрямую)
            try {
                const botsRes = await fetch('/api/bots/names');
                const botsData = await botsRes.json();
                botNames = botsData.names || [];
            } catch(e) {}
            try {
                const statusRes = await fetch('/api/status');
                const statusData = await statusRes.json();
                onlineUsers = statusData.online || [];
            } catch(e) {}
            if (data && data.friends && data.friends.length > 0) {
                const listZone = document.getElementById('friendsConversationsList');
                listZone.innerHTML = '';
                // Сортировка: сначала онлайн, затем по алфавиту
                const sortedFriends = [...data.friends].sort((a, b) => {
                    // сначала те, у кого сообщение было позже
                    const at = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
                    const bt = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
                    if (at !== bt) return bt - at;
                    const aOn = onlineUsers.includes(a.username) ? 1 : 0;
                    const bOn = onlineUsers.includes(b.username) ? 1 : 0;
                    if (aOn !== bOn) return bOn - aOn;
                    return (a.username || '').localeCompare(b.username || '');
                });
                sortedFriends.forEach(f => {
                    const isActive = currentChatPartner === f.username ? 'active' : '';
                    if (isActive) partnerInfo = f;
                    const isOnline = onlineUsers.includes(f.username);
                    const safeName = escapeHtml(f.username);
                    const chatUrl = '/home/chat/' + encodeURIComponent(f.username);
                    const statusDot = `<span style="width:8px;height:8px;border-radius:50%;background:${isOnline ? '#22c55e' : '#3e4a5a'};flex-shrink:0;margin-left:auto;"></span>`;
                    const unread = (window._unreadCounts && window._unreadCounts[f.username]) || 0;
                    const badgeHtml = unread > 0
                        ? `<span class="unread-badge" data-unread-for="${f.username}">${unread > 99 ? '99+' : unread}</span>`
                        : '';
                    listZone.innerHTML += `
                        <div class="chat-link ${isActive}" data-username="${f.username}" onclick="location.href='${chatUrl}'">
                            <div style="position:relative;flex-shrink:0;">
                                ${createAvatarHtml(f.username, f.avatarColor, f.customAvatar)}
                                <span style="position:absolute;bottom:0;right:0;width:9px;height:9px;border-radius:50%;background:${isOnline ? '#22c55e' : '#3e4a5a'};border:2px solid var(--bg-surface);"></span>
                            </div>
                            <div style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeName}</div>
                            ${badgeHtml}
                            <span style="font-size:10px;color:${isOnline ? '#22c55e' : 'var(--text-muted)'};flex-shrink:0;">${isOnline ? 'онлайн' : 'офлайн'}</span>
                        </div>
                    `;
                });
                // Периодически обновлять статус онлайн
                setInterval(async () => {
                    try {
                        const sr = await fetch('/api/status');
                        const sd = await sr.json();
                        const online = sd.online || [];
                        document.querySelectorAll('#friendsConversationsList .chat-link').forEach(link => {
                            const nameEl = link.querySelector('div[style*="flex:1"]');
                            if (!nameEl) return;
                            const uname = nameEl.textContent.trim();
                            const isOn = online.includes(uname);
                            const dots = link.querySelectorAll('span[style*="border-radius:50%"]');
                            dots.forEach(d => { d.style.background = isOn ? '#22c55e' : '#3e4a5a'; });
                            const label = link.querySelector('span[style*="font-size:10px"]');
                            if (label) { label.style.color = isOn ? '#22c55e' : 'var(--text-muted)'; label.textContent = isOn ? 'онлайн' : 'офлайн'; }
                        });
                    } catch(e) {}
                }, 15000);
            }
        }

        let contextMenu = null;

        window.addEventListener('DOMContentLoaded', () => {
            contextMenu = document.getElementById('customContextMenu');

            if (contextMenu) {
                contextMenu.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
            }
        });

        // ---- Контекстное меню сообщений ----
        let contextMsgId = null;
        let contextMsgText = '';
        let contextMsgSender = '';
        let contextMsgImg = null;

        window.addEventListener('contextmenu', (e) => {
            if (!contextMenu) return;

            // Если клик был по сообщению (.msg-row) — запоминаем его
            const row = e.target.closest ? e.target.closest('.msg-row') : null;
            if (row && row.dataset && row.dataset.msgId) {
                contextMsgId = row.dataset.msgId;
                contextMsgSender = row.querySelector('h5') ? row.querySelector('h5').textContent : '';
                const p = row.querySelector('.msg-bubble > p');
                contextMsgText = p ? p.textContent : '';
                contextMsgImg = row.querySelector('.msg-bubble img');
            } else {
                contextMsgId = null;
                contextMsgText = '';
                contextMsgSender = '';
                contextMsgImg = null;
            }

            // Удалять можно только "свои" сообщения в ЛС (упрощённо: всегда показываем для своих)
            const deleteBtn = document.getElementById('ctxDelete');
            const div = document.getElementById('ctxDeleteDivider');
            if (deleteBtn) deleteBtn.style.display = 'none';
            if (div) div.style.display = 'none';
            const savePhotoBtn = document.getElementById('ctxSavePhoto');
            if (savePhotoBtn) savePhotoBtn.style.display = contextMsgImg ? 'flex' : 'none';

            e.preventDefault();
            contextMenu.style.display = 'block';

            let x = e.clientX;
            let y = e.clientY;

            const menuW = 200;
            const menuH = 160;

            if (x + menuW > window.innerWidth) x = window.innerWidth - menuW - 8;
            if (y + menuH > window.innerHeight) y = window.innerHeight - menuH - 8;
            if (x < 4) x = 4;
            if (y < 4) y = 4;

            contextMenu.style.left = `${x}px`;
            contextMenu.style.top = `${y}px`;
        });

        // Действия контекстного меню
        function handleMenuAction(action) {
            const menu = document.getElementById('customContextMenu');
            if (menu) menu.style.display = 'none';
            if (!contextMsgId) return;

            if (action === 'copy') {
                if (contextMsgText) {
                    navigator.clipboard.writeText(contextMsgText).then(() => {
                        showGlobalToast('Скопировано', 'Текст сообщения в буфере обмена', null);
                    }).catch(() => {});
                }
            } else if (action === 'save') {
                // Сохранить в избранное
                fetch('/api/favorites/save', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: contextMsgText })
                }).then(r => r.json()).then(d => {
                    if (d.success) showGlobalToast('Сохранено', 'Добавлено в Избранное', null);
                }).catch(() => {});
            } else if (action === 'reply') {
                // Ответить — вставить цитату в поле ввода
                const input = document.getElementById('messageInput');
                if (input && contextMsgText) {
                    const quote = '> ' + contextMsgText.split('\n').join('\n> ') + '\n';
                    input.value = quote + input.value;
                    input.focus();
                }
            } else if (action === 'forward') {
                // Переслать — отправить выбранному получателю
                if (!contextMsgText) return;
                const target = prompt('Кому переслать? Введите никнейм получателя:', '');
                if (!target || !target.trim()) return;
                if (target.trim() === myInfo.username) { showGlobalToast('Ошибка', 'Нельзя переслать самому себе', null); return; }
                const targetName = target.trim();
                socket.emit('private_message', { to: targetName, message: contextMsgText });
                showGlobalToast('Переслано', 'Сообщение отправлено: ' + targetName, '/home/chat/' + encodeURIComponent(targetName));
            } else if (action === 'pin') {
                // Закрепить/открепить сообщение в текущем ЛС-чате
                if (!currentChatPartner || currentChatPartner === '__favorites__' || currentChatPartner === '__hyperauth__' || currentGroupId) {
                    showGlobalToast('Закрепление', 'Доступно только в личных чатах', null);
                    return;
                }
                const msgIdNum = parseInt(contextMsgId, 10);
                if (isNaN(msgIdNum)) return;
                const isCurrentlyPinned = document.getElementById('pinnedBar') && document.getElementById('pinnedBar').dataset.pinnedMsgId === contextMsgId;
                if (isCurrentlyPinned) {
                    // Открепить
                    fetch('/api/pinned/remove', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ to: currentChatPartner })
                    }).then(r => r.json()).then(d => {
                        if (d.success) { const bar = document.getElementById('pinnedBar'); if (bar) bar.remove(); showGlobalToast('Откреплено', '', null); }
                    }).catch(() => {});
                } else {
                    // Закрепить
                    fetch('/api/pinned/set', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ to: currentChatPartner, messageId: msgIdNum, message: contextMsgText })
                    }).then(r => r.json()).then(d => {
                        if (d.success) {
                            showPinnedBar(contextMsgText, contextMsgId);
                            showGlobalToast('Закреплено', '', null);
                        }
                    }).catch(() => {});
                }
            } else if (action === 'delete') {
                if (!confirm('Удалить сообщение?')) return;
                // Серверное удаление: только свои ЛС-сообщения; собеседник получит msg_deleted
                const msgIdNum = parseInt(contextMsgId, 10);
                if (!String(contextMsgId).startsWith('local_') && !isNaN(msgIdNum)) {
                    if (socket) socket.emit('msg_delete', { id: msgIdNum, to: currentChatPartner });
                } else {
                    // Локальное сообщение — просто убираем с экрана
                    const row = document.getElementById('msgrow_' + contextMsgId);
                    if (row) row.remove();
                }
            } else if (action === 'savePhoto') {
                downloadMessagePhoto();
            } else if (action === 'select') {
                enterSelectMode(contextMsgId);
            }
        }

        // Плашка закреплённого сообщения над списком сообщений
        function showPinnedBar(text, msgId) {
            const existing = document.getElementById('pinnedBar');
            if (existing) existing.remove();
            const bar = document.createElement('div');
            bar.id = 'pinnedBar';
            bar.dataset.pinnedMsgId = String(msgId);
            bar.style.cssText = 'display:flex; align-items:center; gap:10px; padding:8px 16px; background:var(--bg-surface); border-bottom:1px solid var(--border); font-size:13px; color:var(--text-secondary); cursor:pointer; flex-shrink:0;';
            bar.innerHTML = `
                <span style="display:inline-flex; color:var(--accent);"><svg class="ico ico-pin" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 0 1-1 2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2 1 1 0 0 0 1 1Z"/></svg></span>
                <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"><strong style="color:var(--text-primary);">Закреплено:</strong> ${escapeHtml(text)}</span>
                <span onclick="event.stopPropagation(); unpinFromBar()" style="color:var(--text-muted); cursor:pointer; font-size:18px; line-height:1;">×</span>`;
            bar.onclick = () => {
                const row = document.getElementById('msgrow_' + msgId);
                if (row) { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); row.style.outline = '2px solid var(--accent)'; setTimeout(() => row.style.outline = '', 1500); }
            };
            const container = document.getElementById('messagesContainer');
            container.parentNode.insertBefore(bar, container);
        }

        async function unpinFromBar() {
            if (!currentChatPartner) return;
            try {
                await fetch('/api/pinned/remove', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ to: currentChatPartner })
                });
                const bar = document.getElementById('pinnedBar');
                if (bar) bar.remove();
            } catch (e) {}
        }

        // Загрузить закреплённое при открытии чата
        async function loadPinnedForChat() {
            if (!currentChatPartner || currentChatPartner === '__favorites__' || currentChatPartner === '__hyperauth__') return;
            try {
                const res = await fetch('/api/pinned/' + encodeURIComponent(currentChatPartner));
                const data = await res.json();
                if (data.pinned) {
                    showPinnedBar(data.pinned.message, data.pinned.message_id);
                } else {
                    const bar = document.getElementById('pinnedBar');
                    if (bar) bar.remove();
                }
            } catch (e) {}
        }

        // Индикатор E2EE в шапке чата:
        // зелёный, если у МЕНЯ включён E2EE И у собеседника есть публичный ключ на сервере.
        async function updateE2eeBadge() {
            const badge = document.getElementById('e2eeBadge');
            if (!badge) return;
            // Скрываем для служебных/групповых чатов
            if (!currentChatPartner || currentChatPartner === '__favorites__' || currentChatPartner === '__hyperauth__' || (currentChatPartner || '').startsWith('__channel')) {
                badge.style.display = 'none';
                return;
            }
            const myE2ee = typeof E2EE !== 'undefined' && E2EE.isEnabled();
            if (!myE2ee) { badge.style.display = 'none'; return; }
            try {
                const res = await fetch('/api/e2ee/key/' + encodeURIComponent(currentChatPartner));
                const data = await res.json();
                if (data.publicKey) {
                    badge.style.display = 'inline-flex';
                } else {
                    badge.style.display = 'none';
                }
            } catch (e) {
                badge.style.display = 'none';
            }
        }

        function filterFriends() {
            const query = document.getElementById('userSearchInput').value.toLowerCase();
            document.querySelectorAll('#friendsConversationsList .chat-link').forEach(friend => {
                friend.style.display = friend.innerText.toLowerCase().includes(query) ? 'flex' : 'none';
            });
        }

        // Обновление бейджей непрочитанных в списке чатов
        function updateUnreadBadges() {
            if (!window._unreadCounts) return;
            document.querySelectorAll('#friendsConversationsList .chat-link').forEach(link => {
                const uname = link.getAttribute('data-username');
                if (!uname) return;
                const cnt = window._unreadCounts[uname] || 0;
                let badge = link.querySelector('.unread-badge');
                if (cnt > 0) {
                    if (!badge) {
                        badge = document.createElement('span');
                        badge.className = 'unread-badge';
                        link.insertBefore(badge, link.querySelector('span[style*="font-size:10px"]') || null);
                    }
                    badge.textContent = cnt > 99 ? '99+' : cnt;
                    badge.setAttribute('data-unread-for', uname);
                } else if (badge) {
                    badge.remove();
                }
            });
        }

        // Умная правая панель
        function updateDmInfoPanel(username) {
            document.getElementById('dmInfoPanel').style.display = 'block';
            document.getElementById('groupInfoPanel').style.display = 'none';
            const info = (partnerInfo && partnerInfo.username === username) ? partnerInfo : {};
            document.getElementById('dmPanelAvatar').innerHTML = createAvatarHtml(username, info.avatarColor || '#00c8d4', info.customAvatar || '');
            document.getElementById('dmPanelName').textContent = username;
            document.getElementById('dmPanelStatus').textContent = info.customStatusText || 'Пользователь HYPER';
            const msgs = document.querySelectorAll('#messagesContainer .msg-bubble p');
            const urlRegex = /https?:\/\/[^\s]+/g;
            const links = [];
            msgs.forEach(p => { const m = p.textContent.match(urlRegex); if (m) links.push(...m); });
            const panel = document.getElementById('sharedFilesPanel');
            if (links.length === 0) {
                panel.innerHTML = '<div style="color:var(--text-muted);font-size:12px;padding:6px 0;">Ничего не отправлено</div>';
            } else {
                panel.innerHTML = links.slice(-5).reverse().map(l => {
                    // Безопасная ссылка: только http/https
                    const safeHref = /^https?:\/\//i.test(l) ? escapeHtml(l) : '#';
                    const display = escapeHtml(l.replace(/^https?:\/\//, '').substring(0, 32));
                    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer" class="shared-file-item"><span class="icon"><svg class="ico ico-link" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></span><span class="name">${display}</span></a>`;
                }).join('');
            }
        }

        async function loadGroupInfoPanel(groupId) {
            document.getElementById('dmInfoPanel').style.display = 'none';
            document.getElementById('groupInfoPanel').style.display = 'block';
            try {
                const res = await fetch('/api/groups/info/' + groupId);
                const g = await res.json();
                if (!g.id) return;
                document.getElementById('groupPanelName').textContent = g.name;
                document.getElementById('groupPanelCount').textContent = g.members.length + ' участников';
                const list = document.getElementById('groupMembersPanelList');
                // Используем memberDetails для аватарок
                const details = {};
                (g.memberDetails || []).forEach(d => { details[d.username] = d; });
                list.innerHTML = g.members.map(m => {
                    const d = details[m] || {};
                    const safeM = escapeHtml(m);
                    const safeColor = String(d.avatarColor || '#00adb5').replace(/[^a-zA-Z0-9#,.()\s]/g, '');
                    const safeCustom = (d.customAvatar && (/^data:image\/(png|jpe?g|gif|webp);base64,/.test(d.customAvatar) || /^(?:https?:\/\/[^/]+)?\/media\/[a-z0-9]+\.(png|jpe?g|gif|webp)$/i.test(d.customAvatar))) ? d.customAvatar : '';
                    const avatarHtml = safeCustom
                        ? `<div style="width:32px;height:32px;border-radius:50%;background-image:url('${safeCustom}');background-size:cover;background-position:center;flex-shrink:0;"></div>`
                        : `<div style="width:32px;height:32px;font-size:13px;background:${safeColor};border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;flex-shrink:0;">${escapeHtml(m.charAt(0).toUpperCase())}</div>`;
                    const clickFn = m === myInfo.username ? 'openFavoritesChat()' : 'openDmFromGroup(this.dataset.username)';
                    return `
                        <div class="group-panel-member" onclick="${clickFn}" data-username="${safeM}">
                            ${avatarHtml}
                            <div>
                                <div class="name">${safeM}${m === myInfo.username ? ' (вы)' : ''}</div>
                                ${m === g.creator ? '<div class="tag">Создатель</div>' : ''}
                            </div>
                        </div>`;
                }).join('');
            } catch(e) {}
        }

        function openDmFromGroup(username) {
            if (username === myInfo.username) { openFavoritesChat(); return; }
            window.location.href = '/home/chat/' + encodeURIComponent(username);
        }

        // Избранное (сохраняется на сервере)
        async function openHyperAuthChat() {
            currentGroupId = null;
            currentChatPartner = '__hyperauth__';
            document.getElementById('activeChatZone').style.display = 'flex';
            document.getElementById('emptyChatZone').style.display = 'none';
            document.getElementById('privacyBlockedZone').style.display = 'none';
            document.getElementById('chatTitle').innerHTML = '<svg class="ico ico-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> HYPER Auth';
            document.getElementById('sidebarMembersZone').style.display = 'none';
            document.getElementById('appRoot').classList.add('chat-open');
            document.getElementById('callBtn').style.display = 'none';
            history.pushState(null, '', '/home');
            const container = document.getElementById('messagesContainer');
            container.innerHTML = '';
            try {
                const res = await fetch('/api/hyper-auth-messages');
                const data = await res.json();
                if (data.messages && data.messages.length > 0) {
                    data.messages.forEach(m => window.renderMessage('HYPER Auth', m.message, '#00c8d4', '', m.id));
                } else {
                    container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:36px;margin-bottom:12px;"><svg class="ico ico-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div><div style="font-size:15px;font-weight:700;color:var(--text-secondary);">Нет уведомлений</div><div style="font-size:13px;margin-top:6px;">HYPER Auth сообщит о новых входах в аккаунт</div></div>';
                }
            } catch(e) {}
        }

        async function openFavoritesChat() {
            currentGroupId = null;
            currentChatPartner = '__favorites__';
            document.getElementById('activeChatZone').style.display = 'flex';
            document.getElementById('emptyChatZone').style.display = 'none';
            document.getElementById('privacyBlockedZone').style.display = 'none';
            document.getElementById('chatTitle').innerHTML = '<svg class="ico ico-star" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2 15.09 8.26 22 9.27l-5 4.87L18.18 21 12 17.27 5.82 21 7 14.14 2 9.27l6.91-1.01L12 2Z"/></svg> Избранное';
            document.getElementById('sidebarMembersZone').style.display = 'none';
            document.getElementById('appRoot').classList.add('chat-open');
            document.getElementById('callBtn').style.display = 'none';
            history.pushState(null, '', '/home');
            const container = document.getElementById('messagesContainer');
            container.innerHTML = '';
            try {
                const res = await fetch('/api/favorites');
                const data = await res.json();
                if (data.messages && data.messages.length > 0) {
                    data.messages.reverse().forEach(m => renderMessage('Вы', m.message, myInfo.avatarColor, myInfo.customAvatar, m.id, false, m.timestamp));
                } else {
                    container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:40px;margin-bottom:12px;"><svg class="ico ico-star" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2 15.09 8.26 22 9.27l-5 4.87L18.18 21 12 17.27 5.82 21 7 14.14 2 9.27l6.91-1.01L12 2Z"/></svg></div><div style="font-size:15px;font-weight:700;color:var(--text-secondary);">Избранное пусто</div><div style="font-size:13px;margin-top:6px;">Сохраняйте сообщения через контекстное меню</div></div>';
                }
            } catch(e) {}
        }

        // Прикрепление файлов
        function getFileIcon(name) {
            const ext = name.split('.').pop().toLowerCase();
            const icons = { jpg:'<svg class="ico ico-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.83 0L6 21"/></svg>', jpeg:'<svg class="ico ico-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.83 0L6 21"/></svg>', png:'<svg class="ico ico-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.83 0L6 21"/></svg>', gif:'<svg class="ico ico-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.83 0L6 21"/></svg>', webp:'<svg class="ico ico-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.83 0L6 21"/></svg>', pdf:'<svg class="ico ico-file-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>', doc:'<svg class="ico ico-file-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>', docx:'<svg class="ico ico-file-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>', txt:'<svg class="ico ico-file-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>', zip:'<svg class="ico ico-archive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><line x1="10" y1="12" x2="14" y2="12"/></svg>', rar:'<svg class="ico ico-archive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><line x1="10" y1="12" x2="14" y2="12"/></svg>', mp3:'<svg class="ico ico-music" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>', mp4:'<svg class="ico ico-film" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2"/><line x1="7" y1="3" x2="7" y2="21"/><line x1="17" y1="3" x2="17" y2="21"/><line x1="2" y1="9" x2="22" y2="9"/><line x1="2" y1="15" x2="22" y2="15"/></svg>', xls:'<svg class="ico ico-chart" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/></svg>', xlsx:'<svg class="ico ico-chart" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/></svg>' };
            return icons[ext] || '<svg class="ico ico-clip" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
        }

        function handleFileAttach(input) {
            const file = input.files[0];
            if (!file) return;
            if (file.size > 8 * 1024 * 1024) { showGlobalToast('<svg class="ico ico-warn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> Ошибка', 'Файл слишком большой (макс. 8 МБ)', null, '#ff4d4d'); return; }
            const reader = new FileReader();
            reader.onload = (e) => {
                const base64 = e.target.result;
                const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
                const icon = getFileIcon(file.name);
                const size = file.size < 1024 ? file.size + ' Б' : file.size < 1048576 ? (file.size/1024).toFixed(1) + ' КБ' : (file.size/1048576).toFixed(1) + ' МБ';
                const safeName = escapeHtml(file.name);
                const safeSize = escapeHtml(size);
                let msgHtml;
                if (isImage) {
                    // Открытие в новой вкладке
                    const safeSrc = safeAvatarUrl(base64) || '#';
                    msgHtml = `<img src="${safeSrc}" style="max-width:260px;max-height:200px;border-radius:12px;display:block;margin-top:4px;cursor:pointer;" onclick="window.open(this.src, '_blank')">`;
                } else {
                    msgHtml = `<a href="${safeAvatarUrl(base64) || '#'}" download="${safeName}" class="file-msg-bubble"><span class="file-msg-icon">${icon}</span><div class="file-msg-info"><div class="file-msg-name">${safeName}</div><div class="file-msg-size">${safeSize}</div></div></a>`;
                }
                const container = document.getElementById('messagesContainer');
                container.innerHTML += `<div class="msg-row">${createAvatarHtml(myInfo.username, myInfo.avatarColor, myInfo.customAvatar)}<div class="msg-bubble"><h5>Вы</h5>${msgHtml}</div></div>`;
                container.scrollTop = container.scrollHeight;
                const payload = isImage ? `[IMG]${base64}` : `[FILE:${file.name}:${size}]${base64}`;
                if (currentGroupId) {
                    socket.emit('group_message', { groupId: currentGroupId, message: payload });
                } else if (currentChatPartner && currentChatPartner !== '__favorites__') {
                    socket.emit('private_message', { to: currentChatPartner, message: payload });
                }
            };
            reader.readAsDataURL(file);
            input.value = '';
        }

        // Drag & Drop
        const inputBar = document.getElementById('bottomInputBar');
        if (inputBar) {
            inputBar.addEventListener('dragover', (e) => { e.preventDefault(); document.getElementById('dropZoneHint').style.display = 'flex'; });
            inputBar.addEventListener('dragleave', () => { document.getElementById('dropZoneHint').style.display = 'none'; });
            inputBar.addEventListener('drop', (e) => {
                e.preventDefault();
                document.getElementById('dropZoneHint').style.display = 'none';
                const file = e.dataTransfer.files[0];
                if (file) {
                    const dt = new DataTransfer();
                    dt.items.add(file);
                    document.getElementById('fileAttachInput').files = dt.files;
                    handleFileAttach(document.getElementById('fileAttachInput'));
                }
            });
        }

        // HYPER Auth — показать красивое уведомление
        function showHyperAuthNotification(ip) {
            const existing = document.getElementById('hyperAuthModal');
            if (existing) existing.remove();
            const modal = document.createElement('div');
            modal.id = 'hyperAuthModal';
            modal.style.cssText = `
                position:fixed; top:50%; left:50%; transform:translate(-50%,-50%);
                z-index:99999; background:#0d1018;
                border:1.5px solid rgba(0,200,212,0.35); border-radius:18px;
                padding:28px 28px 22px; width:340px; box-shadow:0 16px 52px rgba(0,0,0,0.7);
                animation:toastIn 0.25s ease;
            `;
            modal.innerHTML = `
                <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px;">
                    <div style="width:42px;height:42px;border-radius:12px;background:rgba(0,200,212,0.15);display:flex;align-items:center;justify-content:center;flex-shrink:0;"><svg class="ico ico-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div>
                    <div>
                        <div style="font-size:15px;font-weight:700;color:#eef0f8;">HYPER Auth</div>
                        <div style="font-size:12px;color:#7d8899;">Системное уведомление</div>
                    </div>
                    <button onclick="document.getElementById('hyperAuthModal').remove()" style="margin-left:auto;background:none;border:none;color:#3e4a5a;font-size:20px;cursor:pointer;line-height:1;">×</button>
                </div>
                <div style="font-size:14px;color:#eef0f8;margin-bottom:8px;font-weight:600;">Новый вход в аккаунт</div>
                <div style="font-size:13px;color:#7d8899;margin-bottom:6px;">IP-адрес: <span style="color:#00c8d4;font-weight:600;">${ip || 'неизвестен'}</span></div>
                <div style="font-size:13px;color:#7d8899;margin-bottom:20px;line-height:1.5;">Если это были не вы — срочно закройте сессию!</div>
                <div style="display:flex;gap:10px;">
                    <button onclick="window.location.href='/settings'" style="flex:1;padding:11px;border-radius:10px;background:#00c8d4;border:none;color:#000;font-size:13px;font-weight:700;cursor:pointer;">Перейти в настройки</button>
                    <button onclick="document.getElementById('hyperAuthModal').remove()" style="padding:11px 16px;border-radius:10px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.1);color:#7d8899;font-size:13px;cursor:pointer;">Закрыть</button>
                </div>
            `;
            const overlay = document.createElement('div');
            overlay.id = 'hyperAuthOverlay';
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:99998;';
            overlay.onclick = () => { modal.remove(); overlay.remove(); };
            document.body.appendChild(overlay);
            document.body.appendChild(modal);
        }

        // Экранирование HTML — защита от XSS
        function escapeHtml(str) {
            return String(str == null ? '' : str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        }
        // Аватарка: только data:image/* — никогда не исполняемый javascript:
        function safeAvatarUrl(url) {
            if (!url) return '';
            if (/^data:image\/(png|jpe?g|gif|webp);base64,/.test(url)) return url;
            if (/^(?:https?:\/\/[^/]+)?\/media\/[a-z0-9]+\.(png|jpe?g|gif|webp)$/i.test(url)) return url;
            return '';
        }

        // Патч renderMessage для файлов/картинок/HYPER Auth
        const _origRenderMessage = renderMessage;
        window.renderMessage = function(sender, text, color, avatarUrl, msgId, isNew) {
            const container = document.getElementById('messagesContainer');
            const newCls = isNew ? 'msg-row msg-new-in' : 'msg-row';
            const safeSender = escapeHtml(sender);
            const safeColor = escapeHtml(color);
            const safeCustom = safeAvatarUrl(avatarUrl);

            // HYPER Auth — особый рендеринг JSON-уведомлений (текст из БД, но экранируем)
            if (sender === 'HYPER Auth') {
                let ip = '—', time = '', parsed = false;
                try {
                    const d = JSON.parse(text);
                    if (d && d.type === 'auth_notification') {
                        ip = d.ip || '—';
                        time = d.timestamp ? new Date(d.timestamp).toLocaleString('ru-RU') : '';
                        parsed = true;
                    }
                } catch(e) {}
                container.insertAdjacentHTML('beforeend', `
                    <div class="${newCls}" style="align-items:flex-start;">
                        <div style="width:36px;height:36px;border-radius:50%;background:rgba(0,200,212,0.15);display:flex;align-items:center;justify-content:center;flex-shrink:0;"><svg class="ico ico-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div>
                        <div class="msg-bubble" style="background:rgba(0,200,212,0.07);border:1px solid rgba(0,200,212,0.2);max-width:320px;">
                            <h5 style="color:#00c8d4;">HYPER Auth</h5>
                            <p style="font-weight:600;margin-bottom:6px;">Новый вход в аккаунт</p>
                            ${parsed ? `<p style="color:#7d8899;font-size:12px;margin-bottom:4px;">IP: <span style="color:#eef0f8;font-weight:600;">${escapeHtml(ip)}</span></p>` : `<p style="font-size:12px;color:#7d8899;margin-bottom:4px;">${escapeHtml(text)}</p>`}
                            ${time ? `<p style="color:#3e4a5a;font-size:11px;margin-bottom:10px;">${escapeHtml(time)}</p>` : ''}
                            <p style="color:#ff4757;font-size:12px;margin-bottom:10px;"><svg class="ico ico-warn" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> Если это были не вы — закройте сессию!</p>
                            <a href="/settings" style="display:inline-block;padding:8px 14px;background:#00c8d4;border-radius:8px;color:#000;font-size:12px;font-weight:700;text-decoration:none;">Перейти в настройки</a>
                        </div>
                    </div>`);
                container.scrollTop = container.scrollHeight;
                return;
            }
            if (text && text.startsWith('[IMG]')) {
                const base64 = text.slice(5);
                const safeSrc = safeAvatarUrl(base64) || '#';
                container.insertAdjacentHTML('beforeend', `<div class="${newCls}">${createAvatarHtml(safeSender, safeColor, safeCustom)}<div class="msg-bubble"><h5>${safeSender}</h5><img src="${safeSrc}" style="max-width:260px;max-height:200px;border-radius:12px;display:block;margin-top:4px;cursor:pointer;" onclick="window.open(this.src, '_blank')"></div></div>`);
                container.scrollTop = container.scrollHeight;
            } else if (text && text.startsWith('[FILE:')) {
                const parts = text.match(/^\[FILE:([^:]+):([^\]]+)\](.+)$/s);
                if (parts) {
                    const [,name,size,base64] = parts;
                    const isImgExt = /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name);
                    const imgSrc = isImgExt ? (safeAvatarUrl(base64) || (/^data:image\//i.test(base64) ? base64 : '')) : '';
                    if (imgSrc) {
                        container.insertAdjacentHTML('beforeend', `<div class="${newCls}">${createAvatarHtml(safeSender, safeColor, safeCustom)}<div class="msg-bubble"><h5>${safeSender}</h5><img src="${imgSrc}" style="max-width:260px;max-height:200px;border-radius:12px;display:block;margin-top:4px;cursor:pointer;" onclick="window.open(this.src, '_blank')"></div></div>`);
                        container.scrollTop = container.scrollHeight;
                        return;
                    }
                    const icon = getFileIcon(name);
                    const safeName = escapeHtml(name);
                    const safeSize = escapeHtml(size);
                    // download-ссылку делаем безопасной: только data: (base64)
                    let href = base64 || '#';
                    const isData = href.startsWith('data:');
                    const isMedia = href.startsWith('/media/') || /^https?:\/\/[^/]+\/media\//.test(href);
                    if (!isData && !isMedia) href = '#';
                    container.insertAdjacentHTML('beforeend', `<div class="${newCls}">${createAvatarHtml(safeSender, safeColor, safeCustom)}<div class="msg-bubble"><h5>${safeSender}</h5><a href="${href}" download="${safeName}" class="file-msg-bubble"><span class="file-msg-icon">${icon}</span><div class="file-msg-info"><div class="file-msg-name">${safeName}</div><div class="file-msg-size">${safeSize}</div></div></a></div></div>`);
                    container.scrollTop = container.scrollHeight;
                }
            } else if (text && /^Файл:\s*/.test(text)) {
                // вложение пришло текстом (клиент без загрузки) — рисуем карточкой
                const fname = escapeHtml(text.replace(/^Файл:\s*/, '').trim());
                container.insertAdjacentHTML('beforeend', `<div class="${newCls}">${createAvatarHtml(safeSender, safeColor, safeCustom)}<div class="msg-bubble"><h5>${safeSender}</h5><div class="file-msg-bubble"><span class="file-msg-icon">${getFileIcon(text)}</span><div class="file-msg-info"><div class="file-msg-name">${fname}</div><div class="file-msg-size">файл не прикреплён</div></div></div></div></div>`);
                container.scrollTop = container.scrollHeight;
            } else {
                _origRenderMessage(safeSender, text, safeColor, safeCustom, msgId, isNew);
            }
        };

        // Кнопка звонка только в обычных чатах
        document.addEventListener('DOMContentLoaded', () => {
            const callBtn = document.getElementById('callBtn');
            if (callBtn) callBtn.style.display = currentGroupId || currentChatPartner === '__favorites__' ? 'none' : '';
        });

        async function openMyProfileView() {
            document.getElementById('profileViewModal').classList.add('active');
            document.getElementById('popUsername').innerHTML = (myInfo.username || '') + verifiedBadge(myInfo.verified || '');
            document.getElementById('popEmail').textContent = myInfo.email || '';
            document.getElementById('popStatus').textContent = myInfo.customStatusText || 'Пользователь HYPER';
            // Логотип компании/описание
            const bioZone = document.getElementById('popBioZone');
            if (myInfo.account_type === 'company' && myInfo.org_logo) {
                bioZone.innerHTML = `<div style="display:flex;align-items:center;gap:12px;">
                    <img src="${myInfo.org_logo}" style="width:52px;height:52px;border-radius:12px;object-fit:cover;flex-shrink:0;">
                    <div style="flex:1;">${escapeHtml(myInfo.bio || '')}</div>
                </div>`;
                bioZone.style.display = 'block';
            } else if (myInfo.bio) {
                bioZone.textContent = myInfo.bio;
                bioZone.style.display = 'block';
            } else {
                bioZone.style.display = 'none';
            }
            // Кнопка заявки на верификацию — только у себя и если не верифицирован
            const notVerified = !myInfo.verified || myInfo.verified === 'pending' || myInfo.verified === 'blue_pending' || myInfo.verified === 'grey_pending' || myInfo.verified === 'black_pending';
            document.getElementById('verifyCtaZone').style.display = notVerified ? 'block' : 'none';
            document.getElementById('popAvatar').innerHTML = createAvatarHtml(myInfo.username, myInfo.avatarColor, myInfo.customAvatar);
            document.getElementById('changeAvatarBtn').style.display = 'inline-block';
        }

        async function openPartnerProfileView() {
            if (!currentChatPartner || currentChatPartner === '__favorites__' || currentChatPartner === '__hyperauth__') return;
            document.getElementById('profileViewModal').classList.add('active');
            document.getElementById('popUsername').innerHTML = escapeHtml(currentChatPartner) + verifiedBadge((partnerInfo && partnerInfo.verified) || '');
            const info = (partnerInfo && partnerInfo.username === currentChatPartner) ? partnerInfo : {};
            document.getElementById('popEmail').textContent = '';
            document.getElementById('popStatus').textContent = info.customStatusText || 'Пользователь HYPER';
            // Описание/логотип собеседника
            const bioZone = document.getElementById('popBioZone');
            if (info.account_type === 'company' && info.org_logo) {
                bioZone.innerHTML = `<div style="display:flex;align-items:center;gap:12px;">
                    <img src="${info.org_logo}" style="width:52px;height:52px;border-radius:12px;object-fit:cover;flex-shrink:0;">
                    <div style="flex:1;">${escapeHtml(info.bio || '')}</div>
                </div>`;
                bioZone.style.display = 'block';
            } else if (info.bio) {
                bioZone.textContent = info.bio;
                bioZone.style.display = 'block';
            } else {
                bioZone.style.display = 'none';
            }
            document.getElementById('verifyCtaZone').style.display = 'none';
            document.getElementById('popAvatar').innerHTML = createAvatarHtml(currentChatPartner, info.avatarColor || '#00adb5', info.customAvatar || '');
            document.getElementById('changeAvatarBtn').style.display = 'none';
        }

        function closeProfileModal() {
            document.getElementById('profileViewModal').classList.remove('active');
        }

        // ---- Верификация: заявка и админка ----
        let verifyType = 'person';
        function selectVerifyType(t) {
            verifyType = t;
            document.getElementById('vtPerson').style.borderColor = t === 'person' ? 'var(--accent)' : 'var(--border)';
            document.getElementById('vtCompany').style.borderColor = t === 'company' ? 'var(--accent)' : 'var(--border)';
        }
        function openVerifyRequestModal() {
            verifyType = 'person';
            document.getElementById('vtPerson').style.borderColor = 'var(--accent)';
            document.getElementById('vtCompany').style.borderColor = 'var(--border)';
            document.getElementById('verifyReason').value = '';
            document.getElementById('verifyRequestModal').classList.add('active');
        }
        function closeVerifyRequestModal() {
            document.getElementById('verifyRequestModal').classList.remove('active');
        }
        async function submitVerifyRequest() {
            const reason = document.getElementById('verifyReason').value.trim();
            if (reason.length < 10) return alert('Опишите подробнее (минимум 10 символов)');
            try {
                const res = await fetch('/api/verify/request', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ targetType: verifyType, reason })
                });
                const data = await res.json();
                if (data.success) {
                    alert('Заявка отправлена на модерацию!');
                    closeVerifyRequestModal();
                    myInfo.verified = verifyType === 'person' ? 'blue_pending' : 'black_pending';
                } else {
                    alert(data.error || 'Ошибка');
                }
            } catch (e) { alert('Ошибка сети'); }
        }

        // Админ: список заявок
        async function openAdminVerifyModal() {
            document.getElementById('adminVerifyModal').classList.add('active');
            await loadAdminVerifyList();
        }
        function closeAdminVerifyModal() {
            document.getElementById('adminVerifyModal').classList.remove('active');
        }
        async function loadAdminVerifyList() {
            const container = document.getElementById('adminVerifyList');
            try {
                const res = await fetch('/api/verify/requests');
                if (res.status === 403) { container.innerHTML = '<p style="color:var(--text-muted); font-size:13px;">Нет доступа</p>'; return; }
                const data = await res.json();
                const list = data.requests || [];
                if (list.length === 0) { container.innerHTML = '<p style="color:var(--text-muted); font-size:13px;">Заявок нет</p>'; return; }
                container.innerHTML = list.map(r => `
                    <div style="padding:12px; background:var(--bg-elevated); border:1.5px solid var(--border); border-radius:12px;">
                        <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px; flex-wrap:wrap;">
                            <strong style="font-size:14px;">${escapeHtml(r.username)}</strong>
                            <span style="font-size:11px; padding:2px 8px; border-radius:10px; background:${r.status === 'pending' ? 'rgba(255,165,0,0.15)' : r.status === 'approved' ? 'rgba(45,199,109,0.15)' : 'rgba(255,71,87,0.15)'}; color:${r.status === 'pending' ? '#ffa500' : r.status === 'approved' ? '#2dc76d' : '#ff4757'};">${r.status}</span>
                            <span style="font-size:11px; color:var(--text-muted);">${r.target_type === 'company' ? '🏢 Компания' : '👤 Человек'}</span>
                        </div>
                        <div style="font-size:13px; color:var(--text-secondary); margin-bottom:10px;">${escapeHtml(r.reason)}</div>
                        ${r.status === 'pending' ? `
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                            <button onclick="decideVerify(${r.id}, 'approve', 'blue')" style="padding:6px 14px; border-radius:8px; background:rgba(29,155,240,0.15); border:1.5px solid #1d9bf0; color:#1d9bf0; font-size:12px; font-weight:700; cursor:pointer;">Синяя ✓</button>
                            <button onclick="decideVerify(${r.id}, 'approve', 'black')" style="padding:6px 14px; border-radius:8px; background:rgba(43,47,54,0.2); border:1.5px solid #2b2f36; color:#eef0f8; font-size:12px; font-weight:700; cursor:pointer;">Чёрная ✓</button>
                            <button onclick="decideVerify(${r.id}, 'reject')" style="padding:6px 14px; border-radius:8px; background:rgba(255,71,87,0.1); border:1.5px solid #ff4757; color:#ff4757; font-size:12px; font-weight:700; cursor:pointer;">Отклонить</button>
                        </div>` : ''}
                    </div>
                `).join('');
            } catch (e) { container.innerHTML = '<p style="color:var(--text-muted); font-size:13px;">Ошибка</p>'; }
        }
        async function decideVerify(requestId, action, badge) {
            if (!confirm(action === 'reject' ? 'Отклонить заявку?' : 'Выдать ' + (badge === 'blue' ? 'синюю' : 'чёрную') + ' галочку?')) return;
            try {
                const res = await fetch('/api/verify/decide', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ requestId, action, badge })
                });
                const data = await res.json();
                alert(data.message || (data.error || 'Ошибка'));
                await loadAdminVerifyList();
            } catch (e) {}
        }

        function openAvatarUploadModal() {
            document.getElementById('avatarUploadModal').classList.add('active');
            closeProfileModal();
        }

        function closeAvatarUploadModal() {
            document.getElementById('avatarUploadModal').classList.remove('active');
        }

        function handleFileSelect(event) {
            const file = event.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = (e) => {
                document.getElementById('previewCropImg').src = e.target.result;
                document.getElementById('zoomRange').value = '1';
                document.getElementById('moveXRange').value = '0';
                document.getElementById('moveYRange').value = '0';
            };
            reader.readAsDataURL(file);
        }

        function applyCropTransform() {
            const zoom = document.getElementById('zoomRange').value;
            const x = document.getElementById('moveXRange').value;
            const y = document.getElementById('moveYRange').value;
            document.getElementById('previewCropImg').style.transform = `scale(${zoom}) translate(${x}px, ${y}px)`;
        }

        function saveCroppedAvatar() {
            const img = document.getElementById('previewCropImg');
            const canvas = document.createElement('canvas');
            canvas.width = 200; canvas.height = 200;
            const ctx = canvas.getContext('2d');
            const zoom = parseFloat(document.getElementById('zoomRange').value);
            const x = parseFloat(document.getElementById('moveXRange').value);
            const y = parseFloat(document.getElementById('moveYRange').value);
            ctx.beginPath(); ctx.arc(100, 100, 100, 0, Math.PI * 2); ctx.clip();
            ctx.drawImage(img, 100 + x * zoom - img.naturalWidth * zoom / 2, 100 + y * zoom - img.naturalHeight * zoom / 2, img.naturalWidth * zoom, img.naturalHeight * zoom);
            const base64 = canvas.toDataURL('image/jpeg', 0.85);
            if (socket) socket.emit('avatar_upload_stream', { base64Data: base64 });
            closeAvatarUploadModal();
        }

        // ---- Выделение сообщений и скачивание фото ----
        let selectMode = false;
        const selectedMsgs = new Map();

        function findMsgRow(id) {
            return Array.from(document.querySelectorAll('.msg-row'))
                .find(r => r.dataset && r.dataset.msgId === String(id)) || null;
        }

        function enterSelectMode(initialId) {
            selectMode = true;
            const bar = document.getElementById('multiSelectBar');
            if (bar) bar.style.display = 'flex';
            if (initialId) toggleMsgSelection(initialId);
            updateSelectBar();
        }

        function exitSelectMode() {
            selectMode = false;
            selectedMsgs.clear();
            document.querySelectorAll('.msg-row.selected').forEach(r => r.classList.remove('selected'));
            const bar = document.getElementById('multiSelectBar');
            if (bar) bar.style.display = 'none';
            updateSelectBar();
        }

        function toggleMsgSelection(id) {
            const row = findMsgRow(id);
            if (!row) return;
            const key = String(id);
            if (selectedMsgs.has(key)) {
                selectedMsgs.delete(key);
                row.classList.remove('selected');
            } else {
                const p = row.querySelector('.msg-bubble > p');
                const h5 = row.querySelector('h5');
                selectedMsgs.set(key, {
                    text: p ? p.textContent : '',
                    isMine: h5 ? h5.textContent.trim().startsWith('Вы') : false
                });
                row.classList.add('selected');
            }
            updateSelectBar();
        }

        function updateSelectBar() {
            const count = document.getElementById('multiSelectCount');
            if (count) count.textContent = selectedMsgs.size;
            const del = document.getElementById('multiSelectDelete');
            if (del) {
                const allMine = selectedMsgs.size > 0 && [...selectedMsgs.values()].every(m => m.isMine);
                del.style.display = allMine ? 'inline-block' : 'none';
            }
        }

        function copySelectedMessages() {
            const text = [...selectedMsgs.values()].map(m => m.text).filter(Boolean).join('\n');
            if (!text) { showGlobalToast('Пусто', 'В выбранных сообщениях нет текста', null); return; }
            navigator.clipboard.writeText(text).then(() => {
                showGlobalToast('Скопировано', 'Символов: ' + text.length, null);
            }).catch(() => {});
        }

        function deleteSelectedMessages() {
            if (!selectedMsgs.size) return;
            if (!confirm('Удалить выбранные сообщения (' + selectedMsgs.size + ')?')) return;
            for (const id of selectedMsgs.keys()) {
                const num = parseInt(id, 10);
                if (!id.startsWith('local_') && !isNaN(num) && socket) {
                    socket.emit('msg_delete', { id: num, to: currentChatPartner });
                }
                const row = findMsgRow(id);
                if (row) row.remove();
            }
            exitSelectMode();
        }

        function downloadMessagePhoto() {
            const row = findMsgRow(contextMsgId);
            const img = (row && row.querySelector('.msg-bubble img')) || contextMsgImg;
            if (!img || !img.src) {
                showGlobalToast('Фото', 'В этом сообщении нет изображения', null);
                return;
            }
            const m = String(img.src).match(/^data:image\/([a-zA-Z0-9.+-]+)[;,]/);
            const ext = m ? m[1].replace('jpeg', 'jpg').replace('svg+xml', 'svg') : 'png';
            const a = document.createElement('a');
            a.href = img.src;
            a.download = 'hyper-photo-' + Date.now() + '.' + ext;
            document.body.appendChild(a);
            a.click();
            a.remove();
        }

        document.getElementById('messagesContainer').addEventListener('click', (e) => {
            const row = e.target.closest ? e.target.closest('.msg-row') : null;
            if (!row || !row.dataset.msgId) return;
            if (selectMode) {
                e.preventDefault();
                e.stopPropagation();
                toggleMsgSelection(row.dataset.msgId);
            } else if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                enterSelectMode(row.dataset.msgId);
            }
        }, true);

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && selectMode) exitSelectMode();
        });

        window.onload = initApp;
