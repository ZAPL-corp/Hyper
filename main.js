const { app, BrowserWindow } = require('electron');
const path = require('path');

// Автоматически запускаем твой существующий сервер server.js прямо внутри приложения!
require('./server.js'); 

function createWindow() {
    // Создаем окно приложения (настройки как у Telegram)
    const mainWindow = new BrowserWindow({
        width: 1000,
        height: 700,
        minWidth: 800,
        minHeight: 600,
        title: "HYPER Messenger",
        icon: path.join(__dirname, 'icon.png'), // Если есть иконка
        autoHideMenuBar: true, // Прячем верхнее меню (Файл, Справка), чтобы выглядело как десктоп-апп
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
        }
    });

    // Загружаем твой локальный сервер (он запустится на localhost:3000)
    // Ждем 1 секунду, чтобы сервер успел подняться перед открытием окна
    setTimeout(() => {
        mainWindow.loadURL('http://localhost:3000');
    }, 1000);
}

// Запуск приложения
app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

// Закрытие приложения
app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
