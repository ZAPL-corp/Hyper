// ==========================================
// 1. АНТИБОТ-ПРОВЕРКА
// ==========================================
// Сервер сам редиректит /login и /register на /, если куки hyper_human нет.
// Клиентская проверка намеренно убрана — она вызывала бесконечные редиректы.

document.addEventListener('DOMContentLoaded', () => {
    const loginForm = document.getElementById('loginForm');
    const registerForm = document.getElementById('registerForm');
    const verifyForm = document.getElementById('verifyForm');

    const submitBtn = document.getElementById('submitBtn');
    const btnText = submitBtn?.querySelector('.btn-text');
    const dots = submitBtn?.querySelector('.dots');
    const errorToast = document.getElementById('errorToast');

    const urlParams = new URLSearchParams(window.location.search);
    const inviteCode = urlParams.get('ref');

    function showError(title, subtitle = 'Проверьте соединение с интернетом.') {
        if (!errorToast) return;
        errorToast.querySelector('p:first-child').innerText = title;
        errorToast.querySelector('p:last-child').innerText = subtitle;
        errorToast.classList.add('show');
        setTimeout(() => { errorToast.classList.remove('show'); }, 4000);
    }

    function setSubmitting(isSubmitting) {
        if (!submitBtn) return;
        if (isSubmitting) {
            if (btnText) btnText.style.display = 'none';
            if (dots) dots.style.display = 'flex';
            submitBtn.disabled = true;
        } else {
            if (btnText) btnText.style.display = 'block';
            if (dots) dots.style.display = 'none';
            submitBtn.disabled = false;
        }
    }

    // ==========================================
    // 2. ЛОГИКА СТРАНИЦЫ РЕГИСТРАЦИИ (/register)
    // ==========================================
    if (registerForm) {
        registerForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            setSubmitting(true);

            const username = document.getElementById('username').value;
            const email = document.getElementById('email').value;
            const password = document.getElementById('password').value;
            const captchaInput = document.querySelector('[name="cf-turnstile-response"]');
            const captchaToken = captchaInput ? captchaInput.value : '';

            const consentBox = document.getElementById('pdConsent');
            const ageBox = document.getElementById('ageConsent');
            const termsBox = document.getElementById('termsConsent');
            if (!ageBox || !ageBox.checked) {
                setSubmitting(false);
                showError('Возрастное ограничение', 'Регистрация доступна только с 18 лет.');
                if (ageBox) ageBox.focus();
                return;
            }
            if (!termsBox || !termsBox.checked) {
                setSubmitting(false);
                showError('Нужно согласие', 'Примите Пользовательское соглашение.');
                if (termsBox) termsBox.focus();
                return;
            }
            if (!consentBox || !consentBox.checked) {
                setSubmitting(false);
                showError('Нужно согласие', 'Отметьте согласие на обработку персональных данных.');
                if (consentBox) consentBox.focus();
                return;
            }

            try {
                const response = await fetch('/api/register', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, email, password, consent: true, age18: true, terms: true, inviteCode, 'cf-turnstile-response': captchaToken })
                });

                const data = await response.json();

                if (response.ok) {
                    if (data.autoVerified) {
                        // Старое поведение (авто-верификация) — на случай старого сервера
                        window.location.href = '/home';
                    } else if (data.smtpFailed) {
                        // SMTP не настроен — код выведен в консоль сервера
                        sessionStorage.setItem('hyper_smtp_failed', '1');
                        showError('Письмо не отправлено', 'Код выведен в консоль сервера. Перенаправление…');
                        setTimeout(() => { window.location.href = '/verify'; }, 2200);
                    } else {
                        // Email успешно отправлен
                        window.location.href = '/verify';
                    }
                } else {
                    showError('Ошибка регистрации', data.message || 'Что-то пошло не так.');
                }
            } catch (err) {
                showError('Не удалось соединиться с сервером!');
            } finally {
                setTimeout(() => setSubmitting(false), 2000);
            }
        });
    }

    // ==========================================
    // 3. ЛОГИКА СТРАНИЦЫ ПОДТВЕРЖДЕНИЯ КОДА (/verify)
    // ==========================================
    if (verifyForm) {
        verifyForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            setSubmitting(true);

            const code = document.getElementById('code').value;

            try {
                const response = await fetch('/api/verify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code })
                });

                const data = await response.json();

                if (response.ok) {
                    alert('Ура! Аккаунт успешно создан. Теперь войдите в систему.');
                    window.location.href = '/login';
                } else {
                    showError('Ошибка активации', data.message || 'Неверный код.');
                }
            } catch (err) {
                showError('Не удалось соединиться с сервером!');
            } finally {
                setTimeout(() => setSubmitting(false), 2000);
            }
        });
    }

    // ==========================================
    // 4. ЛОГИКА СТРАНИЦЫ АВТОРИЗАЦИИ (/login)
    // ==========================================
    if (loginForm) {
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            setSubmitting(true);

            const email = document.getElementById('email').value;
            const password = document.getElementById('password').value;

            try {
                const response = await fetch('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, password })
                });

                const data = await response.json();

                if (response.ok) {
                    window.location.href = '/home';
                } else {
                    const notVerified = data.notVerified ||
                        (data.message || '').toLowerCase().includes('не подтверждён');
                    if (notVerified) {
                        try {
                            await fetch('/api/resend-verification', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ email })
                            });
                        } catch (ignored) {}
                        const vf = document.getElementById('verifyForm');
                        const hint = document.getElementById('verifyHint');
                        const lf = document.getElementById('loginForm');
                        if (hint) hint.textContent = 'Код отправлен на ' + email;
                        if (lf) lf.style.display = 'none';
                        if (vf) {
                            vf.style.display = 'block';
                            const c = document.getElementById('verifyCode');
                            if (c) c.focus();
                        }
                        showError('Почта не подтверждена', 'Мы отправили код на ' + email + '. Введите его ниже.');
                    } else {
                        showError('Ошибка входа', data.message || 'Неверные данные.');
                    }
                }
            } catch (err) {
                showError('Не удалось соединиться с сервером!');
            } finally {
                setTimeout(() => setSubmitting(false), 2000);
            }
        });
    }

    const verifyForm = document.getElementById('verifyForm');
    if (verifyForm) {
        verifyForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const codeInput = document.getElementById('verifyCode');
            const code = (codeInput ? codeInput.value : '').trim();
            if (!code) {
                showError('Введите код', 'Код из письма обязателен.');
                return;
            }
            try {
                const response = await fetch('/api/verify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code })
                });
                const data = await response.json().catch(() => ({}));
                if (response.ok && data.success) {
                    window.location.href = '/home';
                } else {
                    showError('Ошибка подтверждения', data.message || 'Неверный код.');
                }
            } catch (err) {
                showError('Не удалось соединиться с сервером!');
            }
        });
    }
});
