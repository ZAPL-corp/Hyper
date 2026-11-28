let selectedGroupMembers = new Set();

        function openCreateGroupModal() {
            selectedGroupMembers.clear();
            document.getElementById('groupNameInput').value = '';
            const list = document.getElementById('groupMembersList');
            const friends = myInfo.friendsList || [];
            if (friends.length === 0) {
                list.innerHTML = '<p style="color:var(--text-muted); font-size:13px; padding:10px 0;">Сначала добавьте друзей</p>';
            } else {
                list.innerHTML = friends.map(name => `
                    <div class="group-member-row" id="gmr_${name}" onclick="toggleGroupMember(this.dataset.name, this)" data-name="${escapeHtml(name)}">
                        <span class="group-member-name">
                            <div class="avatar-letter" style="width:32px;height:32px;font-size:13px;background:var(--accent);border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;">${escapeHtml(name.charAt(0).toUpperCase())}</div>
                            ${escapeHtml(name)}
                        </span>
                        <div class="group-member-check" id="gmc_${name}"><svg class="ico ico-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>
                    </div>
                `).join('');
            }
            document.getElementById('createGroupModal').classList.add('active');
        }

        function closeCreateGroupModal() { document.getElementById('createGroupModal').classList.remove('active'); }

        function toggleGroupMember(name, el) {
            const row = el ? el.closest('.group-member-row') : document.getElementById('gmr_' + name);
            if (selectedGroupMembers.has(name)) {
                selectedGroupMembers.delete(name); row.classList.remove('selected');
            } else {
                selectedGroupMembers.add(name); row.classList.add('selected');
            }
        }

        async function submitCreateGroup() {
            const name = document.getElementById('groupNameInput').value.trim();
            if (!name) { document.getElementById('groupNameInput').focus(); return; }
            const members = Array.from(selectedGroupMembers);
            try {
                const res = await fetch('/api/groups/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, members }) });
                const data = await res.json();
                if (data.success) { closeCreateGroupModal(); await loadGroupsList(); }
                else alert('Ошибка: ' + (data.error || 'Не удалось создать группу'));
            } catch(e) { alert('Ошибка сети при создании группы'); }
        }

        async function loadGroupsList() {
            // единый список чатов рисует renderUnifiedChats(), отдельная секция групп не нужна
            if (typeof renderUnifiedChats === 'function') renderUnifiedChats();
        }

        // currentGroupId is declared above

        function openGroupChat(groupId, groupName) {
            currentGroupId = groupId;
            currentChatPartner = '';
            document.getElementById('activeChatZone').style.display = 'flex';
            document.getElementById('emptyChatZone').style.display = 'none';
            document.getElementById('privacyBlockedZone').style.display = 'none';
            document.getElementById('chatTitle').innerHTML = '<svg class="ico ico-users" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg> ' + groupName;
            document.getElementById('messagesContainer').innerHTML = '';
            document.getElementById('typingIndicator').textContent = '';
            document.getElementById('appRoot').classList.add('chat-open');
            document.getElementById('callBtn').style.display = 'none';
            history.pushState(null, '', '/home/group/' + groupId);
            if (socket) socket.emit('get_group_history', { groupId });
            loadGroupInfoPanel(groupId);
            document.getElementById('dmInfoPanel').style.display = 'none';
            document.getElementById('groupInfoPanel').style.display = 'block';
            document.getElementById('sidebarMembersZone').style.display = 'flex';
            const bar = document.getElementById('bottomInputBar');
            if (bar) bar.style.display = '';
        }

        // Перехват отправки для групп
        const _origHandleSend = handleSend;
        window.handleSend = function() {
            if (currentGroupId) {
                const input = document.getElementById('messageInput');
                if (!input.value.trim()) return;
                socket.emit('group_message', { groupId: currentGroupId, message: input.value });
                window.renderMessage('Вы', input.value, myInfo.avatarColor, myInfo.customAvatar, null, true);
                input.value = '';
                return;
            }
            _origHandleSend();
        };

        // Групповые сокет-события
        document.addEventListener('DOMContentLoaded', () => {
            const origConnect = connectWebSockets;
            window.connectWebSockets = function(username) {
                origConnect(username);
                socket.on('group_history_response', ({ groupId, history }) => {
                    if (groupId !== currentGroupId) return;
                    const c = document.getElementById('messagesContainer');
                    c.innerHTML = '';
                    history.forEach(m => renderMessage(m.sender === username ? 'Вы' : m.sender, m.message, '', '', m.id, false, m.timestamp));
                    c.scrollTop = c.scrollHeight;
                });
                socket.on('group_msg_receive', ({ id, groupId, from, message }) => {
                    if (groupId === currentGroupId) {
                        window.renderMessage(from, message, '', '', id, true);
                    }
                    // Глобальное уведомление — обрабатывается через global_notification
                });
            };
        });

        // Загружаем группы при инициализации
        const _origInitApp = window.onload;
        window.onload = async function() {
            if (_origInitApp) await _origInitApp();
            await loadGroupsList();
        };
