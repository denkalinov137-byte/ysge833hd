# MargyGate (Render build)

Node-сборка шлюза MargyGate: OpenAI/Claude/Gemini-совместимый API, панель и
Telegram-бот, пул ключей провайдеров.

Публичный репозиторий нужен только для деплоя на Render:

- Build: `npm install --no-bin-links --no-audit --no-fund && npm run build`
- Start: `node dist/index.js`
- Переменные: `HOST=0.0.0.0`, `MASTER_KEY`, `ADMIN_PASSWORD`

Панель после запуска — `/admin`, проверка — `/healthz`.

База — SQLite в `data/`. На бесплатном Render диск временный: данные исчезают
при рестарте. Секретов в репозитории нет, они задаются переменными окружения.
