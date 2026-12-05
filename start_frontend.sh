#!/usr/bin/env bash

# Значения по умолчанию
LISTEN_HOST="127.0.0.1"
PORT="5500"

# Разбор аргументов командной строки
while [[ "$#" -gt 0 ]]; do
    case $1 in
        -ListenHost|--host) LISTEN_HOST="$2"; shift ;;
        -Port|--port) PORT="$2"; shift ;;
        *) echo "Неизвестный параметр: $1"; exit 1 ;;
    esac
    shift
done

# Настройка путей
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_PYTHON="$ROOT/.venv/bin/python"

# Выбор Python (из venv или системный)
if [[ -f "$VENV_PYTHON" ]]; then
    PYTHON="$VENV_PYTHON"
else
    PYTHON="python3"
fi

# Запуск
echo -e "\e[36mStarting Webhooker frontend on http://${LISTEN_HOST}:${PORT}/login.html\e[0m"
"$PYTHON" "$ROOT/frontend/serve.py" --host "$LISTEN_HOST" --port "$PORT"
exit $?