#!/usr/bin/env bash

# Значения по умолчанию
LISTEN_HOST="127.0.0.1"
PORT="8000"
LOG_FILE=""
LOGIN=""
PASSWORD=""

# Разбор аргументов командной строки
while [[ "$#" -gt 0 ]]; do
    case $1 in
        -Login|--login) LOGIN="$2"; shift ;;
        -Password|--password) PASSWORD="$2"; shift ;;
        -ListenHost|--host) LISTEN_HOST="$2"; shift ;;
        -Port|--port) PORT="$2"; shift ;;
        -LogFile|--log-file) LOG_FILE="$2"; shift ;;
        *) echo "Неизвестный параметр: $1"; exit 1 ;;
    esac
    shift
done

# Проверка обязательных параметров
if [[ -z "$LOGIN" || -z "$PASSWORD" ]]; then
    echo "Ошибка: Логин и пароль обязательны."
    echo "Использование: $0 --login <login> --password <password> [--port <port>] [--host <host>] [--log-file <file>]"
    exit 1
fi

# Настройка путей
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_PYTHON="$ROOT/.venv/bin/python"

# Выбор Python (из venv или системный)
if [[ -f "$VENV_PYTHON" ]]; then
    PYTHON="$VENV_PYTHON"
else
    PYTHON="python3"
fi

# Сбор аргументов для Python
ARGS=(
    "$ROOT/backend/app.py"
    "--login" "$LOGIN"
    "--password" "$PASSWORD"
    "--host" "$LISTEN_HOST"
    "--port" "$PORT"
)

if [[ -n "$LOG_FILE" ]]; then
    ARGS+=("--log-file" "$LOG_FILE")
fi

# Запуск
echo -e "\e[36mStarting Webhooker backend on http://${LISTEN_HOST}:${PORT}\e[0m"
"$PYTHON" "${ARGS[@]}"
exit $?