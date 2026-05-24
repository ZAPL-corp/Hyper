// ==========================================
// 1. СИСТЕМА ЗАЩИТЫ И ОБХОДА СТРАНИЦ
// ==========================================
if (window.location.pathname !== '/' && !sessionStorage.getItem('bot_verified')) {
    window.location.href = '/';
}

document.addEventListener('DOMContentLoaded', () => {
    // Получаем элементы форм со страниц
    const loginForm = document.getElementById('loginForm');
    const registerForm = document.getElementById('registerForm');
    const verifyForm = document.getElementById('verifyForm');
    
    // Получаем интерактивные элементы управления кнопкой и уведомлениями
    const submitBtn = document.getElementById('submitBtn');
    const btnText = submitBtn?.querySelector('.btn-text');
    const dots = submitBtn?.querySelector('.dots');
    const errorToast = document.getElementById('errorToast');

    // Функция приглашения друзей по ссылке
    const urlParams = new URLSearchParams(window.location.search);
    const inviteCode = urlParams.get('ref');

    // Функция вызова всплывающей ошибки (снизу слева)
    function showError(title, subtitle = 'Проверьте соединение с интернетом.') {
        if (!errorToast) return;
        errorToast.querySelector('p:first-child').innerText = title;
        errorToast.querySelector('p:last-child').innerText = subtitle;
        errorToast.classList.add('show');
        
        // Автоматически скрываем плашку ошибки через 4 секунды
        setTimeout(() => {
            errorToast.classList.remove('show');
        }, 4000);
    }

    // Управление анимацией: переключение текста кнопки на прыгающие точки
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

            try {
                const response = await fetch('/api/register', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, email, password, inviteCode })
                });

                const data = await response.json();

                if (response.ok) {
                    // Перенаправляем на защищенный роут ввода кода подтверждения
                    window.location.href = '/verify';
                } else {
                    showError('Ошибка регистрации', data.message || 'Что-то пошло не так.');
                }
            } catch (err) {
                showError('Не удалось соединиться с сервером!');
            } finally {
                // Прыгающие точки застывают/возвращаются в исходное состояние через 2 секунды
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
                    body: JSON.stringify({ code }) // Email не шлем, сервер берет его из куки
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
                    // Успешный вход — перенаправляем в интерфейс мессенджера HYPER
                    window.location.href = '/home';
                } else {
                    // Если хакер/пользователь пытается войти с неподтвержденной почтой
                    if (data.notVerified) {
                        showError('Почта не подтверждена', 'Перенаправление на страницу ввода кода...');
                        setTimeout(() => window.location.href = '/verify', 2000);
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
});
