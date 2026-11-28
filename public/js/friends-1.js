function applyPreferences() {
            document.body.classList.toggle('light-theme', localStorage.getItem('hyper_theme') === 'light');
            const savedScale = localStorage.getItem('hyper_scale') || '16px';
            document.documentElement.style.fontSize = savedScale;
        }

        function createAvatarHtml(username, color, customUrl) {
            const safeColor = String(color||'#00c8d4').replace(/[^a-zA-Z0-9#,.()\s]/g, '');
            const safeCustom = (customUrl && /^data:image\/(png|jpe?g|gif|webp);base64,/.test(customUrl)) ? customUrl : '';
            const safeName = String(username||'?').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
            if (safeCustom) return `<div class="avatar-circle" style="background-image:url('${safeCustom}');width:38px;height:38px;border-radius:50%;background-size:cover;background-position:center;flex-shrink:0;"></div>`;
            return `<div class="avatar-letter" style="background-color:${safeColor};width:38px;height:38px;font-size:15px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;flex-shrink:0;">${safeName.charAt(0).toUpperCase()}</div>`;
        }
        function escapeHtml(str) {
            return String(str == null ? '' : str)
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        }

        async function loadFriendsTab(type) {
            applyPreferences();
            document.querySelectorAll('.friends-tab').forEach(t => t.classList.remove('active'));
            document.getElementById(type === 'all' ? 'tab-all' : 'tab-requests').classList.add('active');

            const res = await fetch('/api/friends/list');
            const data = await res.json();
            const container = document.getElementById('friendsContentList');
            container.innerHTML = '';

            const incoming = data.incoming || [];
            const badge = document.getElementById('incomingBadge');
            if (incoming.length > 0) {
                badge.textContent = incoming.length;
                badge.style.display = 'flex';
            } else {
                badge.style.display = 'none';
            }

            if (type === 'all') {
                const friends = data.friends || [];
                if (friends.length === 0) {
                    container.innerHTML = `<div class="friends-empty"><div class="empty-icon"><svg class="ico ico-users" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></div><h3>Список друзей пуст</h3><p>Добавьте друзей, чтобы начать общение</p></div>`;
                    return;
                }
                friends.forEach((f, i) => {
                    const el = document.createElement('div');
                    el.className = 'friend-row';
                    el.style.animationDelay = (i * 0.04) + 's';
                    const safeName = escapeHtml(f.username);
                    const chatUrl = '/home/chat/' + encodeURIComponent(f.username);
                    el.innerHTML = `
                        <div class="friend-info">
                            ${createAvatarHtml(f.username, f.avatarColor, f.customAvatar)}
                            <span>${safeName}</span>
                        </div>
                        <div class="action-buttons">
                            <button class="action-btn chat-btn" onclick="location.href='${chatUrl}'"><svg class="ico ico-chat" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg> Чат</button>
                            <button class="action-btn decline" onclick="deleteFriend(this.dataset.username, this)" data-username="${safeName}">Удалить</button>
                        </div>`;
                    container.appendChild(el);
                });
            } else {
                if (incoming.length === 0) {
                    container.innerHTML = `<div class="friends-empty"><div class="empty-icon"><svg class="ico ico-inbox" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/></svg></div><h3>Заявок пока нет</h3><p>Здесь появятся входящие заявки от других пользователей</p></div>`;
                    return;
                }
                incoming.forEach((f, i) => {
                    const el = document.createElement('div');
                    el.className = 'friend-row incoming-req';
                    el.id = 'req_' + f.username;
                    el.style.animationDelay = (i * 0.04) + 's';
                    const safeName = escapeHtml(f.username);
                    el.innerHTML = `
                        <div class="friend-info">
                            ${createAvatarHtml(f.username, f.avatarColor, f.customAvatar)}
                            <div>
                                <div style="font-size:14px;font-weight:700;color:var(--text-primary);">${safeName}</div>
                                <div style="font-size:12px;color:var(--text-muted);">Хочет добавить вас в друзья</div>
                            </div>
                        </div>
                        <div class="action-buttons">
                            <button class="action-btn accept" onclick="acceptFriend(this.dataset.username, this)" data-username="${safeName}"><svg class="ico ico-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Принять</button>
                            <button class="action-btn decline" onclick="rejectFriend(this.dataset.username, this)" data-username="${safeName}"><svg class="ico ico-x" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Отклонить</button>
                        </div>`;
                    container.appendChild(el);
                });
            }
        }

        async function acceptFriend(username, btn) {
            btn.disabled = true; btn.textContent = '...';
            try {
                const res = await fetch('/api/friends/accept', {
                    method: 'POST', headers: {'Content-Type':'application/json'},
                    body: JSON.stringify({ targetUsername: username })
                });
                const data = await res.json();
                if (data.success) {
                    const row = document.getElementById('req_' + username);
                    if (row) { row.style.opacity = '0'; row.style.transform = 'translateX(-20px)'; row.style.transition = 'all 0.3s'; setTimeout(() => row.remove(), 300); }
                    loadFriendsTab('requests');
                } else {
                    alert(data.message || 'Ошибка при принятии заявки');
                    btn.disabled = false; btn.innerHTML = '<svg class="ico ico-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Принять';
                }
            } catch (e) { alert('Ошибка сети'); btn.disabled = false; btn.innerHTML = '<svg class="ico ico-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Принять'; }
        }

        async function rejectFriend(username, btn) {
            btn.disabled = true;
            try {
                const res = await fetch('/api/friends/reject', {
                    method: 'POST', headers: {'Content-Type':'application/json'},
                    body: JSON.stringify({ targetUsername: username })
                });
                const data = await res.json();
                if (data.success) {
                    const row = document.getElementById('req_' + username);
                    if (row) { row.style.opacity = '0'; row.style.transform = 'translateX(-20px)'; row.style.transition = 'all 0.3s'; setTimeout(() => row.remove(), 300); }
                    loadFriendsTab('requests');
                }
            } catch (e) { btn.disabled = false; }
        }

        async function deleteFriend(username, btn) {
            if (!confirm('Удалить ' + username + ' из друзей?')) return;
            btn.disabled = true;
            try {
                const res = await fetch('/api/friends/delete', {
                    method: 'POST', headers: {'Content-Type':'application/json'},
                    body: JSON.stringify({ friendUsername: username })
                });
                const data = await res.json();
                if (data.success) {
                    const row = btn.closest('.friend-row');
                    if (row) { row.style.opacity = '0'; row.style.transform = 'scale(0.95)'; row.style.transition = 'all 0.3s'; setTimeout(() => row.remove(), 300); }
                    loadFriendsTab('all');
                } else {
                    alert(data.message || 'Ошибка');
                    btn.disabled = false;
                }
            } catch (e) { btn.disabled = false; }
        }

        function openAddFriendModal() {
            document.getElementById('addFriendInput').value = '';
            document.getElementById('addFriendResult').innerHTML = '';
            document.getElementById('addFriendModal').classList.add('active');
            setTimeout(() => document.getElementById('addFriendInput').focus(), 100);
        }
        function closeAddFriendModal() {
            document.getElementById('addFriendModal').classList.remove('active');
        }
        document.getElementById('addFriendModal').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) closeAddFriendModal();
        });

        async function submitAddFriend() {
            const name = document.getElementById('addFriendInput').value.trim();
            const resultEl = document.getElementById('addFriendResult');
            if (!name) { resultEl.innerHTML = '<span style="color:#ff4d4d;">Введите никнейм</span>'; return; }
            resultEl.innerHTML = '<span style="color:var(--text-muted);">Отправляем заявку...</span>';
            try {
                const res = await fetch('/api/friends/request', {
                    method: 'POST', headers: {'Content-Type':'application/json'},
                    body: JSON.stringify({ targetUsername: name })
                });
                const data = await res.json();
                if (data.success) {
                    resultEl.innerHTML = '<span style="color:#23a55a;display:inline-flex;align-items:center;gap:4px;"><svg class="ico ico-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> ' + (data.message || 'Заявка отправлена!') + '</span>';
                    setTimeout(() => closeAddFriendModal(), 1500);
                } else {
                    resultEl.innerHTML = '<span style="color:#ff4d4d;">' + (data.message || 'Ошибка') + '</span>';
                }
            } catch (e) { resultEl.innerHTML = '<span style="color:#ff4d4d;">Ошибка сети</span>'; }
        }

        window.onload = () => loadFriendsTab('all');
