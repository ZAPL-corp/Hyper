// Этот код должен сработать ОДИН РАЗ при загрузке страницы чата
document.addEventListener('DOMContentLoaded', async () => {
    // 1. Проверяем, лежит ли в памяти код приглашения
    const inviteCode = localStorage.getItem('pendingInviteCode');
    
    // Если кода нет, то пользователь зашел сам, ничего делать не нужно
    if (!inviteCode) return; 

    console.log('Найден сохраненный код инвайта:', inviteCode);

    // 2. Получаем ID текущего залогиненного пользователя
    // Замените на то, как вы обычно получаете ID в чате (из кук, localStorage или jwt-токена)
    const currentUserId = localStorage.getItem('userId'); 

    if (!currentUserId) {
        console.log('Пользователь еще не авторизован полностью, подождем...');
        return;
    }

    try {
        // 3. Отправляем запрос на сервер, чтобы связать друзей
        const response = await fetch('/invite/accept-invite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                newUserId: currentUserId, // Кто перешел по ссылке
                inviteCode: inviteCode    // Сам код
            })
        });

        const data = await response.json();

        if (data.success) {
            console.log('Успешно! Друг добавлен.');
            // 4. Обязательно стираем код из памяти, чтобы запрос не отправлялся при каждой перезагрузке!
            localStorage.removeItem('pendingInviteCode');
            alert('Вы успешно добавили друга по пригласительной ссылке!');
        }

    } catch (err) {
        console.error('Ошибка при активации инвайта:', err);
    }
});
const { app, BrowserWindow } = require('electron');
const { exec } = require('child_process');
const path = require('path');

let mainWindow;
let serverProcess;

function createWindow() {
    // Создаем окно нашей программы
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 800, // Минимальная ширина, чтобы дизайн не ломался
        minHeight: 600,
        title: "HYPER+",
        icon: path.join(__dirname, 'public', 'css', 'icon.ico'), // Задел под будущую иконку
        backgroundColor: '#0b0e14', // Фирменный угольный цвет при загрузке
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true
        }
    });

    // Отключаем унылое стандартное верхнее меню Windows (Файл, Правка...)
    mainWindow.setMenu(null);

    // Загружаем наш локальный сервер
    mainWindow.loadURL('http://localhost:3000');

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

// Запуск приложения
app.whenReady().then(() => {
    // 1. Автоматически запускаем наш сервер server.js в фоновом режиме внутри программы
    serverProcess = exec('node server.js', (err) => {
        if (err) console.error('Ошибка запуска внутреннего сервера:', err);
    });

    // 2. Ждем полсекунды, пока сервер поднимет SQLite и SMTP, и открываем окно
    setTimeout(createWindow, 500);

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

// Правильно закрываем фоновые процессы при выходе из программы
app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        if (serverProcess) serverProcess.kill(); // Убиваем сервер, чтобы порт 3000 не зависал
        app.quit();
    }
});
