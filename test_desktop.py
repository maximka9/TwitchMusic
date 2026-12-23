import json
import wave
from unittest.mock import Mock

from PySide6.QtCore import QSettings, QTimer
from PySide6.QtNetwork import QHostAddress
from PySide6.QtWebSockets import QWebSocketServer

import desktop


def test_desktop(tmp_path, monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    app = desktop.QApplication.instance() or desktop.QApplication([])
    server = QWebSocketServer("Test", QWebSocketServer.NonSecureMode)
    assert server.listen(QHostAddress.LocalHost, 0)
    monkeypatch.setattr(desktop, "SITE", f"ws://127.0.0.1:{server.serverPort()}")
    with wave.open(str(tmp_path / "Track.wav"), "wb") as file:
        file.setparams((1, 2, 44100, 0, "NONE", ""))
        file.writeframes(bytes(44100 * 4))
    settings = QSettings(str(tmp_path / "test.ini"), QSettings.IniFormat)
    settings.setValue("folder", str(tmp_path))
    for cmd in desktop.KEYS:
        settings.setValue("key/" + cmd, "")
    monkeypatch.setattr(desktop, "QSettings", lambda *_: settings)
    vault = Mock()
    vault.get_password.return_value = "a" * 64
    monkeypatch.setattr(desktop, "WinVaultKeyring", lambda: vault)
    events = []
    state = {
        "active": True,
        "desktop": True,
        "volume": 27,
        "mute": True,
        "paused": False,
        "id": "one",
        "pos": 0,
    }
    peers = []

    def accept():
        peer = server.nextPendingConnection()
        peers.append(peer)

        def receive(raw):
            m = json.loads(raw)
            events.append(m)
            if "catalog" in m:
                state["video"] = m["catalog"][0][0]
                peer.sendTextMessage(json.dumps(state))
            elif m.get("engine") == "playing" and "seek" not in state:
                state.update(paused=True, seek="seek", pos=1)
                peer.sendTextMessage(json.dumps(state))
            elif m.get("engine") == "paused" and state["paused"]:
                state.update(paused=False)
                peer.sendTextMessage(json.dumps(state))
            elif m.get("a") == "ended":
                app.quit()

        peer.textMessageReceived.connect(receive)

    server.newConnection.connect(accept)
    client = desktop.Desktop(app)
    timer = QTimer(singleShot=True, interval=8000)
    timer.timeout.connect(app.quit)
    timer.start()
    app.exec()
    server.close()
    assert (
        peers
        and bytes(peers[0].request().rawHeader("Authorization"))
        == b"Bearer " + b"a" * 64
    )
    assert events[0]["catalog"][0][1:] == ["Track", 2]
    assert client.audio.isMuted() and round(client.audio.volume() * 100) == 27
    assert any(e.get("engine") == "paused" for e in events)
    assert [e.get("a") for e in events].count("ended") == 1, events
