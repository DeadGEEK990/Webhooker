r"""Backend tests for Webhooker.

Run from the project root:
    .\.venv\Scripts\python.exe -m pytest -q
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.app import DEFAULT_LOG_FILE, Settings, create_app


def make_settings(tmp_path: Path, **overrides: object) -> Settings:
    values: dict[str, object] = {
        "login": "admin",
        "password": "correct horse battery staple",
        "log_file": tmp_path / "webhooks.jsonl",
        "secret": b"test-secret-key",
        "cors_origins": ("http://localhost:5500",),
    }
    values.update(overrides)
    return Settings(**values)  # type: ignore[arg-type]


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return make_settings(tmp_path)


@pytest.fixture
def client(settings: Settings):
    with TestClient(create_app(settings)) as test_client:
        yield test_client


@pytest.fixture
def auth(client: TestClient) -> dict[str, str]:
    response = client.post(
        "/api/login",
        json={"login": "admin", "password": "correct horse battery staple"},
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


def test_service_info_and_health(client: TestClient) -> None:
    info = client.get("/")
    assert info.status_code == 200
    assert info.json()["webhook"] == "/webhook"

    health = client.get("/api/health")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"


def test_login_success_and_failure(client: TestClient) -> None:
    wrong = client.post("/api/login", json={"login": "admin", "password": "wrong"})
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "Неверный логин или пароль"

    right = client.post(
        "/api/login",
        json={"login": "admin", "password": "correct horse battery staple"},
    )
    assert right.status_code == 200
    data = right.json()
    assert data["token_type"] == "bearer"
    assert data["expires_in"] >= 60
    assert data["token"]
    assert data["login"] == "admin"

    me = client.get("/api/me", headers={"Authorization": f"Bearer {data['token']}"})
    assert me.status_code == 200
    assert me.json() == {"login": "admin"}


def test_protected_endpoints_require_token(client: TestClient) -> None:
    for path in ("/api/logs", "/api/stats"):
        response = client.get(path)
        assert response.status_code == 401
        assert response.headers.get("www-authenticate") == "Bearer"

    response = client.get("/api/logs", headers={"Authorization": "Bearer nonsense"})
    assert response.status_code == 401


def test_webhook_captures_request_details(
    client: TestClient, auth: dict[str, str]
) -> None:
    response = client.post(
        "/webhook?source=stripe&tag=a&tag=b",
        content=b'{"event": "payment_intent.succeeded"}',
        headers={
            "Content-Type": "application/json",
            "X-Custom-Header": "hello",
            "User-Agent": "pytest-agent/1.0",
        },
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["id"] == 1
    assert response.headers["x-webhook-id"] == "1"

    logs = client.get("/api/logs", headers=auth)
    assert logs.status_code == 200
    data = logs.json()
    assert data["total"] == 1
    assert data["all_total"] == 1
    assert data["has_more"] is False

    entry = data["entries"][0]
    assert entry["id"] == 1
    assert entry["method"] == "POST"
    assert entry["path"] == "/webhook"
    assert entry["query"] == {"source": ["stripe"], "tag": ["a", "b"]}
    assert entry["body"] == '{"event": "payment_intent.succeeded"}'
    assert entry["body_encoding"] == "utf-8"
    assert entry["body_size"] == len(b'{"event": "payment_intent.succeeded"}')
    assert entry["content_type"] == "application/json"
    assert entry["headers"]["x-custom-header"] == "hello"
    assert entry["headers"]["user-agent"] == "pytest-agent/1.0"
    assert entry["user_agent"] == "pytest-agent/1.0"
    assert entry["ip"] == "testclient"
    assert entry["peer_ip"] == "testclient"
    assert entry["response_status"] == 200
    assert entry["received_at"].endswith("Z")


def test_accepts_any_method_and_nested_webhook_paths(
    client: TestClient, auth: dict[str, str]
) -> None:
    response = client.request("PROPFIND", "/webhook/providers/github?x=1")
    assert response.status_code == 200

    get_response = client.get("/webhook")
    assert get_response.status_code == 200

    head_response = client.head("/webhook")
    assert head_response.status_code == 200
    assert head_response.content == b""

    logs = client.get("/api/logs", headers=auth).json()
    assert logs["total"] == 3
    by_method = {entry["method"]: entry for entry in logs["entries"]}
    assert by_method["PROPFIND"]["path"] == "/webhook/providers/github"
    assert by_method["PROPFIND"]["query"] == {"x": ["1"]}
    assert by_method["GET"]["path"] == "/webhook"
    assert by_method["HEAD"]["path"] == "/webhook"


def test_binary_body_is_stored_as_base64(
    client: TestClient, auth: dict[str, str]
) -> None:
    raw = b"\x00\x01\xffPNG"
    response = client.post(
        "/webhook",
        content=raw,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert response.status_code == 200

    entry = client.get("/api/logs", headers=auth).json()["entries"][0]
    assert entry["body_encoding"] == "base64"
    assert base64.b64decode(entry["body"]) == raw
    assert entry["body_size"] == len(raw)
    assert entry["body_truncated"] is False


def test_body_is_truncated_at_configured_limit(tmp_path: Path) -> None:
    settings = make_settings(tmp_path, max_body_bytes=16, log_file=tmp_path / "truncated.jsonl")
    with TestClient(create_app(settings)) as client:
        response = client.post(
            "/webhook",
            content=b"0123456789abcdefghij",
            headers={"Content-Type": "text/plain"},
        )
        assert response.status_code == 200
        token = client.post(
            "/api/login",
            json={"login": "admin", "password": "correct horse battery staple"},
        ).json()["token"]
        entry = client.get(
            "/api/logs", headers={"Authorization": f"Bearer {token}"}
        ).json()["entries"][0]
        assert entry["body"] == "0123456789abcdef"
        assert entry["body_size"] == 20
        assert entry["body_truncated"] is True


def test_search_filter_and_pagination(
    client: TestClient, auth: dict[str, str]
) -> None:
    client.post("/webhook/github", json={"event": "push", "repo": "alpha"})
    client.post("/webhook/stripe", json={"event": "invoice.paid", "customer": "beta"})
    client.put("/webhook/github", json={"event": "release", "repo": "gamma"})

    all_logs = client.get("/api/logs?limit=2", headers=auth).json()
    assert all_logs["total"] == 3
    assert all_logs["has_more"] is True
    assert len(all_logs["entries"]) == 2
    assert all_logs["entries"][0]["method"] == "PUT"

    page_two = client.get("/api/logs?limit=2&offset=2", headers=auth).json()
    assert page_two["total"] == 3
    assert page_two["has_more"] is False
    assert len(page_two["entries"]) == 1

    by_method = client.get("/api/logs?method=POST", headers=auth).json()
    assert by_method["total"] == 2
    assert all(entry["method"] == "POST" for entry in by_method["entries"])

    by_search = client.get("/api/logs?q=github", headers=auth).json()
    assert by_search["total"] == 2
    assert all("github" in entry["path"] for entry in by_search["entries"])

    by_body = client.get("/api/logs?q=invoice.paid", headers=auth).json()
    assert by_body["total"] == 1
    assert by_body["entries"][0]["path"] == "/webhook/stripe"


def test_clear_logs(client: TestClient, auth: dict[str, str], settings: Settings) -> None:
    client.post("/webhook", json={"a": 1})
    assert client.get("/api/logs", headers=auth).json()["total"] == 1

    cleared = client.delete("/api/logs", headers=auth)
    assert cleared.status_code == 200
    assert cleared.json() == {"ok": True, "removed": 1}

    logs = client.get("/api/logs", headers=auth).json()
    assert logs["total"] == 0
    assert logs["entries"] == []
    assert settings.log_file.read_text(encoding="utf-8") == ""

    client.post("/webhook", json={"b": 2})
    entry = client.get("/api/logs", headers=auth).json()["entries"][0]
    assert entry["id"] == 1


def test_logs_survive_restart(tmp_path: Path) -> None:
    settings = make_settings(tmp_path)
    with TestClient(create_app(settings)) as first:
        first.post("/webhook", json={"persisted": True})
        token = first.post(
            "/api/login",
            json={"login": "admin", "password": "correct horse battery staple"},
        ).json()["token"]
        assert token

    with TestClient(create_app(settings)) as second:
        token = second.post(
            "/api/login",
            json={"login": "admin", "password": "correct horse battery staple"},
        ).json()["token"]
        logs = second.get(
            "/api/logs", headers={"Authorization": f"Bearer {token}"}
        ).json()
        assert logs["total"] == 1
        assert logs["entries"][0]["body"] == '{"persisted":true}'
        assert logs["entries"][0]["id"] == 1


def test_websocket_receives_live_entries(
    client: TestClient, auth: dict[str, str]
) -> None:
    token = auth["Authorization"].split(" ", 1)[1]
    with client.websocket_connect(
        "/ws/logs",
        subprotocols=["webhooker", "bearer." + token],
    ) as websocket:
        assert websocket.accepted_subprotocol == "webhooker"
        snapshot = websocket.receive_json()
        assert snapshot["type"] == "snapshot"
        assert snapshot["entries"] == []

        response = client.post("/webhook", json={"live": True})
        assert response.status_code == 200
        message = websocket.receive_json()
        assert message["type"] == "webhook"
        assert message["entry"]["body"] == '{"live":true}'

        websocket.send_text("ping")
        pong = websocket.receive_json()
        assert pong["type"] == "pong"


def test_websocket_accepts_query_token_fallback(
    client: TestClient, auth: dict[str, str]
) -> None:
    token = auth["Authorization"].split(" ", 1)[1]
    with client.websocket_connect(f"/ws/logs?token={token}") as websocket:
        snapshot = websocket.receive_json()
        assert snapshot["type"] == "snapshot"


def test_websocket_rejects_invalid_token(client: TestClient) -> None:
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/logs?token=bad"):
            pass
    assert exc_info.value.code == 1008


def test_cors_preflight(client: TestClient) -> None:
    response = client.options(
        "/api/logs",
        headers={
            "Origin": "http://localhost:5500",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "authorization",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:5500"
    assert "authorization" in response.headers["access-control-allow-headers"].lower()


def test_default_log_file_constant_is_inside_project() -> None:
    assert DEFAULT_LOG_FILE.name == "webhooks.jsonl"
    assert DEFAULT_LOG_FILE.parent.name == "data"
