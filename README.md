# Webhooker

Приёмник вебхуков на FastAPI с отдельной веб-панелью на чистом HTML/CSS/JS.
Приложение принимает **любой HTTP-метод** на `/webhook` (и вложенные пути вида
`/webhook/...`), сохраняет запрос в JSONL-файл, печатает его в консоль и
транслирует в панель через WebSocket.

Бэкенд полностью самодостаточен: его можно запустить без фронтенда, и он
продолжит писать входящие запросы в файл и консоль.

---

## Возможности

- **Любой вебхук** — GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS и даже
  нестандартные методы вроде `PROPFIND`.
- **Полная карточка запроса**: IP отправителя, peer IP, порт клиента, метод,
  путь, query-параметры, заголовки, тело, Content-Type, User-Agent, HTTP-версия,
  схема, размер тела, статус ответа.
- **Тело сохраняется целиком** до настраиваемого лимита (`--max-body-bytes`,
  по умолчанию 1 МБ). Бинарные данные кодируются в Base64, обрезанное тело
  помечается флагом.
- **Два независимых процесса**: API и статический фронтенд. Фронтенд можно
  разместить где угодно (nginx, Caddy, S3, GitHub Pages) — достаточно указать
  адрес API на странице входа.
- **Авторизация фронтенда**: логин и пароль задаются параметрами запуска
  `--login` и `--password`; API выдаёт подписанный токен с ограниченным сроком.
- **Журнал в реальном времени**: REST для истории и WebSocket для новых
  запросов.
- **Структурированная таблица**: поиск, фильтр по методу, пауза потока,
  пагинация, раскрытие строки с телом/заголовками/query, копирование и экспорт
  в JSON, очистка журнала.
- Работает без базы данных: журнал хранится в JSONL и в памяти процесса
  (последние `--max-memory` записей).

---

## Структура проекта

```text
Webhooker/
├── backend/
│   ├── __init__.py
│   └── app.py              # FastAPI-приложение, CLI, хранилище, WebSocket
├── frontend/
│   ├── index.html          # страница просмотра журнала
│   ├── login.html          # страница авторизации
│   ├── favicon.svg
│   ├── css/styles.css
│   ├── js/config.js        # адрес API (необязательно)
│   ├── js/api.js           # fetch, сессия, URL
│   ├── js/login.js
│   ├── js/app.js           # таблица, WebSocket, фильтры
│   └── serve.py            # отдельный статический сервер (stdlib)
├── data/webhooks.jsonl     # журнал (создаётся при первом запросе)
├── tests/test_backend.py
├── requirements.txt
├── requirements-dev.txt
├── start_backend.ps1
├── start_frontend.ps1
└── README.md
```

---

## Быстрый старт

Требуется Python 3.10+ (проверено на Python 3.12). В этом рабочем каталоге уже
создано окружение `.venv` с зависимостями; если его нет — установите их.

### 1. Зависимости

```powershell
cd C:\Users\XPC\PycharmProjects\Webhooker
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

```shell
cd ~/Webhooker
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

### 2. Бэкенд

```powershell
.\start_backend.ps1 -Login admin -Password "change-me"
```

```shell
./start_backend.sh --login admin --password "change-me"
```

Если PowerShell блокирует выполнение локальных скриптов:

```powershell
powershell -ExecutionPolicy Bypass -File .\start_backend.ps1 -Login admin -Password "change-me"
```

Или напрямую:

```powershell
.\.venv\Scripts\python.exe backend\app.py --login admin --password "change-me"
```

Бэкенд слушает `http://127.0.0.1:8000`, endpoint вебхука:
`http://127.0.0.1:8000/webhook`.

Чтобы принимать запросы извне:

```powershell
.\start_backend.ps1 -Login admin -Password "change-me" -ListenHost 0.0.0.0 -Port 8000
```

### 3. Фронтенд — отдельный процесс

```powershell
.\start_frontend.ps1
```

```shell
./start_frontend.sh
```

Если PowerShell блокирует выполнение локальных скриптов:

```powershell
powershell -ExecutionPolicy Bypass -File .\start_frontend.ps1
```

Откройте **http://127.0.0.1:5500/login.html** и войдите с указанными
`--login` / `--password`.

> Фронтенд можно вообще не запускать. Бэкенд продолжит логировать запросы в
> `data/webhooks.jsonl` и консоль.

Проверка входящего запроса:

```powershell
curl.exe -X POST "http://127.0.0.1:8000/webhook?source=test" `
  -H "Content-Type: application/json" `
  -d '{"event":"payment.succeeded","amount":4200}'
```

Ответ:

```json
{"ok":true,"id":1,"received_at":"2026-12-04T17:20:16.123Z"}
```

---

## Параметры запуска бэкенда

| Параметр | По умолчанию | Описание |
|---|---|---|
| `--login` | обязателен | Логин для входа в панель |
| `--password` | обязателен | Пароль для входа в панель |
| `--host` | `127.0.0.1` | Адрес прослушивания |
| `--port` | `8000` | Порт API |
| `--log-file` | `data/webhooks.jsonl` | Путь к JSONL-журналу |
| `--max-body-bytes` | `1000000` | Сколько байт тела сохранять (остальное отбрасывается с флагом) |
| `--max-memory` | `5000` | Сколько последних записей держать в памяти |
| `--token-ttl` | `86400` | Время жизни токена, секунд |
| `--cors-origin` | `*` | Разрешённый Origin фронтенда; можно указать несколько раз |
| `--trust-proxy` | выключен | Брать IP из `X-Forwarded-For` / `X-Real-IP` |
| `--secret` | генерируется | Секрет подписи токенов; задайте, чтобы сессии переживали перезапуск |
| `--log-level` | `info` | Уровень логов uvicorn |

Пример с ограничением CORS и стабильным секретом:

```powershell
.\.venv\Scripts\python.exe backend\app.py `
  --login admin --password "change-me" `
  --host 0.0.0.0 --port 8000 `
  --cors-origin http://127.0.0.1:5500 `
  --secret "long-random-secret" `
  --max-body-bytes 500000
```

---

## API

### Приём вебхуков

```http
ANY /webhook
ANY /webhook/{любой/путь}
```

Без авторизации — это открытый приёмник. Поддерживаются все HTTP-методы.
Возвращает `200` и JSON с `id` записи; для `HEAD` — пустое тело. Заголовок
ответа `X-Webhook-Id` содержит номер записи.

### Авторизация

```http
POST /api/login
Content-Type: application/json

{"login": "admin", "password": "change-me"}
```

Ответ:

```json
{
  "token": "<подписанный токен>",
  "token_type": "bearer",
  "expires_in": 86400,
  "expires_at": "2026-12-05T17:20:16Z",
  "login": "admin"
}
```

Далее токен передаётся в заголовке:

```http
Authorization: Bearer <token>
```

Также доступны:

- `GET /api/me` — проверить токен и получить логин;
- `GET /api/health` — публичный health-check;
- `GET /docs` — Swagger UI для документированных `/api/*`-ручек.

### Журнал

```http
GET /api/logs?q=stripe&method=POST&limit=100&offset=0
Authorization: Bearer <token>
```

Параметры:

- `q` — полнотекстовый поиск по IP, методу, пути, телу (первые 100 КБ),
  заголовкам, query и User-Agent;
- `method` — фильтр по HTTP-методу;
- `limit` — 1..1000, по умолчанию 200;
- `offset` — смещение для пагинации.

Записи возвращаются новыми сверху. В ответе есть `entries`, `total` (в рамках
фильтра), `all_total`, `loaded`, `has_more`, `server_time`.

```http
DELETE /api/logs
Authorization: Bearer <token>
```

Полностью очищает память и JSONL-файл.

```http
GET /api/stats
Authorization: Bearer <token>
```

Количество записей, размер памяти, клиенты WebSocket, uptime, путь к файлу.

### WebSocket

```text
ws://127.0.0.1:8000/ws/logs
```

Браузер не позволяет задать заголовок `Authorization` для WebSocket, поэтому
фронтенд передаёт токен как значение `Sec-WebSocket-Protocol`:

```js
const socket = new WebSocket("ws://127.0.0.1:8000/ws/logs", [
  "webhooker",
  "bearer.<token>"
]);
```

Сервер подтверждает подпротокол `webhooker`. Так токен не попадает в URL и
access-логи. Для отладки инструментами, которые не умеют задавать
подпротоколы, остаётся fallback:

```text
ws://127.0.0.1:8000/ws/logs?token=<token>
```

Учтите, что query-параметр может попасть в access-лог; в продакшене
предпочитайте подпротокол.

Сообщения:

- `{"type":"snapshot","entries":[...]}` — последние 100 записей при подключении;
- `{"type":"webhook","entry":{...}}` — новый запрос;
- `{"type":"cleared"}` — журнал очищен;
- `{"type":"pong"}` — ответ на текстовый `ping`.

---

## Формат записи журнала

Каждая строка `data/webhooks.jsonl` — самостоятельный JSON-объект:

```json
{
  "id": 1,
  "received_at": "2026-12-04T17:20:16.123Z",
  "ip": "203.0.113.42",
  "peer_ip": "203.0.113.42",
  "method": "POST",
  "path": "/webhook",
  "query": {"source": ["stripe"]},
  "headers": {"content-type": "application/json", "user-agent": "curl/8.0"},
  "body": "{\"event\":\"payment.succeeded\"}",
  "body_encoding": "utf-8",
  "body_size": 31,
  "body_truncated": false,
  "content_type": "application/json",
  "user_agent": "curl/8.0",
  "http_version": "1.1",
  "scheme": "http",
  "client_port": 51234,
  "response_status": 200
}
```

`body_encoding` равен `base64` для не-UTF-8 тел. Если тело превысило лимит,
`body_truncated` будет `true`, а `body_size` покажет исходный размер.

При старте последние записи подхватываются из файла, поэтому журнал не
теряется при перезапуске.

---

## Фронтенд

Два независимых экрана:

1. **`login.html`** — авторизация. Здесь же можно изменить адрес API; он
   сохраняется в `localStorage` браузера.
2. **`index.html`** — журнал:
   - таблица с временем, методом, путём, IP, размером и Content-Type;
   - клик по строке раскрывает тело, заголовки и query-параметры;
   - живое обновление по WebSocket с индикатором соединения и автопереподключением;
   - поиск (серверный), фильтр по методу, пауза с накоплением записей;
   - «Загрузить ещё», экспорт видимых записей в JSON, очистка журнала;
   - кнопки копирования endpoint, записи и JSON.

### Адрес API

По умолчанию фронтенд определяет API так:

- страница открыта по HTTP(S) → `http(s)://<тот же hostname>:8000`;
- страница открыта через `file://` → `http://127.0.0.1:8000`.

Если API находится на другом адресе, укажите его на странице входа в блоке
«Настройки подключения» или задайте в `frontend/js/config.js`:

```js
window.WEBHOOKER_CONFIG = {
  apiBase: "https://hooks.example.com"
};
```

Сохранённое в браузере значение имеет приоритет над `config.js`.

### Запуск без встроенного сервера

`frontend/` — обычные статические файлы. Можно отдать их через nginx, Caddy,
`python -m http.server` и т.п. Например:

```powershell
python -m http.server 5500 --directory frontend
```

CORS на бэкенде по умолчанию разрешён для всех Origin. Для продакшена
ограничьте его:

```powershell
--cors-origin https://hooks-ui.example.com
```

---

## Тесты

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

Покрыто: авторизация, защита API, приём любого метода, вложенные пути, тело,
query, заголовки, бинарное тело, лимит размера, поиск, пагинация, очистка,
сохранение после перезапуска, WebSocket и CORS.

---

## Безопасность и эксплуатация

- **`/webhook` открыт намеренно** — это приёмник для внешних сервисов. Не
  выставляйте порт в интернет без reverse proxy, firewall или отдельного
  секрета в пути (`/webhook/<секрет>`). Авторизация защищает только панель.
- Пароль и логин задаются в командной строке, поэтому видны в списке процессов.
  Используйте отдельного пользователя/контейнер и не запускайте с
  привилегиями администратора.
- Для HTTPS ставьте reverse proxy (Caddy/nginx). При работе за доверенным
  прокси включите `--trust-proxy`, чтобы видеть реальный IP клиента.
- CORS по умолчанию — `*`. Для продакшена ограничьте `--cors-origin`.
- В журнале могут оказаться секреты из заголовков и тел вебхуков. Ограничьте
  доступ к `data/` и панели.
- Журнал не ротируется автоматически. Настройте ротацию файла или очищайте
  его из панели. Для больших объёмов используйте внешнюю очередь/БД.
- Приложение рассчитано на **один процесс uvicorn**. Не запускайте несколько
  воркеров с одним и тем же JSONL-файлом: память и запись не синхронизируются
  между процессами.
- Токен подписан секретом. Без `--secret` секрет генерируется при старте, и
  после перезапуска нужно войти заново.

---

## Возможные проблемы

**`python` не найден или открывается Microsoft Store.** Установите Python 3.10+
или используйте существующее окружение `.venv\Scripts\python.exe`.

**`start_backend.ps1` заблокирован политикой PowerShell.**

```powershell
powershell -ExecutionPolicy Bypass -File .\start_backend.ps1 -Login admin -Password "change-me"
```

**Фронтенд пишет «Не удалось подключиться к API».** Проверьте, что бэкенд
запущен, адрес указан без завершающего `/`, порт совпадает, а CORS не
ограничивает Origin фронтенда.

**В таблице нет новых записей.** Посмотрите индикатор в шапке: `В эфире` —
WebSocket работает, `Переподключение…` — бэкенд недоступен. Проверьте
`/api/health` и консоль бэкенда.

**Не приходят вебхуки извне.** По умолчанию бэкенд слушает только
`127.0.0.1`. Запустите с `--host 0.0.0.0` и откройте порт в firewall.
