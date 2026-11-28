# HYPER — API для Android

Версия от 15.11.2026

## 1. Общее

| | |
|---|---|
| База | `https://android.hyper-messenger.ru` — только API, страниц нет |
| Альтернатива | `https://web.hyper-messenger.ru` — то же API + веб-интерфейс |
| Формат | JSON в запросе и ответе, UTF-8 |
| Авторизация | `Authorization: Bearer <token>` (живёт 30 дней) или cookie `auth_user=<email>` |

Поддомен `android` отдаёт:

- `/api/...` — приложение (через туннель `127.0.0.1:3100` → сервер приложения);
- `/media/...` — файлы (аватарки, картинки);
- `/socket.io/...` — веб-сокеты;
- всё остальное — `404 {"error":"Страницы отключены..."}`.

### Коды ответов

| Код | Значение |
|---|---|
| 200 | успех |
| 400 | неверные данные |
| 401 | нет или истёк токен |
| 403 | нет прав (в т.ч. админ без 2FA, чужое сообщение) |
| 404 | объект не найден |
| 409 | конфликт (например, заявка закрыта) |
| 413 | файл слишком большой |
| 429 | сработал лимит частоты |
| 500 | ошибка сервера |

### Лимиты

| Действие | Лимит |
|---|---|
| Сообщения | 30 / 10 с |
| Аватарка | 10 / мин |
| Ответ поддержки | 60 / мин |
| Правка и удаление | 30 / мин |
| Повторная отправка кода | 5 / 10 мин |

## 2. Регистрация и вход

```http
POST /api/register
{"email":"...","username":"...","password":"...","cf-turnstile-response":"<token>"}

200 {"success":true}   + письмо с кодом (действует 10 минут)
```

Ограничения: `username` 2–32 символа, `password` от 6 символов.

```http
POST /api/verify
{"code":"123456"}

200 {"success":true,"token":"<bearer>"}
```

Нужна cookie `reg_email` — она ставится при `register` и `resend-verification`.

```http
POST /api/resend-verification
{"email":"..."}

200 {"success":true}   старый код заменяется новым
```

```http
POST /api/login
{"email":"...","password":"...","cf-turnstile-response":"<token>"}

200 {"success":true,"token":"<bearer>"}
200 {"require2fa":true}                    если включена 2FA
```

```http
POST /api/login-2fa
{"code":"123456"}                          6 цифр из аутентификатора

200 {"success":true,"token":"<bearer>"}
```

Прочее:

```http
POST /api/login-email-code     вход по коду из письма, без пароля
POST /api/auth/token           обменять cookie-сессию на Bearer
POST /api/logout               выход (cookie)
POST /api/auth/logout          выход (Bearer)
POST /api/anti-bot/verify      проверка капчи отдельным запросом
POST /api/cookie-consent       {"accepted":true}
```

## 3. Капча для приложения (WebView)

```http
GET|POST /api/captcha/page?cb=hyper://captcha
```

Отдаёт HTML-страницу с виджетом Cloudflare Turnstile. После решения:

1. редирект на `<cb>?token=<turnstile-token>`;
2. вызов `window.HyperCaptcha.onToken(token)`, если проброшен JS-мост.

Пример для Android:

```kotlin
webView.addJavascriptInterface(obj, "HyperCaptcha")
webView.loadUrl(base + "/api/captcha/page?cb=hyper://captcha")

// shouldOverrideUrlLoading:
// если url начинается с hyper://captcha — взять параметр token
// и отправить его в cf-turnstile-response
```

Токен одноразовый, живёт 5 минут.

## 4. Профиль и безопасность

```http
GET /api/me
```

```json
{
  "username": "Damiry947",
  "email": "...",
  "role": "user",
  "avatarColor": "#3f51b5",
  "customAvatar": "https://android.hyper-messenger.ru/media/<hash>.jpg",
  "twoFactorEnabled": true,
  "isPremium": false,
  "customStatusText": "",
  "customStatusMedia": "",
  "animationsEnabled": false,
  "account_type": "person",
  "bio": "",
  "org_logo": "",
  "verified": "",
  "isAdmin": true,
  "friendsList": []
}
```

```http
POST /api/profile/update      изменить профиль
POST /api/update-profile      то же (старый алиас)
POST /api/change-password     смена пароля, отзывает все токены
```

Аватарка:

```http
POST /api/avatar
{"image":"data:image/png;base64,..."}       до 8 МБ, png/jpeg/gif/webp

200 {"success":true,"customAvatar":"https://.../media/<hash>.png"}

DELETE /api/avatar                          сбросить аватарку
```

Двухфакторная аутентификация:

```http
POST /api/2fa/setup
200 {"qrCode":"data:image/png;base64,...","secret":"..."}
     метка в аутентификаторе: HYPER:<ник>

POST /api/2fa/verify-toggle
{"token":"123456","enable":true}
```

Сессии и удаление аккаунта:

```http
GET  /api/sessions                 список активных сессий
POST /api/sessions/close           {"id":...}

POST /api/delete-account/request   -> код на почту
POST /api/delete-account/confirm   {"code":"123456","password":"..."}
```

## 5. Сообщения

```http
POST /api/messages
{"to":"username","message":"текст","client_msg_id":"uuid"}

200 {"success":true,"id":123,"duplicate":false}
```

`client_msg_id` нужен для офлайн-очереди: повтор с тем же id не создаёт дубль.

```http
GET /api/messages?peer=<username>&since=<id>&limit=50     история, расшифрованная

POST /api/messages/edit    {"id":123,"message":"новый текст"}   только своё
POST /api/messages/delete  {"id":123}                           только своё
```

Чужие сообщения — `403`, несуществующие — `404`.

```http
POST /api/read           {"peer":"username","last_id":123}
GET  /api/read           состояние прочитанного

POST /api/reactions/toggle  {"type":"message","id":123,"reaction":"👍"}
GET  /api/reactions/:type/:id

POST /api/users/batch       {"usernames":["a","b"]}   профили пачкой
GET  /api/hyper-auth-messages                         уведомления о входах
```

Медиа: в поле `message` можно передать `data:image/...` — сервер сохранит файл, дедуплицирует по sha256 и вернёт ссылку `/media/<hash>.<ext>`.

## 6. Друзья, группы, каналы, избранное

```http
GET  /api/friends/list
POST /api/friends/request  {"username":"..."}
POST /api/friends/accept   {"username":"..."}
POST /api/friends/reject   {"username":"..."}
POST /api/friends/delete   {"username":"..."}
```

```http
GET  /api/groups/list
GET  /api/groups/info/:id
POST /api/groups/create    {"name":"...","members":["a","b"]}

POST /api/groups/messages/edit    {"id":123,"message":"..."}   только своё
POST /api/groups/messages/delete  {"id":123}                   только своё
```

```http
GET  /api/channels/list
GET  /api/channels/:id/posts
POST /api/channels/create          {"name":"...","description":"..."}
POST /api/channels/:id/post        {"message":"..."}
POST /api/channels/:id/moderators  {"username":"..."}
POST /api/channels/toggle-sub      {"channelId":1}
```

```http
GET  /api/favorites
POST /api/favorites/save    {"messageId":123}
POST /api/favorites/delete  {"messageId":123}

GET  /api/pinned/:user
POST /api/pinned/set        {"username":"...","messageId":123}
POST /api/pinned/remove     {"username":"...","messageId":123}
```

## 7. Поддержка

Отдельного чата нет: все ответы приходят в личную переписку с «HYPER Support».

```http
POST /api/support/ticket
{"message":"описание проблемы"}        до 5000 символов

200 {"success":true,"ticketId":12}
```

Пользователю сразу приходит сообщение от «HYPER Support», владельцу — уведомление по сокету `support_ticket`.

```http
GET /api/support/my
200 {"tickets":[{"id":12,"message":"...","status":"answered","created_at":"..."}]}
```

Статусы: `new`, `answered`, `closed`.

Только для владельца сервиса (аккаунт `Damiry947`):

```http
GET  /api/support/tickets                  все заявки, до 200

POST /api/support/reply
{"ticketId":12,"message":"ответ"}
  -> кладёт ответ в чат пользователю от «HYPER Support», статус -> answered
  -> закрытая заявка: 409

POST /api/support/close
{"ticketId":12}                            -> status closed
```

## 8. Шифрование, боты, верификация

```http
GET  /api/e2ee/key/:username    публичный ключ собеседника
POST /api/e2ee/key              {"publicKey":"..."}
```

```http
GET  /api/bot/me
GET  /api/bots/list
GET  /api/bots/names
POST /api/bots/create   {"name":"...","description":"..."}
POST /api/bots/delete   {"name":"..."}
POST /api/bot/send      {"bot":"...","to":"...","message":"..."}
```

```http
GET  /api/verify/my
GET  /api/verify/requests
POST /api/verify/request  {"message":"..."}
POST /api/verify/decide   {"requestId":1,"approve":true}
```

## 9. Звонки

```http
GET /api/call/config
```

```json
{
  "iceServers": [
    { "urls": ["stun:31.56.211.174:3478"] },
    {
      "urls": [
        "turn:31.56.211.174:3478?transport=udp",
        "turn:31.56.211.174:3478?transport=tcp"
      ],
      "username": "<временный>",
      "credential": "<временный>"
    }
  ],
  "ttl": 3600,
  "turnEnabled": true
}
```

Креды TURN одноразовые на час — запрашивать при каждом звонке. Сигналинг — через socket.io (раздел 10).

## 10. Веб-сокеты (socket.io)

```js
io(baseUrl, { transports: ["websocket"] })
// сразу после connect:
socket.emit("identify", "<ваш ник>")
```

Без `identify` события не маршрутизируются. Ник обязан совпадать с cookie/Bearer-сессией, иначе придёт `auth_error`.

Звонки:

| Отправка | Приём |
|---|---|
| `call_offer {to, offer}` | `call_incoming {from, offer}` |
| `call_answer {to, answer}` | `call_answered {from, answer}` |
| `call_ice {to, candidate}` | `call_ice {from, candidate}` |
| `call_end {to}` | `call_ended {from}` |
| `call_reject {to}` | `call_rejected {from}` |

Сообщения и уведомления:

```js
socket.emit("private_message", { to, message })
socket.on("msg_receive", { id, from, message, avatarColor, customAvatar })

socket.emit("group_message", { groupId, message })
socket.on("group_msg_receive", { ... })

socket.on("user_typing", { roomId, username, isGroup })
socket.on("support_ticket", { ticketId, from, message })   // только владельцу
socket.on("hyper_auth_notification", { ip })
socket.on("global_notification", { from, message, chatUrl })
```

## 11. Админ

Нужна включённая 2FA у аккаунта.

```http
GET    /api/export/db            дамп базы (JSON)
GET    /api/admin/ip-bans
POST   /api/admin/ip-bans        {"ip":"1.2.3.4","reason":"..."}
DELETE /api/admin/ip-bans        {"ip":"1.2.3.4"}
POST   /api/desktop/import       {"email":"...","password":"..."}
```

Без 2FA — `403 «Для админ-функций включите двухфакторную аутентификацию»`.

## 12. Служебное

```http
GET /api/status          состояние сервиса
GET /api/public-config   публичные настройки, в т.ч. site key капчи
GET /media/:name         файлы: аватарки, картинки
```

## 13. Примеры

```bash
# вход
curl -X POST https://android.hyper-messenger.ru/api/login \
     -H "Content-Type: application/json" \
     -d '{"email":"user@example.com","password":"secret","cf-turnstile-response":"TOKEN"}'

# отправка сообщения
curl -X POST https://android.hyper-messenger.ru/api/messages \
     -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
     -d '{"to":"Damiry947","message":"привет","client_msg_id":"550e8400-e29b"}'

# история
curl "https://android.hyper-messenger.ru/api/messages?peer=Damiry947&limit=50" \
     -H "Authorization: Bearer TOKEN"

# аватарка
curl -X POST https://android.hyper-messenger.ru/api/avatar \
     -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
     -d '{"image":"data:image/png;base64,iVBORw0..."}'
```

## 14. Важно для сборки под Rustore

- Google-сервисов нет ⇒ FCM не работает. Для входящего звонка при закрытом приложении нужен foreground-сервис или свой канал пушей.
- Капча Turnstile требует WebView с доступом в интернет; если `challenges.cloudflare.com` недоступен, вход и регистрация не пройдут (ответ `400`).
- Токен хранить в Android Keystore, не в открытых настройках.
- На `401` — запросить новый токен через `/api/auth/token` или перелогиниться.
- Домен `android.hyper-messenger.ru` должен иметь A-запись на `94.232.46.58`; на 15.11.2026 записи нет, снаружи домен не резолвится.
