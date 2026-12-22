import asyncio
import importlib
from unittest.mock import AsyncMock, Mock
from urllib.parse import urlparse, parse_qs

import httpx
import pytest
import twitch


@pytest.fixture
def panel(monkeypatch):
    import tempfile

    temp = tempfile.TemporaryDirectory()
    tmp_path = temp.name
    monkeypatch.setenv("CAMCA_HOME", str(tmp_path))
    import sys

    sys.modules.pop("app", None)
    mod = importlib.import_module("app")
    service = twitch.Services.__new__(twitch.Services)
    service.s = mod.s
    service.secrets = {"secret": "test"}
    service.nonce = ""
    service.status = {}
    service.http = AsyncMock()
    service.http.post.return_value = Mock(
        json=lambda: dict(access_token="access", refresh_token="refresh")
    )
    service.helix = AsyncMock(
        return_value=[dict(id="1", display_name="Example", profile_image_url="")]
    )
    service.save = Mock()
    service.put = Mock()
    mod.api = service
    yield mod
    mod.db.close()
    temp.cleanup()


def request(panel, path, method="GET", **kwargs):
    async def run():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=panel.app),
            base_url="http://localhost:8765",
        ) as client:
            return await client.request(method, path, **kwargs)

    return asyncio.run(run())


def login(panel):
    response = request(
        panel,
        twitch.ORIGIN + "/api",
        "POST",
        headers={"Origin": twitch.ORIGIN, "Authorization": "Bearer " + panel.admin},
        json={"a": "auth"},
    )
    query = parse_qs(urlparse(response.json()["url"]).query)
    assert query["redirect_uri"] == ["http://localhost:8765/callback"]
    return query["state"][0]


def test_callback(panel):
    state = login(panel)
    assert request(panel, "/callback?code=x&state=wrong").status_code == 403
    panel.api.http.post.assert_not_awaited()
    path = "/callback?code=ok&state=" + state
    r = request(panel, path)
    assert (
        r.status_code == 303
        and r.headers["location"] == "http://127.0.0.1:8765/settings"
    )
    data = panel.api.http.post.await_args.kwargs["data"]
    assert (
        data["redirect_uri"] == "http://localhost:8765/callback"
        and data["code"] == "ok"
    )
    assert request(panel, path).status_code == 403
    panel.api.http.post.assert_awaited_once()


@pytest.mark.parametrize("error", ["access_denied", "redirect_mismatch", ""])
def test_error(panel, error):
    state = login(panel)
    r = request(panel, "/callback?state=" + state + "&error=" + error)
    assert r.status_code == 303 and panel.api.status["oauthError"]
    panel.api.http.post.assert_not_awaited()


def test_security(panel):
    assert request(panel, "http://example.org/callback").status_code == 400
    assert request(panel, "/api", "POST", json={"a": "shutdown"}).status_code == 403
    assert (
        request(
            panel,
            "/api",
            "POST",
            headers={
                "authorization": "Bearer " + panel.admin,
                "Origin": "http://localhost:8765",
            },
            json={"a": "shutdown"},
        ).status_code
        == 403
    )
    state = login(panel)
    panel.life.auth_until = 0
    assert request(panel, "/callback?state=" + state + "&code=ok").status_code == 403


def test_tabs(panel, monkeypatch):
    life = panel.life
    cfg = panel.s["cfg"]
    now = 100
    monkeypatch.setattr(panel.time, "monotonic", lambda: now)
    life.join(1)
    life.join(2)
    life.leave(1)
    now += 20
    assert not life.due(cfg)
    life.leave(2)
    now += 9
    assert not life.due(cfg)
    life.join(3)
    now += 2
    assert not life.due(cfg)
    life.leave(3)
    now += 10
    assert life.due(cfg)
    assert not life.due(dict(cfg, stayBackground=True))
    assert not life.due(dict(cfg, closeTab=False))
    life.auth_until = now + 900
    assert not life.due(cfg)


def test_tray(panel):
    panel.s["cfg"]["accepting"] = True
    panel.tray_command("orders")
    assert not panel.s["cfg"]["accepting"]
    panel.tray_command("restart")
    assert panel.life.restart and panel.life.closing
