#!/usr/bin/env python3
"""Webhooker backend.

A small FastAPI service that accepts webhooks on /webhook, persists every
request to a JSONL file, prints it to the console and streams new requests to
the browser UI over a WebSocket.

Run:
    python backend/app.py --login admin --password secret
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import hmac
import json
import logging
import secrets
import sys
import time
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, fields
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from starlette.routing import Route

APP_DIR = Path(__file__).resolve().parent
PROJECT_DIR = APP_DIR.parent
DEFAULT_LOG_FILE = PROJECT_DIR / "data" / "webhooks.jsonl"
APP_VERSION = "1.0.0"

logger = logging.getLogger("webhooker")


# ---------------------------------------------------------------------------
# Settings and authentication
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class Settings:
    login: str
    password: str
    host: str = "127.0.0.1"
    port: int = 8000
    log_file: Path = DEFAULT_LOG_FILE
    max_body_bytes: int = 1_000_000
    max_memory: int = 5_000
    token_ttl: int = 86_400
    cors_origins: tuple[str, ...] = ("*",)
    secret: bytes = b""
    trust_proxy: bool = False

    def __post_init__(self) -> None:
        self.log_file = Path(self.log_file).expanduser().resolve()
        if not self.secret:
            self.secret = secrets.token_bytes(32)
        elif isinstance(self.secret, str):  # defensive, mostly for direct use
            self.secret = self.secret.encode("utf-8")


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def issue_token(settings: Settings) -> tuple[str, int]:
    """Return a signed, expiring bearer token and its lifetime in seconds."""
    issued_at = int(time.time())
    expires_in = max(60, int(settings.token_ttl))
    payload = {
        "sub": settings.login,
        "iat": issued_at,
        "exp": issued_at + expires_in,
        "nonce": secrets.token_hex(8),
    }
    encoded = _b64encode(
        json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    )
    signature = _b64encode(
        hmac.new(settings.secret, encoded.encode("ascii"), hashlib.sha256).digest()
    )
    return f"{encoded}.{signature}", expires_in


def verify_token(token: str | None, settings: Settings) -> dict[str, Any] | None:
    if not token or "." not in token:
        return None
    try:
        encoded, signature = token.rsplit(".", 1)
        expected = _b64encode(
            hmac.new(settings.secret, encoded.encode("ascii"), hashlib.sha256).digest()
        )
        if not hmac.compare_digest(signature, expected):
            return None
        payload = json.loads(_b64decode(encoded))
        if not isinstance(payload, dict):
            return None
        if payload.get("sub") != settings.login:
            return None
        if int(payload.get("exp", 0)) <= int(time.time()):
            return None
        return payload
    except (ValueError, TypeError, KeyError, json.JSONDecodeError):
        return None


def _extract_bearer(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer":
        return None
    return token.strip() or None


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# ---------------------------------------------------------------------------
# Log storage
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class LogEntry:
    id: int
    received_at: str
    ip: str
    peer_ip: str
    method: str
    path: str
    query: dict[str, list[str]]
    headers: dict[str, str]
    body: str
    body_encoding: str
    body_size: int
    body_truncated: bool
    content_type: str | None
    user_agent: str | None
    http_version: str
    scheme: str
    client_port: int | None
    response_status: int = 200

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "LogEntry":
        allowed = {item.name for item in fields(cls)}
        clean = {key: value for key, value in data.items() if key in allowed}
        clean.setdefault("ip", clean.get("peer_ip", "unknown"))
        clean.setdefault("peer_ip", clean.get("ip", "unknown"))
        clean.setdefault("query", {})
        clean.setdefault("headers", {})
        clean.setdefault("body", "")
        clean.setdefault("body_encoding", "utf-8")
        clean.setdefault("body_size", len(clean.get("body", "")))
        clean.setdefault("body_truncated", False)
        clean.setdefault("content_type", None)
        clean.setdefault("user_agent", None)
        clean.setdefault("http_version", "1.1")
        clean.setdefault("scheme", "http")
        clean.setdefault("client_port", None)
        clean.setdefault("response_status", 200)
        return cls(**clean)


class LogStore:
    """In-memory newest-first log plus an append-only JSONL file."""

    def __init__(self, path: Path, max_memory: int = 5_000) -> None:
        self.path = Path(path)
        self.max_memory = max(1, int(max_memory))
        self._entries: deque[LogEntry] = deque(maxlen=self.max_memory)
        self._lock = asyncio.Lock()
        self._next_id = 1
        self._total_received = 0
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        loaded: deque[LogEntry] = deque(maxlen=self.max_memory)
        total_lines = 0
        invalid_lines = 0
        max_id = 0
        try:
            with self.path.open("r", encoding="utf-8") as handle:
                for line_number, line in enumerate(handle, start=1):
                    line = line.strip()
                    if not line:
                        continue
                    total_lines += 1
                    try:
                        data = json.loads(line)
                        entry = LogEntry.from_dict(data)
                    except (ValueError, TypeError, KeyError, json.JSONDecodeError) as exc:
                        invalid_lines += 1
                        logger.warning("Skipping invalid log line %s in %s: %s", line_number, self.path, exc)
                        continue
                    loaded.appendleft(entry)
                    max_id = max(max_id, entry.id)
        except OSError as exc:
            logger.error("Could not read log file %s: %s", self.path, exc)
            return

        self._entries = loaded
        self._next_id = max_id + 1
        self._total_received = total_lines - invalid_lines
        if total_lines:
            logger.info(
                "Loaded %s log entries from %s (showing latest %s, skipped %s invalid)",
                self._total_received,
                self.path,
                len(self._entries),
                invalid_lines,
            )

    def _append_to_disk(self, entry: LogEntry) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(entry.to_dict(), ensure_ascii=False, separators=(",", ":"))
        with self.path.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")

    async def add(self, entry: LogEntry) -> LogEntry:
        async with self._lock:
            entry.id = self._next_id
            self._next_id += 1
            self._entries.appendleft(entry)
            self._total_received += 1
            try:
                await asyncio.to_thread(self._append_to_disk, entry)
            except OSError as exc:
                logger.error("Could not write log entry #%s to %s: %s", entry.id, self.path, exc)
            return entry

    def _matches(self, entry: LogEntry, search: str, method: str) -> bool:
        if method and entry.method.upper() != method:
            return False
        if not search:
            return True
        needle = search.casefold()
        parts = [
            entry.ip,
            entry.peer_ip,
            entry.method,
            entry.path,
            entry.user_agent or "",
            entry.content_type or "",
            entry.body[:100_000],
            json.dumps(entry.query, ensure_ascii=False),
            json.dumps(entry.headers, ensure_ascii=False),
        ]
        return any(needle in part.casefold() for part in parts)

    def query(
        self,
        *,
        search: str = "",
        method: str = "",
        limit: int = 200,
        offset: int = 0,
    ) -> tuple[list[LogEntry], int]:
        matched: list[LogEntry] = []
        for entry in self._entries:
            if self._matches(entry, search, method):
                matched.append(entry)
        total = len(matched)
        return matched[offset : offset + limit], total

    def latest(self, limit: int = 100) -> list[LogEntry]:
        return list(self._entries)[:limit]

    async def clear(self) -> int:
        async with self._lock:
            removed = self._total_received
            self._entries.clear()
            self._next_id = 1
            self._total_received = 0
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                await asyncio.to_thread(self.path.write_text, "", encoding="utf-8")
            except OSError as exc:
                logger.error("Could not clear log file %s: %s", self.path, exc)
            return removed

    @property
    def total(self) -> int:
        return self._total_received

    @property
    def loaded(self) -> int:
        return len(self._entries)


# ---------------------------------------------------------------------------
# WebSocket connections
# ---------------------------------------------------------------------------


class ConnectionManager:
    def __init__(self) -> None:
        self._connections: set[WebSocket] = set()
        self._lock = asyncio.Lock()
        self._send_lock = asyncio.Lock()

    @property
    def count(self) -> int:
        return len(self._connections)

    async def connect(self, websocket: WebSocket, subprotocol: str | None = None) -> None:
        await websocket.accept(subprotocol=subprotocol)
        async with self._lock:
            self._connections.add(websocket)

    async def disconnect(self, websocket: WebSocket) -> None:
        async with self._lock:
            self._connections.discard(websocket)

    async def broadcast(self, payload: dict[str, Any]) -> None:
        async with self._send_lock:
            async with self._lock:
                targets = list(self._connections)
            if not targets:
                return
            results = await asyncio.gather(
                *(connection.send_json(payload) for connection in targets),
                return_exceptions=True,
            )
            dead = [
                connection
                for connection, result in zip(targets, results)
                if isinstance(result, Exception)
            ]
            if dead:
                async with self._lock:
                    for connection in dead:
                        self._connections.discard(connection)

    async def close_all(self) -> None:
        async with self._lock:
            targets = list(self._connections)
            self._connections.clear()
        for connection in targets:
            try:
                await connection.close(code=status.WS_1001_GOING_AWAY)
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Request helpers
# ---------------------------------------------------------------------------


def _is_textual(content_type: str | None) -> bool:
    if not content_type:
        return False
    media_type = content_type.split(";", 1)[0].strip().lower()
    return (
        media_type.startswith("text/")
        or media_type in {
            "application/json",
            "application/xml",
            "application/javascript",
            "application/x-javascript",
            "application/graphql",
            "application/x-www-form-urlencoded",
            "application/sql",
            "application/yaml",
            "application/x-yaml",
        }
        or media_type.endswith("+json")
        or media_type.endswith("+xml")
    )


def _decode_body(raw: bytes, content_type: str | None, limit: int) -> tuple[str, str, bool]:
    stored = raw[:limit]
    truncated = len(raw) > limit
    try:
        return stored.decode("utf-8"), "utf-8", truncated
    except UnicodeDecodeError:
        if _is_textual(content_type):
            return stored.decode("utf-8", errors="replace"), "utf-8", truncated
        return base64.b64encode(stored).decode("ascii"), "base64", truncated


def _client_ips(request: Request, trust_proxy: bool) -> tuple[str, str]:
    peer_ip = request.client.host if request.client else "unknown"
    ip = peer_ip
    if trust_proxy:
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            first = forwarded.split(",", 1)[0].strip()
            if first:
                ip = first
        elif request.headers.get("x-real-ip"):
            ip = request.headers["x-real-ip"].strip()
    return ip, peer_ip


def _header_dict(request: Request) -> dict[str, str]:
    # Starlette normalizes header names to lowercase, which is what the UI shows.
    return {key: value for key, value in request.headers.items()}


def _console_preview(value: str, limit: int = 4_000) -> str:
    if len(value) <= limit:
        return value
    return value[:limit] + f"… [обрезано, всего {len(value)} символов]"


# ---------------------------------------------------------------------------
# Pydantic models
# ---------------------------------------------------------------------------


class LoginRequest(BaseModel):
    login: str = Field(min_length=1, max_length=256)
    password: str = Field(min_length=1, max_length=1024)


class AnyMethodRoute(Route):
    """A Starlette route that matches every HTTP method.

    Starlette's Route defaults a function endpoint to GET when methods is
    omitted, so the constructor is called with a placeholder and then the
    method filter is removed explicitly.
    """

    def __init__(self, path: str, endpoint: Any) -> None:
        super().__init__(path, endpoint=endpoint, methods=["GET"], include_in_schema=False)
        self.methods = None


# ---------------------------------------------------------------------------
# Application factory
# ---------------------------------------------------------------------------


def create_app(settings: Settings) -> FastAPI:
    store = LogStore(settings.log_file, settings.max_memory)
    manager = ConnectionManager()
    started_monotonic = time.monotonic()
    started_at = _utc_now()

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        logger.info("Webhooker %s listening on http://%s:%s", APP_VERSION, settings.host, settings.port)
        logger.info("Webhook endpoint: /webhook | Log file: %s", settings.log_file)
        yield
        await manager.close_all()
        logger.info("Webhooker stopped")

    app = FastAPI(
        title="Webhooker",
        description="Принимает любые вебхуки и отдаёт журнал в отдельный веб-интерфейс.",
        version=APP_VERSION,
        docs_url="/docs",
        redoc_url=None,
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.store = store

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.cors_origins),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Webhook-Id"],
        max_age=86_400,
    )

    async def require_auth(request: Request) -> str:
        token = _extract_bearer(request)
        payload = verify_token(token, settings)
        if payload is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Требуется авторизация",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return str(payload.get("sub", settings.login))

    @app.get("/", tags=["service"])
    async def service_info() -> dict[str, Any]:
        return {
            "name": "Webhooker",
            "version": APP_VERSION,
            "webhook": "/webhook",
            "health": "/api/health",
            "login": "/api/login",
            "logs": "/api/logs",
            "websocket": "/ws/logs",
            "docs": "/docs",
        }

    @app.get("/api/health", tags=["service"])
    async def health() -> dict[str, Any]:
        return {"status": "ok", "time": _utc_now(), "version": APP_VERSION}

    @app.post("/api/login", tags=["auth"])
    async def login(payload: LoginRequest, request: Request) -> dict[str, Any]:
        login_ok = hmac.compare_digest(payload.login.encode("utf-8"), settings.login.encode("utf-8"))
        password_ok = hmac.compare_digest(payload.password.encode("utf-8"), settings.password.encode("utf-8"))
        if not (login_ok and password_ok):
            peer = request.client.host if request.client else "unknown"
            logger.warning("Failed login attempt for %r from %s", payload.login, peer)
            await asyncio.sleep(0.4)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Неверный логин или пароль",
            )
        token, expires_in = issue_token(settings)
        logger.info("User %r logged in from %s", settings.login, request.client.host if request.client else "unknown")
        return {
            "token": token,
            "token_type": "bearer",
            "expires_in": expires_in,
            "expires_at": datetime.fromtimestamp(time.time() + expires_in, tz=timezone.utc)
            .isoformat(timespec="seconds")
            .replace("+00:00", "Z"),
            "login": settings.login,
        }

    @app.get("/api/me", tags=["auth"])
    async def me(user: str = Depends(require_auth)) -> dict[str, str]:
        return {"login": user}

    @app.get("/api/logs", tags=["logs"])
    async def list_logs(
        q: str | None = Query(default=None, max_length=500, description="Поиск по всем полям"),
        method: str | None = Query(default=None, max_length=32, description="HTTP-метод"),
        limit: int = Query(default=200, ge=1, le=1000),
        offset: int = Query(default=0, ge=0),
        _user: str = Depends(require_auth),
    ) -> dict[str, Any]:
        clean_query = (q or "").strip()
        clean_method = (method or "").strip().upper()
        entries, total = store.query(
            search=clean_query,
            method=clean_method,
            limit=limit,
            offset=offset,
        )
        return {
            "entries": [entry.to_dict() for entry in entries],
            "total": total,
            "all_total": store.total,
            "loaded": store.loaded,
            "limit": limit,
            "offset": offset,
            "has_more": offset + len(entries) < total,
            "server_time": _utc_now(),
        }

    @app.delete("/api/logs", tags=["logs"])
    async def clear_logs(_user: str = Depends(require_auth)) -> dict[str, Any]:
        removed = await store.clear()
        await manager.broadcast({"type": "cleared", "server_time": _utc_now()})
        logger.info("Log journal cleared (%s entries removed)", removed)
        return {"ok": True, "removed": removed}

    @app.get("/api/stats", tags=["logs"])
    async def stats(_user: str = Depends(require_auth)) -> dict[str, Any]:
        return {
            "total": store.total,
            "loaded": store.loaded,
            "max_memory": store.max_memory,
            "websocket_clients": manager.count,
            "log_file": str(store.path),
            "started_at": started_at,
            "uptime_seconds": int(time.monotonic() - started_monotonic),
            "max_body_bytes": settings.max_body_bytes,
            "version": APP_VERSION,
        }

    @app.websocket("/ws/logs")
    async def websocket_logs(websocket: WebSocket) -> None:
        # Browsers cannot set an Authorization header on a WebSocket. The UI
        # passes the bearer token as a Sec-WebSocket-Protocol value, which
        # keeps it out of access-log URLs. ?token= remains available for tools.
        token = websocket.query_params.get("token")
        requested_protocols = [
            part.strip()
            for part in websocket.headers.get("sec-websocket-protocol", "").split(",")
            if part.strip()
        ]
        selected_subprotocol = None
        for protocol in requested_protocols:
            if protocol == "webhooker":
                selected_subprotocol = "webhooker"
            elif protocol.startswith("bearer.") and not token:
                token = protocol[len("bearer.") :]

        if verify_token(token, settings) is None:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION, reason="Unauthorized")
            return
        await manager.connect(websocket, subprotocol=selected_subprotocol)
        try:
            await websocket.send_json(
                {
                    "type": "snapshot",
                    "entries": [entry.to_dict() for entry in store.latest(100)],
                    "server_time": _utc_now(),
                }
            )
            while True:
                message = await websocket.receive_text()
                if message == "ping":
                    await websocket.send_json({"type": "pong", "server_time": _utc_now()})
        except WebSocketDisconnect:
            pass
        except RuntimeError:
            # The client can disappear between a broadcast and receive().
            pass
        finally:
            await manager.disconnect(websocket)

    # The webhook route intentionally has no method restriction. Starlette
    # treats methods=None as "any HTTP method".
    async def webhook(request: Request) -> Response:
        raw_body = await request.body()
        content_type = request.headers.get("content-type")
        ip, peer_ip = _client_ips(request, settings.trust_proxy)
        query: dict[str, list[str]] = {}
        for key, value in request.query_params.multi_items():
            query.setdefault(key, []).append(value)

        body, body_encoding, body_truncated = _decode_body(
            raw_body, content_type, settings.max_body_bytes
        )
        client_port = request.client.port if request.client else None
        entry = LogEntry(
            id=0,
            received_at=_utc_now(),
            ip=ip,
            peer_ip=peer_ip,
            method=request.method,
            path=request.url.path,
            query=query,
            headers=_header_dict(request),
            body=body,
            body_encoding=body_encoding,
            body_size=len(raw_body),
            body_truncated=body_truncated,
            content_type=content_type,
            user_agent=request.headers.get("user-agent"),
            http_version=request.scope.get("http_version", "1.1"),
            scheme=request.url.scheme,
            client_port=client_port,
        )
        entry = await store.add(entry)

        logger.info(
            "WEBHOOK #%s | %s %s%s | ip=%s | body=%s bytes%s | headers=%s | body=%s",
            entry.id,
            entry.method,
            entry.path,
            f"?{request.url.query}" if request.url.query else "",
            entry.ip,
            entry.body_size,
            " (truncated)" if entry.body_truncated else "",
            json.dumps(entry.headers, ensure_ascii=False),
            _console_preview(body),
        )

        await manager.broadcast({"type": "webhook", "entry": entry.to_dict()})

        headers = {"X-Webhook-Id": str(entry.id), "Cache-Control": "no-store"}
        if request.method == "HEAD":
            return Response(status_code=status.HTTP_200_OK, headers=headers)
        return JSONResponse(
            {"ok": True, "id": entry.id, "received_at": entry.received_at},
            headers=headers,
        )

    # Register after FastAPI's own routes so /docs, /api/* keep winning.
    app.router.routes.append(AnyMethodRoute("/webhook", endpoint=webhook))
    app.router.routes.append(AnyMethodRoute("/webhook/{rest:path}", endpoint=webhook))

    return app


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="webhooker",
        description="FastAPI-приёмник вебхуков с отдельным веб-интерфейсом.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--login", required=True, help="Логин для входа во фронтенд")
    parser.add_argument("--password", required=True, help="Пароль для входа во фронтенд")
    parser.add_argument("--host", default="127.0.0.1", help="Адрес, на котором слушает бэкенд")
    parser.add_argument("--port", type=int, default=8000, help="Порт бэкенда")
    parser.add_argument(
        "--log-file",
        default=str(DEFAULT_LOG_FILE),
        help="Путь к JSONL-файлу журнала",
    )
    parser.add_argument(
        "--max-body-bytes",
        type=int,
        default=1_000_000,
        help="Максимальный размер сохраняемой части тела запроса",
    )
    parser.add_argument(
        "--max-memory",
        type=int,
        default=5_000,
        help="Сколько последних записей держать в памяти",
    )
    parser.add_argument(
        "--token-ttl",
        type=int,
        default=86_400,
        help="Время жизни токена авторизации в секундах",
    )
    parser.add_argument(
        "--cors-origin",
        action="append",
        default=None,
        help="Разрешённый Origin фронтенда (можно указать несколько раз)",
    )
    parser.add_argument(
        "--trust-proxy",
        action="store_true",
        help="Брать IP из X-Forwarded-For / X-Real-IP (только за доверенным прокси)",
    )
    parser.add_argument(
        "--secret",
        default=None,
        help="Секрет для подписи токенов (иначе генерируется при старте)",
    )
    parser.add_argument(
        "--log-level",
        default="info",
        choices=["critical", "error", "warning", "info", "debug"],
        help="Уровень логирования uvicorn",
    )
    return parser


def _configure_utf8_stdio() -> None:
    """Keep Russian CLI/log messages readable on Windows consoles."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass


def main(argv: Iterable[str] | None = None) -> int:
    _configure_utf8_stdio()
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)

    if not args.login.strip():
        parser.error("--login не может быть пустым")
    if not args.password:
        parser.error("--password не может быть пустым")
    if not (1 <= args.port <= 65535):
        parser.error("--port должен быть в диапазоне 1..65535")
    if args.max_body_bytes < 1:
        parser.error("--max-body-bytes должен быть больше 0")
    if args.max_memory < 1:
        parser.error("--max-memory должен быть больше 0")
    if args.token_ttl < 60:
        parser.error("--token-ttl должен быть не меньше 60 секунд")

    origins = tuple(args.cors_origin) if args.cors_origin else ("*",)
    settings = Settings(
        login=args.login,
        password=args.password,
        host=args.host,
        port=args.port,
        log_file=Path(args.log_file),
        max_body_bytes=args.max_body_bytes,
        max_memory=args.max_memory,
        token_ttl=args.token_ttl,
        cors_origins=origins,
        secret=(args.secret.encode("utf-8") if args.secret else b""),
        trust_proxy=args.trust_proxy,
    )

    logging.basicConfig(
        level=getattr(logging, args.log_level.upper(), logging.INFO),
        format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
        datefmt="%H:%M:%S",
        force=True,
    )
    logger.setLevel(logging.INFO)
    app = create_app(settings)

    logger.info("=" * 78)
    logger.info("Webhooker %s", APP_VERSION)
    logger.info("Backend:  http://%s:%s", settings.host, settings.port)
    logger.info("Webhook:  http://%s:%s/webhook", settings.host, settings.port)
    logger.info("Frontend запускается отдельно (см. README.md)")
    logger.info("=" * 78)

    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_level=args.log_level,
        access_log=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
