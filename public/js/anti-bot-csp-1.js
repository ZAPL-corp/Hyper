let siteKey = null;

        // Получаем публичную конфигурацию (site key recaptcha)
        async function loadConfig() {
            try {
                const res = await fetch('/api/public-config');
                const data = await res.json();
                siteKey = data.turnstileSiteKey || data.recaptchaSiteKey || null;
                if (siteKey) {
                    document.getElementById('captchaWrap').classList.add('visible');
                    renderRecaptcha();
                }
            } catch (e) { /* если нет — просто простая проверка */ }
        }

        function renderRecaptcha() {
            if (typeof turnstile === 'undefined' || document.getElementById('recaptchaWidget')) return;
            const el = document.createElement('div');
            el.id = 'recaptchaWidget';
            document.getElementById('recaptchaContainer').appendChild(el);
            try {
                turnstile.render(el, {
                    sitekey: siteKey,
                    theme: 'dark',
                    callback: () => doVerify()
                });
            } catch (e) {}
        }

        async function doVerify() {
            const spinner = document.getElementById('spinner');
            const errBox = document.getElementById('botError');
            spinner.style.display = 'block';

            let payload = {};
            if (siteKey && typeof turnstile !== 'undefined') {
                const input = document.querySelector('[name="cf-turnstile-response"]');
                const token = input ? input.value : '';
                if (!token) {
                    spinner.style.display = 'none';
                    errBox.style.display = 'block';
                    return;
                }
                payload['cf-turnstile-response'] = token;
            }

            try {
                const res = await fetch('/api/anti-bot/verify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if (data.success) {
                    window.location.replace('/');
                } else {
                    throw new Error(data.message || 'verify failed');
                }
            } catch (e) {
                spinner.style.display = 'none';
                errBox.style.display = 'block';
            }
        }

        function startVerification() {
            document.getElementById('botError').style.display = 'none';
            // Без капчи — сразу идём; с капчей — ждём пользователя
            if (!siteKey) {
                doVerify();
            } else {
                document.getElementById('spinner').style.display = 'none';
                document.getElementById('captchaWrap').classList.add('visible');
            }
        }

        // Старт: если капча есть — показываем её, иначе автоматически проверяем через паузу
        loadConfig().then(() => {
            if (siteKey) {
                document.getElementById('spinner').style.display = 'none';
                document.getElementById('captchaWrap').classList.add('visible');
            } else {
                setTimeout(() => doVerify(), 1200);
            }
        });

        // Если скрипт Turnstile загрузился позже конфига — дорисовываем виджет
        window.addEventListener('load', () => {
            if (siteKey) renderRecaptcha();
        });
