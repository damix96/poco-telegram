# poco-telegram

Модульный Telegram-клиент, Telegram Mini App (живое видео) и движок динамического UI для **POCO Assist** (`Bun + TypeScript + grammY + bun:sqlite + Zod`).

## Возможности

- **Закрытая группа с белым списком**: привязка по `TELEGRAM_CHAT_ID` (если не задан, привязывается по первому `/start` и сохраняется в SQLite) и опционально по `TELEGRAM_ALLOWED_USERS` (числовые ID пользователей через запятую — фильтрует сообщения, `callback_query` и доступ к Mini App).
- **Общая сессия `agy`**:
  - Текст → стриминг ответа из `poco-assist` (`POST /api/message/stream`) с редактированием сообщения раз в ~800 мс.
  - Голос → `.ogg` → `ffmpeg` (16kHz s16le mono PCM) → локальный GigaAM (`/api/transcribe`) → `agy` → ответ текстом.
  - Фото / видео / файлы → сохраняются в `INBOX_DIR` и передаются агенту с подписью.
- **Автообнаружение домофона из Home Assistant (`src/core/intercom-discovery.ts`)**:
  - Камеры (`camera.*`), замки/кнопки открытия (`lock.*`, `button.*`), кнопка сброса вызова, сенсор звонка и сервис `hikconnect.unlock_active` определяются автоматически через `/api/states` и `/api/services` в рантайме (без хардкода entity ID в коде или `.env`).
  - Результат кэшируется в `state/intercom-cache.json` (в `.gitignore`) с автоматическим обновлением.
- **Telegram Mini App (`/webapp`)**:
  - Живой MJPEG-поток с камер POCO F1 (задняя/фронтальная через GStreamer + `libcamerasrc`, запускается по требованию и останавливается при закрытии окна) + динамический просмотр и управление автообнаруженными камерами и дверями домофона.
  - Авторизация через HMAC-SHA256 проверку `Telegram.WebApp.initData` и белый список `TELEGRAM_ALLOWED_USERS`.
- **Движок динамического UI (`src/core/`)**:
  - Строгие Zod-схемы и fluent-билдер `SchemaBuilder<TViews>` с compile-time защитой от дублей и автодополнением `goto`/`start`.
  - Локальные (`goto`, `back`, `prev`, `next`, `template`, `ha`, `url`) vs AI (`ask` с `once`-защитой от двойного клика) действия.
  - SQLite-хранилище активных экранов (`state/telegram.db`) с TTL 7 дней, стеком навигации `history` и кэшем `file_id`.
- **Готовые шаблоны (`src/templates/`)**: `ask`, `carousel`, `intercom`, `controls`, `battery`.
- **Встроенный Streamable HTTP MCP (`http://127.0.0.1:8141/mcp`) + `POST /notify`**:
  - `telegram_send_template(name, params)`
  - `telegram_send_schema(schema)`
  - `telegram_send_media(type, path, caption?)`
  - `POST /notify` для тихого зеркала голоса, напоминаний и фоновых задач.
- **Проактивные наблюдатели**:
  - Звонок в домофон (автообнаруженный сенсор звонка в HA → `ringing`) → карточка со снимком и кнопками открытия.
  - Счётчик `turns_total` в `poco-assist` (алерт каждые 15 вызовов).
  - Здоровье и аналитика батареи POCO F1 (пороги заряда, температура, циклы, SOH, загрузка CPU/диска).

## Быстрый старт

```bash
bun install
cp .env.example .env
# Заполните TELEGRAM_BOT_TOKEN (и при необходимости HA_URL / HA_TOKEN / TELEGRAM_ALLOWED_USERS) в .env
bun run start
```

Для работы Telegram Mini App (`/live`) задайте в `.env`:
- `TELEGRAM_WEBAPP_URL` — публичный HTTPS URL до `/webapp` (например, через Cloudflare Tunnel или обратный прокси).
- `TELEGRAM_BOT_USERNAME` — username вашего бота без `@` (для диплинков `https://t.me/<bot>/live` из групповых чатов; если не задан, берётся автоматически из `bot.botInfo.username`).

## Проверка и тесты

```bash
bun test
bun run typecheck
```

## Systemd (POCO F1)

Готовый юнит лежит в `units/poco-telegram.service`.
Подробный справочник по JSON-схемам и созданию шаблонов — в [SCHEMA_GUIDE.md](./SCHEMA_GUIDE.md).
