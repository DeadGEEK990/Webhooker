#!/usr/bin/env python3
"""Static file server for the Webhooker frontend.

The frontend is intentionally a separate process from the API:
    python frontend/serve.py --port 5500

It only uses the standard library. For production, any static web server
(nginx, Caddy, GitHub Pages, S3, ...) can host the same files.
"""

from __future__ import annotations

import argparse
import functools
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

FRONTEND_DIR = Path(__file__).resolve().parent


class FrontendHandler(SimpleHTTPRequestHandler):
    """SimpleHTTPRequestHandler with no-cache headers during development."""

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"[frontend] {self.address_string()} - {fmt % args}", flush=True)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass

    parser = argparse.ArgumentParser(
        description="Отдаёт статические файлы Webhooker (HTML/CSS/JS).",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Адрес, на котором слушает фронтенд")
    parser.add_argument("--port", type=int, default=5500, help="Порт фронтенда")
    parser.add_argument(
        "--directory",
        default=str(FRONTEND_DIR),
        help="Каталог со статическими файлами",
    )
    args = parser.parse_args()

    directory = Path(args.directory).expanduser().resolve()
    if not (directory / "index.html").is_file():
        parser.error(f"В каталоге {directory} нет index.html")
    if not (1 <= args.port <= 65535):
        parser.error("--port должен быть в диапазоне 1..65535")

    handler = functools.partial(FrontendHandler, directory=str(directory))
    try:
        server = ThreadingHTTPServer((args.host, args.port), handler)
    except OSError as exc:
        print(f"Не удалось запустить фронтенд на {args.host}:{args.port}: {exc}", file=sys.stderr)
        return 1

    print(f"Webhooker frontend: http://{args.host}:{args.port}/login.html", flush=True)
    print(f"Каталог: {directory}", flush=True)
    print("Остановка: Ctrl+C", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nОстановлено", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
