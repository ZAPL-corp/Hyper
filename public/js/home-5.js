// === Единый список чатов + статус «в сети» (без перерисовки, если ничего не изменилось) ===
window._onlineNow = [];
window._chatsSig = '';

async function fetchOnline() {
    try {
        const r = await fetch('/api/status');
        const d = await r.json();
        window._onlineNow = d.online || [];
    } catch (e) { window._onlineNow = []; }
    return window._onlineNow;
}

function updateHeaderStatus() {
    const title = document.getElementById('chatTitle');
    if (!title) return;
    let box = document.getElementById('chatStatusBox');
    if (!box) {
        box = document.createElement('span');
        box.id = 'chatStatusBox';
        box.style.cssText = 'font-size:12px;margin-left:8px;font-weight:600;white-space:nowrap;';
        title.parentNode.insertBefore(box, title.nextSibling);
    }
    const partner = (typeof currentChatPartner !== 'undefined' && currentChatPartner) ? currentChatPartner : '';
    if (!partner || partner === '__favorites__') { box.textContent = ''; return; }
    const on = (window._onlineNow || []).includes(partner);
    const text = on ? 'в сети' : 'не в сети';
    if (box.textContent !== text) box.textContent = text;
    box.style.color = on ? '#22c55e' : '#7d8899';
}

// обновляем только точки и подписи статуса, не трогая DOM списка
function refreshOnlineMarks() {
    const list = document.getElementById('friendsConversationsList');
    if (!list) return;
    const online = window._onlineNow || [];
    list.querySelectorAll('.chat-link[data-key^="u:"]').forEach(el => {
        const name = (el.dataset.key || '').slice(2);
        const on = online.includes(name);
        const dot = el.querySelector('span[data-dot]');
        if (dot) dot.style.background = on ? '#22c55e' : '#3e4a5a';
        const label = el.querySelector('span[data-status]');
        if (label) {
            label.textContent = on ? 'в сети' : 'не в сети';
            label.style.color = on ? '#22c55e' : 'var(--text-muted)';
        }
    });
}

async function renderUnifiedChats(force) {
    const zone = document.getElementById('friendsConversationsList');
    if (!zone) return;
    try {
        const [fr, gr, ch] = await Promise.all([
            fetch('/api/friends/list').then(r => r.json()).catch(() => ({})),
            fetch('/api/groups/list').then(r => r.json()).catch(() => ({})),
            fetch('/api/channels/list').then(r => r.json()).catch(() => ({}))
        ]);
        const online = await fetchOnline();

        const items = [];
        (fr.friends || []).forEach(f => items.push({
            kind: 'dm', key: 'u:' + f.username, name: f.username,
            ts: f.last_message_at || null,
            avatar: (typeof createAvatarHtml === 'function')
                ? createAvatarHtml(f.username, f.avatarColor, f.customAvatar)
                : '<div class="avatar">' + (f.username || '?')[0] + '</div>',
            unread: (window._unreadCounts && window._unreadCounts[f.username]) || 0
        }));
        (gr.groups || []).forEach(g => items.push({
            kind: 'group', key: 'g:' + g.id, id: g.id, name: g.name,
            sub: 'Группа · ' + (g.member_count || 0), ts: g.last_message_at || null, unread: 0
        }));
        (ch.channels || []).forEach(c => items.push({
            kind: 'channel', key: 'c:' + c.id, id: c.id, name: c.name,
            sub: 'Канал' + (c.subscribers ? ' · ' + c.subscribers : ''), ts: c.last_message_at || null, unread: 0
        }));

        items.sort((a, b) => {
            const at = a.ts ? new Date(a.ts).getTime() : 0;
            const bt = b.ts ? new Date(b.ts).getTime() : 0;
            return bt - at;
        });

        // если состав и порядок не изменились — не перерисовываем
        const sig = items.map(i => i.key + '|' + (i.ts || '') + '|' + i.unread + '|' + (i.sub || '') + '|' + (i.name || '')).join('~');
        if (!force && sig === window._chatsSig && zone.dataset.rendered === '1') {
            refreshOnlineMarks();
            updateHeaderStatus();
            return;
        }
        window._chatsSig = sig;

        if (!items.length) {
            zone.innerHTML = '<p style="color:#525866;padding:10px;font-size:13px;">Чатов пока нет.</p>';
            zone.dataset.rendered = '1';
            return;
        }

        const scroller = document.querySelector('.sidebar-chats > .chats-scroll');
        const keepScroll = scroller ? scroller.scrollTop : 0;

        zone.innerHTML = items.map(it => {
            const badge = it.unread > 0
                ? '<span class="unread-badge">' + (it.unread > 99 ? '99+' : it.unread) + '</span>' : '';
            let av, status = '';
            if (it.kind === 'dm') {
                const on = online.includes(it.name);
                av = '<div style="position:relative;flex-shrink:0;">' + it.avatar +
                     '<span data-dot style="position:absolute;bottom:0;right:0;width:9px;height:9px;border-radius:50%;background:' +
                     (on ? '#22c55e' : '#3e4a5a') + ';border:2px solid var(--bg-surface);"></span></div>';
                status = '<span data-status style="font-size:10px;color:' + (on ? '#22c55e' : 'var(--text-muted)') +
                         ';flex-shrink:0;">' + (on ? 'в сети' : 'не в сети') + '</span>';
            } else {
                av = '<div class="icon-box" style="background:linear-gradient(135deg,' +
                     (it.kind === 'group' ? 'var(--accent),#8b5cf6' : '#8b5cf6,#d946ef') +
                     ');color:#fff;border-radius:50%;">' + (it.kind === 'group' ? '◆' : '≋') + '</div>';
            }
            const sub = it.sub ? '<div style="font-size:11px;color:var(--text-muted);">' + it.sub + '</div>' : '';
            return '<div class="chat-link" data-key="' + it.key + '">' + av +
                   '<div style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
                   '<div style="font-weight:700;color:var(--text-primary);">' + (it.name || '') + '</div>' + sub + '</div>' +
                   badge + status + '</div>';
        }).join('');
        zone.dataset.rendered = '1';

        zone.querySelectorAll('.chat-link').forEach(el => {
            el.addEventListener('click', () => {
                const key = el.dataset.key || '';
                if (key.startsWith('u:')) {
                    location.href = '/home/chat/' + encodeURIComponent(key.slice(2));
                } else if (key.startsWith('g:')) {
                    const id = parseInt(key.slice(2));
                    const nm = el.querySelector('div[style*="font-weight:700"]');
                    if (typeof openGroupChat === 'function') openGroupChat(id, nm ? nm.textContent : '');
                } else if (key.startsWith('c:')) {
                    const id = parseInt(key.slice(2));
                    if (typeof openChannelChat === 'function') openChannelChat(id);
                }
            });
        });

        if (scroller) scroller.scrollTop = keepScroll;
        updateHeaderStatus();
    } catch (e) {
        console.error('renderUnifiedChats:', e);
    }
}

window.addEventListener('load', () => {
    renderUnifiedChats(true);
    setInterval(() => { refreshOnlineMarks(); }, 10000);
    setInterval(() => { renderUnifiedChats(false); }, 45000);
    setInterval(async () => { await fetchOnline(); refreshOnlineMarks(); updateHeaderStatus(); }, 15000);
});
