# HYPER Messenger — Fixed Source

## Исправленные баги:

### home.html
1. CRITICAL: Дублирование `let currentGroupId = null;` — вторая декларация в блоке групп
   вызывала SyntaxError, из-за чего весь блок групп не выполнялся.
   Группы не загружались, socket-события групп не регистрировались.

2. Добавлены недостающие функции:
   - openMyProfileView() — открытие модалки профиля
   - openPartnerProfileView() — просмотр профиля собеседника
   - closeProfileModal(), openAvatarUploadModal(), closeAvatarUploadModal()
   - handleFileSelect(), applyCropTransform(), saveCroppedAvatar()
   Без этих функций клик по профилю и чат-заголовку выдавал ошибку.

### server.js
3. PORT теперь берётся из переменной окружения: process.env.PORT || 3000
   Это необходимо для деплоя на большинстве хостингов.

4. cookieParser() теперь регистрируется ДО inviteRouter — ранее routes/invite.js
   не имел доступа к куки.

## Запуск:
npm install
node server.js
