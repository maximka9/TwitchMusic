"""CAMCA Music Desktop for Windows."""
import hashlib
import json
import secrets
import sys
from pathlib import Path

from keyring.backends.Windows import WinVaultKeyring
from PySide6.QtCore import QLockFile, QSettings, QStandardPaths, QTimer, QUrl
from PySide6.QtGui import QDesktopServices
from PySide6.QtMultimedia import QAudioOutput, QMediaPlayer
from PySide6.QtNetwork import QNetworkRequest
from PySide6.QtWebSockets import QWebSocket
from PySide6.QtWidgets import (QApplication, QFileDialog, QMenu, QMessageBox,
                               QStyle, QSystemTrayIcon)

SITE = "https://camca-yt-check.pages.dev"
NAME = "CAMCA Music Desktop"
FORMATS = {".mp3", ".wav", ".ogg", ".flac", ".m4a"}


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


class Desktop:
    def __init__(self, app):
        self.app = app
        self.settings = QSettings("CAMCA", "MusicDesktop")
        self.vault = WinVaultKeyring()
        self.token = self.vault.get_password(NAME, SITE)
        self.track = {}
        self.files = {}
        self.audio = QAudioOutput()
        self.player = QMediaPlayer()
        self.player.setAudioOutput(self.audio)
        self.tray = QSystemTrayIcon(app.style().standardIcon(QStyle.SP_MediaPlay))
        self.menu = QMenu()
        self.status = self.menu.addAction("Нет подключения")
        self.status.setEnabled(False)
        self.menu.addAction("Открыть сайт", lambda: QDesktopServices.openUrl(QUrl(SITE)))
        self.menu.addAction("Музыкальная папка", self.folder)
        self.menu.addAction("Подключить устройство", self.pair)
        self.menu.addAction("Переподключиться", self.connect)
        self.menu.addAction("Выход", app.quit)
        self.tray.setContextMenu(self.menu)
        self.tray.setToolTip(NAME)
        self.tray.show()
        self.ws = QWebSocket(SITE)
        self.ws.connected.connect(self.connected)
        self.ws.disconnected.connect(self.disconnected)
        self.ws.textMessageReceived.connect(self.receive)
        self.retry = QTimer(singleShot=True)
        self.retry.timeout.connect(self.connect)
        self.timer = QTimer(interval=10000)
        self.timer.timeout.connect(self.tick)
        self.timer.start()
        app.aboutToQuit.connect(self.shutdown)
        if self.token:
            self.connect()
        else:
            self.pair()

    def pair(self):
        if not self.token:
            self.token = secrets.token_hex(32)
            self.vault.set_password(NAME, SITE, self.token)
        self.app.clipboard().setText(fingerprint(self.token))
        QDesktopServices.openUrl(QUrl(SITE + "/settings"))
        QMessageBox.information(None, NAME, "Код скопирован. Войдите через Twitch, откройте Настройки → Подключить Desktop и вставьте код. После подтверждения нажмите ОК здесь.")
        self.connect()

    def connect(self):
        self.ws.abort()
        self.retry.stop()
        request = QNetworkRequest(QUrl(SITE.replace("https:", "wss:") + "/ws?desktop=1"))
        request.setRawHeader(b"Authorization", b"Bearer " + self.token.encode())
        self.ws.open(request)

    def connected(self):
        self.retry.stop()
        self.status.setText("Подключено к серверу")
        self.scan()

    def disconnected(self):
        self.player.stop()
        self.track = {}
        self.status.setText("Нет подключения")
        if self.ws.closeCode().value != 4003:
            self.retry.start(10000)

    def shutdown(self):
        self.timer.stop()
        self.tick()
        self.player.stop()
        self.ws.close()
        self.retry.stop()
        self.tray.hide()

    def folder(self):
        folder = QFileDialog.getExistingDirectory(None, "Музыкальная папка")
        if folder:
            self.settings.setValue("folder", folder)
            self.scan()

    def scan(self):
        folder = self.settings.value("folder", "")
        self.files = {}
        if folder:
            for path in Path(folder).rglob("*"):
                if path.suffix.lower() in FORMATS and path.is_file():
                    self.files[fingerprint(str(path))] = (path.stem[:100], QUrl.fromLocalFile(str(path)))
                    if len(self.files) >= 500:
                        break
        if self.ws.isValid():
            self.ws.sendTextMessage(json.dumps({"catalog": [[key, item[0]] for key, item in self.files.items()]}, ensure_ascii=False))

    def send(self, **data):
        if self.ws.isValid() and self.track.get("active"):
            data.update({k: self.track[k] for k in ("id", "video", "seek") if k in self.track})
            self.ws.sendTextMessage(json.dumps(data))

    def tick(self):
        if self.player.isPlaying():
            self.send(value=self.player.position()/1000)

    def receive(self, raw):
        state = json.loads(raw)
        if "active" not in state:
            return
        prev, self.track = self.track, state
        if not state["active"] or not state.get("id"):
            self.player.stop()
            self.track = {}
            return
        self.audio.setVolume(state["volume"]/100)
        self.audio.setMuted(bool(state.get("mute")))
        changed = prev.get("id") != state["id"]
        if changed:
            self.player.stop()
            entry = self.files.get(state.get("video"))
            if not entry or not state["desktop"]:
                self.tray.showMessage(NAME, "Источник отсутствует в библиотеке Desktop")
                return
            self.player.setSource(entry[1])
        if changed or prev.get("seek") != state.get("seek"):
            self.player.setPosition(int(state["pos"]*1000))
        if state["paused"]:
            self.player.pause()
        else:
            self.player.play()


if __name__ == "__main__":
    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    lock = QLockFile(QStandardPaths.writableLocation(QStandardPaths.TempLocation) + "/camca-desktop.lock")
    lock.setStaleLockTime(0)
    if lock.tryLock():
        desktop = Desktop(app)
        sys.exit(app.exec())
