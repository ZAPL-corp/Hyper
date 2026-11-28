// Антибот-проверку выполняет сервер (редирект с /login на / без куки hyper_human).
    // Клиентская проверка убрана — она вызывала бесконечные перезагрузки страницы.

    document.getElementById('loginForm').addEventListener('submit', async (e) => {
        e.preventDefault();

        // Шаг 2: ввод кода из письма
        const emailCodeBlock = document.getElementById('emailCodeFieldBlock');
        if (emailCodeBlock && emailCodeBlock.style.display !== 'none') {
            return submitEmailCode();
        }

        if ("Notification" in window && Notification.permission === "default") {
            Notification.requestPermission();
        }

        const submitBtn = document.getElementById('submitBtn');
        const btnText = submitBtn.querySelector('.btn-text');
        const dots = submitBtn.querySelector('.dots');
        const errorToast = document.getElementById('errorToast');

        const email = document.getElementById('email').value;
        const password = document.getElementById('password').value;
        const code2fa = document.getElementById('code2fa') ? document.getElementById('code2fa').value.trim() : '';
        const twoFaVisible = document.getElementById('google2faFieldBlock')
            && document.getElementById('google2faFieldBlock').style.display !== 'none';
        const using2fa = twoFaVisible && code2fa.length > 0;

        const captchaToken = (document.querySelector('[name="cf-turnstile-response"]') || {}).value || '';
        if (!using2fa && !captchaToken) {
            alert('Пожалуйста, подтвердите, что вы не робот!');
            return;
        }

        btnText.style.display = 'none';
        dots.style.display = 'flex';
        submitBtn.disabled = true;

        try {

            const response = await fetch(using2fa ? '/api/login-2fa' : '/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(using2fa ? { email, token: code2fa } : { email, password, 'g-recaptcha-response': captchaToken })
            });
            const data = await response.json();

            setTimeout(() => {
                btnText.style.display = 'block';
                dots.style.display = 'none';
                submitBtn.disabled = false;

                if (response.ok) {
                    if (data.requireEmailCode) {
                        document.getElementById('standardAuthFields').style.display = 'none';
                        emailCodeBlock.style.display = 'block';
                        document.getElementById('loginFormHeader').innerText = 'Подтверждение входа';
                        document.getElementById('loginFormSub').innerText = 'Введите код из письма';
                        document.getElementById('emailCode').focus();
                        return;
                    }
                    if (data.require2FA || data.require2fa) {
                        document.getElementById('standardAuthFields').style.display = 'none';
                        document.getElementById('google2faFieldBlock').style.display = 'block';
                        document.getElementById('loginFormHeader').innerText = 'Защита аккаунта';
                        document.getElementById('loginFormSub').innerText = 'Двухфакторная проверка подлинности';
                        document.getElementById('code2fa').required = true;
                        document.getElementById('code2fa').focus();
                    } else {
                        window.location.href = '/home';
                    }
                } else {
                    errorToast.querySelector('p:first-child').innerText = 'Ошибка авторизации';
                    errorToast.querySelector('p:last-child').innerText = data.message || 'Проверьте данные.';
                    errorToast.classList.add('show');
                    setTimeout(() => errorToast.classList.remove('show'), 4000);
                    if (typeof turnstile !== 'undefined') turnstile.reset();
                }
            }, 1000);
        } catch (err) {
            setTimeout(() => {
                btnText.style.display = 'block';
                dots.style.display = 'none';
                submitBtn.disabled = false;
                errorToast.querySelector('p:first-child').innerText = 'Ошибка соединения';
                errorToast.querySelector('p:last-child').innerText = 'Не удалось подключиться к серверу.';
                errorToast.classList.add('show');
                setTimeout(() => errorToast.classList.remove('show'), 4000);
                    if (typeof turnstile !== 'undefined') turnstile.reset();
            }, 1500);
        }
    });

    async function submitEmailCode() {
        const email = document.getElementById('email').value;
        const code = document.getElementById('emailCode').value.trim();
        const errorToast = document.getElementById('errorToast');
        if (!code) return;
        try {
            const res = await fetch('/api/login-email-code', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, code })
            });
            const data = await res.json();
            if (!res.ok) {
                errorToast.querySelector('p:first-child').innerText = 'Ошибка подтверждения';
                errorToast.querySelector('p:last-child').innerText = data.message || 'Неверный код';
                errorToast.classList.add('show');
                setTimeout(() => errorToast.classList.remove('show'), 4000);
                return;
            }
            if (data.require2fa) {
                document.getElementById('emailCodeFieldBlock').style.display = 'none';
                document.getElementById('google2faFieldBlock').style.display = 'block';
                document.getElementById('loginFormHeader').innerText = 'Защита аккаунта';
                document.getElementById('loginFormSub').innerText = 'Введите код из Google Authenticator';
                document.getElementById('code2fa').required = true;
                document.getElementById('code2fa').focus();
                return;
            }
            window.location.href = '/home';
        } catch (e) {
            errorToast.querySelector('p:first-child').innerText = 'Ошибка соединения';
            errorToast.querySelector('p:last-child').innerText = 'Не удалось подключиться к серверу.';
            errorToast.classList.add('show');
            setTimeout(() => errorToast.classList.remove('show'), 4000);
        }
    }
