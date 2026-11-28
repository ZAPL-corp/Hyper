// ==========================================
// HYPER — плашка согласия на cookie + правовые ссылки
// Показывается один раз, пока пользователь не принял решение.
// Без обязательных технических cookie мессенджер работать не может,
// поэтому отказ просто фиксируется, но не ломает вход.
// ==========================================
(function () {
    function getCookie(name) {
        const m = document.cookie.match('(^|;)\\s*' + name + '\\s*=\\s*([^;]+)');
        return m ? m.pop() : null;
    }

    function showConsentBanner() {
        if (getCookie('hyper_consent')) return; // уже решил

        const banner = document.createElement('div');
        banner.id = 'hyperConsentBanner';
        banner.style.cssText = `
            position: fixed; bottom: 18px; left: 18px; right: 18px; z-index: 99999;
            background: #0d1018; border: 1px solid rgba(0,200,212,0.25);
            border-radius: 16px; padding: 16px 18px; max-width: 680px; margin: 0 auto;
            box-shadow: 0 16px 52px rgba(0,0,0,0.7);
            display: flex; flex-wrap: wrap; align-items: center; gap: 14px;
            font-family: 'Inter', sans-serif;
        `;
        banner.innerHTML = `
            <div style="flex:1;min-width:220px;">
                <div style="font-size:14px;font-weight:800;color:#eef0f8;margin-bottom:4px;">Мы используем файлы cookie</div>
                <div style="font-size:12.5px;color:#7d8899;line-height:1.5;">
                    HYPER использует обязательные технические cookie для входа и безопасности аккаунта, а также хранит
                    настройки интерфейса в вашем браузере. Подробнее в
                    <a href="/privacy" style="color:#00c8d4;text-decoration:underline;">Политике конфиденциальности</a> и
                    <a href="/cookie-policy" style="color:#00c8d4;text-decoration:underline;">Политике cookie</a>.
                </div>
            </div>
            <div style="display:flex;gap:10px;flex-shrink:0;">
                <button id="consentReject" style="padding:10px 16px;border-radius:10px;background:transparent;border:1px solid rgba(255,255,255,0.15);color:#7d8899;font-size:13px;font-weight:600;cursor:pointer;">Отказаться</button>
                <button id="consentAccept" style="padding:10px 22px;border-radius:10px;background:#00c8d4;border:none;color:#0b0e14;font-size:13px;font-weight:800;cursor:pointer;">Принять</button>
            </div>
        `;
        document.body.appendChild(banner);

        function decide(accepted) {
            try {
                fetch('/api/cookie-consent', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ accepted })
                }).catch(() => {});
            } catch (e) {}
            if (banner.parentNode) banner.parentNode.removeChild(banner);
        }

        document.getElementById('consentAccept').addEventListener('click', () => decide(true));
        document.getElementById('consentReject').addEventListener('click', () => decide(false));
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', showConsentBanner);
    } else {
        showConsentBanner();
    }
})();