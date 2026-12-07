#!/usr/bin/env bash
#
# deploy.sh — разворачивает и запускает Webhooker (бэкенд + фронтенд) на Linux.
#
# Использование:
#   ./deploy.sh --login LOGIN --password PASS [--host HOST] [--port PORT]
#               [--frontend-host HOST] [--frontend-port PORT] [--skip-install]
#
# Пример:
#   ./deploy.sh --login admin --password "change-me" --host 0.0.0.0 --port 8000

set -euo pipefail

# ---------- значения по умолчанию ----------
LOGIN=""
PASSWORD=""
LISTEN_HOST="127.0.0.1"
PORT="8000"
FRONTEND_HOST="127.0.0.1"
FRONTEND_PORT="5500"
SKIP_INSTALL="no"

# ---------- разбор аргументов ----------
while [[ "$#" -gt 0 ]]; do
    case $1 in
        -Login|--login) LOGIN="$2"; shift ;;
        -Password|--password) PASSWORD="$2"; shift ;;
        -ListenHost|--host) LISTEN_HOST="$2"; shift ;;
        -Port|--port) PORT="$2"; shift ;;
        -FrontendHost|--frontend-host) FRONTEND_HOST="$2"; shift ;;
        -FrontendPort|--frontend-port) FRONTEND_PORT="$2"; shift ;;
        -SkipInstall|--skip-install) SKIP_INSTALL="yes" ;;
        -h|--help)
            echo "Использование: $0 --login LOGIN --password PASS [--host HOST] [--port PORT] [--frontend-host HOST] [--frontend-port PORT] [--skip-install]"
            exit 0 ;;
        *) echo "Неизвестный параметр: $1"; exit 1 ;;
    esac
    shift
done

if [[ -z "$LOGIN" || -z "$PASSWORD" ]]; then
    echo "Ошибка: --login и --password обязательны."
    echo "Пример: $0 --login admin --password 'change-me'"
    exit 1
fi

# ---------- пути ----------
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"
VENV_PYTHON="$ROOT/.venv/bin/python"
BACKEND_PY="$ROOT/backend/app.py"
FRONTEND_PY="$ROOT/frontend/serve.py"
LOG_DIR="$ROOT/logs"
PID_DIR="$ROOT/run"
BACKEND_LOG="$LOG_DIR/backend.log"
FRONTEND_LOG="$LOG_DIR/frontend.log"
BACKEND_PID="$PID_DIR/backend.pid"
FRONTEND_PID="$PID_DIR/frontend.pid"

mkdir -p "$LOG_DIR" "$PID_DIR"

echo -e "\e[36m== Webhooker deploy ==\e[0m"
echo "Корень проекта: $ROOT"

# ---------- 1. проверка Python ----------
if ! command -v python3 >/dev/null 2>&1; then
    echo -e "\e[31mОшибка: python3 не найден. Установите Python 3.10+.\e[0m"
    echo "Debian/Ubuntu: sudo apt install -y python3 python3-venv python3-pip"
    echo "Fedora:        sudo dnf install -y python3 python3-pip"
    echo "Arch:          sudo pacman -S --needed python python-pip"
    exit 1
fi
echo "Python: $(python3 --version)"

# ---------- 2. виртуальное окружение и зависимости ----------
if [[ ! -f "$VENV_PYTHON" ]]; then
    echo "Создаю виртуальное окружение .venv..."
    python3 -m venv .venv
fi

if [[ "$SKIP_INSTALL" != "yes" ]]; then
    echo "Устанавливаю зависимости..."
    "$VENV_PYTHON" -m pip install --upgrade pip >/dev/null
    "$VENV_PYTHON" -m pip install -r requirements.txt
else
    echo "Пропускаю установку зависимостей (--skip-install)."
fi

# ---------- 3. проверка наличия файлов ----------
for f in "$BACKEND_PY" "$FRONTEND_PY"; do
    if [[ ! -f "$f" ]]; then
        echo -e "\e[31mОшибка: не найден файл $f\e[0m"
        exit 1
    fi
done

# ---------- 4. остановка предыдущих процессов ----------
stop_by_pidfile() {
    local pidfile="$1" name="$2"
    if [[ -f "$pidfile" ]]; then
        local pid
        pid="$(cat "$pidfile" 2>/dev/null || true)"
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            echo "Останавливаю предыдущий $name (PID $pid)..."
            kill "$pid" 2>/dev/null || true
            sleep 1
            if kill -0 "$pid" 2>/dev/null; then
                kill -9 "$pid" 2>/dev/null || true
            fi
        fi
        rm -f "$pidfile"
    fi
}
stop_by_pidfile "$BACKEND_PID" "бэкенд"
stop_by_pidfile "$FRONTEND_PID" "фронтенд"

# ---------- 5. запуск бэкенда ----------
echo "Запускаю бэкенд на http://${LISTEN_HOST}:${PORT} ..."
nohup "$VENV_PYTHON" "$BACKEND_PY" \
    --login "$LOGIN" \
    --password "$PASSWORD" \
    --host "$LISTEN_HOST" \
    --port "$PORT" \
    >"$BACKEND_LOG" 2>&1 &
echo $! >"$BACKEND_PID"

# ---------- 6. запуск фронтенда ----------
echo "Запускаю фронтенд на http://${FRONTEND_HOST}:${FRONTEND_PORT} ..."
nohup "$VENV_PYTHON" "$FRONTEND_PY" \
    --host "$FRONTEND_HOST" \
    --port "$FRONTEND_PORT" \
    >"$FRONTEND_LOG" 2>&1 &
echo $! >"$FRONTEND_PID"

# ---------- 7. проверка, что процессы живы ----------
sleep 2
check_alive() {
    local pidfile="$1" name="$2" logfile="$3" url="$4"
    local pid
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        echo -e "\e[32m✔ $name запущен (PID $pid) — $url\e[0m"
    else
        echo -e "\e[31m✘ $name не запустился. Смотрите лог: $logfile\e[0m"
        tail -n 30 "$logfile" || true
    fi
}
check_alive "$BACKEND_PID" "Бэкенд" "$BACKEND_LOG" "http://${LISTEN_HOST}:${PORT}/webhook"
check_alive "$FRONTEND_PID" "Фронтенд" "$FRONTEND_LOG" "http://${FRONTEND_HOST}:${FRONTEND_PORT}/login.html"

echo
echo "Готово."
echo "  Панель:   http://${FRONTEND_HOST}:${FRONTEND_PORT}/login.html"
echo "  Вебхук:   http://${LISTEN_HOST}:${PORT}/webhook"
echo "  Логи:     $LOG_DIR/backend.log, $LOG_DIR/frontend.log"
echo "  PID:      $PID_DIR/backend.pid, $PID_DIR/frontend.pid"
echo
echo "Остановить: kill \$(cat run/backend.pid) \$(cat run/frontend.pid)"