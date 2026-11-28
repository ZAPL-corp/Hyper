// Поддержка сохраненной темы
        if (localStorage.getItem('hyper_theme') === 'light') {
            document.body.classList.add('light-theme');
        }

        async function activateGiftCode() {
            const input = document.getElementById('giftCodeInput');
            const result = document.getElementById('giftCodeResult');
            const code = input.value.trim();
            if (!code) { result.innerHTML = '<span style="color:#ff4d4d;">Введите код</span>'; return; }
            result.innerHTML = '<span style="color:#8a90a0;">Активируем…</span>';
            try {
                const res = await fetch('/api/premium/activate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code })
                });
                const data = await res.json();
                if (res.ok && data.success) {
                    result.innerHTML = '<span style="color:#4caf50;font-weight:700;">' + (data.message || 'HYPER+ активирован!') + '</span>';
                    input.value = '';
                    setTimeout(() => window.location.href = '/settings', 1800);
                } else {
                    result.innerHTML = '<span style="color:#ff4d4d;">' + (data.message || 'Ошибка активации') + '</span>';
                }
            } catch (e) {
                result.innerHTML = '<span style="color:#ff4d4d;">Ошибка сети</span>';
            }
        }

        document.getElementById('giftCodeInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') activateGiftCode();
        });
