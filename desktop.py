"""CAMCA Music Desktop for Windows."""

import ctypes
import hashlib
import json
import secrets
import subprocess
import sys
import winreg
from ctypes import wintypes
from pathlib import Path

import mutagen
from keyring.backends.Windows import WinVaultKeyring
from PySide6.QtCore import (
    QAbstractNativeEventFilter,
    QLockFile,
    QSettings,
    QStandardPaths,
    QThread,
    QTimer,
    QUrl,
    Signal,
)
from PySide6.QtGui import QDesktopServices
from PySide6.QtMultimedia import QAudioOutput, QMediaPlayer
from PySide6.QtNetwork import QNetworkRequest
from PySide6.QtWebSockets import QWebSocket
from PySide6.QtWidgets import (
    QApplication,
    QFileDialog,
    QInputDialog,
    QMenu,
    QMessageBox,
    QStyle,
    QSystemTrayIcon,
)

SITE = "https://camca-yt-check.pages.dev"
NAME = "CAMCA Music Desktop"
FORMATS = {".mp3", ".wav", ".ogg", ".flac", ".m4a"}


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


KEYS = {
    "toggle": ("Пуск / пауза", "Space"),
    "next": ("Следующий", "Right"),
    "prev": ("Предыдущий", "Left"),
    "up": ("Громче", "Up"),
    "down": ("Тише", "Down"),
    "mute": ("Без звука", "M"),
}
VK = {"space": 32, "left": 37, "up": 38, "right": 39, "down": 40}
VK.update({chr(k).lower(): k for k in [*range(65, 91), *range(48, 58)]})
VK.update({f"f{i}": 111 + i for i in range(1, 25)})
MOD = {"alt": 1, "ctrl": 2, "shift": 4, "win": 8}


class Hotkeys(QAbstractNativeEventFilter):
    def __init__(self, desktop):
        super().__init__()
        self.desktop = desktop
        self.bound = {}

    def configure(self):
        self.release()
        if not self.desktop.enabled:
            return
        for num, (cmd, (label, key)) in enumerate(KEYS.items(), 4100):
            value = self.desktop.settings.value("key/" + cmd, "Ctrl+Alt+" + key)
            if not value:
                continue
            *mods, key = value.lower().replace(" ", "").split("+")
            if (
                not mods
                or any(m not in MOD for m in mods)
                or key not in VK
                or not ctypes.windll.user32.RegisterHotKey(
                    None, num, 0x4000 | sum(MOD[m] for m in set(mods)), VK[key]
                )
            ):
                self.desktop.tray.showMessage(NAME, "Недоступно сочетание " + value)
            else:
                self.bound[num] = cmd

    def release(self):
        for num in self.bound:
            ctypes.windll.user32.UnregisterHotKey(None, num)
        self.bound.clear()

    def nativeEventFilter(self, kind, message):
        msg = wintypes.MSG.from_address(int(message))
        if msg.message == 0x312 and msg.wParam in self.bound:
            self.desktop.send(a=self.bound[msg.wParam])
            return True, 0
        return False, 0


class Library(QThread):
    ready = Signal(object)

    def __init__(self, folder, streams):
        super().__init__()
        self.folder = folder
        self.streams = streams

    def run(self):
        files = {
            fingerprint(url): (name, QUrl(url), 0) for name, url in self.streams.items()
        }
        if self.folder:
            for path in Path(self.folder).rglob("*"):
                if self.isInterruptionRequested() or len(files) >= 500:
                    break
                if path.suffix.lower() not in FORMATS or not path.is_file():
                    continue
                try:
                    media = mutagen.File(path)
                    if media is None or not media.info.length:
                        continue
                    files[fingerprint(str(path))] = (
                        path.stem[:100],
                        QUrl.fromLocalFile(str(path)),
                        max(1, round(media.info.length)),
                    )
                except (OSError, ValueError, mutagen.MutagenError):
                    continue
        self.ready.emit(files)


class Desktop:
    def __init__(self, app):
        self.app = app
        self.settings = QSettings("CAMCA", "MusicDesktop")
        self.vault = WinVaultKeyring()
        self.vault.persist = "local machine"
        self.token = self.vault.get_password(NAME, SITE)
        self.track = {}
        self.terminal = self.changing = False
        self.files = {}
        self.loading = False
        self.library = self.pending = None
        self.audio = QAudioOutput()
        self.player = QMediaPlayer()
        self.player.setAudioOutput(self.audio)
        self.tray = QSystemTrayIcon(app.style().standardIcon(QStyle.SP_MediaPlay))
        self.menu = QMenu()
        self.status = self.menu.addAction("Нет подключения")
        self.status.setEnabled(False)
        self.menu.addAction(
            "Открыть сайт", lambda: QDesktopServices.openUrl(QUrl(SITE))
        )
        self.enabled = False
        self.seen_site = False
        self.quit_timer = QTimer(singleShot=True, interval=30000)
        self.quit_timer.timeout.connect(app.quit)
        self.reload = QTimer(singleShot=True, interval=15000)
        self.reload.timeout.connect(self.retry_media)
        self.player.mediaStatusChanged.connect(self.media_status)
        self.player.errorOccurred.connect(self.error)
        self.player.playbackStateChanged.connect(lambda *_: self.report())
        self.player.durationChanged.connect(lambda *_: self.report())
        self.hotkeys = Hotkeys(self)
        app.installNativeEventFilter(self.hotkeys)
        for cmd, (label, _) in KEYS.items():
            self.menu.addAction(label, lambda checked=False, a=cmd: self.send(a=a))
        options = self.menu.addMenu("Настройки")
        options.addAction("Музыкальная папка", self.folder)
        options.addAction("Обновить библиотеку", self.scan)
        options.addAction("Добавить или удалить поток", self.stream)
        keys = options.addMenu("Глобальные клавиши")
        for cmd, (label, _) in KEYS.items():
            keys.addAction(label, lambda checked=False, a=cmd: self.shortcut(a))
        for key, label in [
            ("startup", "Запуск с Windows"),
            ("exit", "Выход при закрытии сайта"),
        ]:
            item = options.addAction(label)
            item.setCheckable(True)
            item.setChecked(self.settings.value(key, False, type=bool))
            item.toggled.connect(lambda value, k=key: self.option(k, value))
        self.menu.addAction("Подключить устройство", self.pair)
        self.menu.addAction("Переподключиться", self.connect)
        self.menu.addAction("Выход", app.quit)
        self.tray.setContextMenu(self.menu)
        self.tray.setToolTip(NAME)
        self.tray.show()
        self.ws = QWebSocket(SITE)
        self.ws.connected.connect(self.connected)
        self.ws.disconnected.connect(self.disconnected)
        self.ws.errorOccurred.connect(lambda *_: self.retry.start(15000))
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

    def option(self, key, value):
        if key == "startup":
            with winreg.CreateKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Run",
            ) as reg:
                if value:
                    args = [sys.executable]
                    if not getattr(sys, "frozen", False):
                        args.append(str(Path(__file__).resolve()))
                    winreg.SetValueEx(
                        reg, NAME, 0, winreg.REG_SZ, subprocess.list2cmdline(args)
                    )
                else:
                    try:
                        winreg.DeleteValue(reg, NAME)
                    except FileNotFoundError:
                        pass
        self.settings.setValue(key, value)

    def shortcut(self, cmd):
        name = "key/" + cmd
        value, ok = QInputDialog.getText(
            None,
            KEYS[cmd][0],
            "Ctrl/Alt/Shift/Win + буква, цифра, Space, стрелка или F1–F24. Пусто — отключить",
            text=self.settings.value(name, "Ctrl+Alt+" + KEYS[cmd][1]),
        )
        if ok:
            self.settings.setValue(name, value.strip())
            self.hotkeys.configure()

    def stream(self):
        name, ok = QInputDialog.getText(None, NAME, "Название потока")
        if not ok or not name.strip():
            return
        name = name.strip()[:100]
        streams = json.loads(self.settings.value("streams", "{}"))
        url, ok = QInputDialog.getText(
            None,
            NAME,
            "Разрешённый прямой HTTPS-аудиопоток без секретов. Пусто — удалить",
            text=streams.get(name, ""),
        )
        if not ok:
            return
        if not url:
            streams.pop(name, None)
        elif (
            QUrl(url).scheme() == "https"
            and QUrl(url).host()
            and not QUrl(url).userInfo()
        ):
            streams[name] = url
        else:
            return self.tray.showMessage(NAME, "Некорректный адрес потока")
        if len(streams) > 500:
            return self.tray.showMessage(NAME, "Доступно до 500 записей")
        self.settings.setValue("streams", json.dumps(streams))
        self.scan()

    def pair(self):
        self.token = secrets.token_hex(32)
        self.vault.set_password(NAME, SITE, self.token)
        self.app.clipboard().setText(fingerprint(self.token))
        QDesktopServices.openUrl(QUrl(SITE + "/settings"))
        QMessageBox.information(
            None,
            NAME,
            "Код скопирован. Войдите через Twitch, откройте Настройки → Подключить Desktop и вставьте код. После подтверждения нажмите ОК здесь.",
        )
        self.connect()

    def connect(self):
        self.ws.abort()
        self.retry.stop()
        request = QNetworkRequest(
            QUrl(SITE.replace("https:", "wss:") + "/ws?desktop=1")
        )
        request.setRawHeader(b"Authorization", b"Bearer " + self.token.encode())
        self.ws.open(request)

    def connected(self):
        self.retry.stop()
        self.status.setText("Подключено к серверу")
        self.scan()

    def disconnected(self):
        self.pending = None
        self.retry.stop()
        self.track = {}
        self.enabled = False
        self.hotkeys.release()
        self.reload.stop()
        self.quit_timer.stop()
        self.player.stop()
        self.status.setText("Нет подключения")
        if (
            self.ws.closeCode().value not in (4002, 4003)
            and "403" not in self.ws.errorString()
        ):
            self.retry.start(10000)
        else:
            self.tray.showMessage(
                NAME, "Проверьте привязку через меню «Подключить устройство»"
            )

    def shutdown(self):
        self.hotkeys.release()
        self.timer.stop()
        self.tick()
        self.player.stop()
        self.ws.close()
        self.retry.stop()
        self.tray.hide()
        if self.library:
            self.library.requestInterruption()
            self.library.wait()

    def folder(self):
        folder = QFileDialog.getExistingDirectory(None, "Музыкальная папка")
        if folder:
            self.settings.setValue("folder", folder)
            self.scan()

    def scan(self):
        if self.library and self.library.isRunning():
            return
        self.loading = True
        self.library = Library(
            self.settings.value("folder", ""),
            json.loads(self.settings.value("streams", "{}")),
        )
        self.library.ready.connect(self.scanned)
        self.library.start()

    def scanned(self, files):
        self.loading = False
        self.files = files
        if self.ws.isValid():
            self.ws.sendTextMessage(
                json.dumps(
                    {
                        "catalog": [
                            [key, item[0], item[2]] for key, item in files.items()
                        ]
                    },
                    ensure_ascii=False,
                )
            )
        if self.pending:
            raw, self.pending = self.pending, None
            self.receive(raw)

    def send(self, **data):
        if self.ws.isValid() and self.track.get("active"):
            data.update(
                {k: self.track[k] for k in ("id", "video", "seek") if k in self.track}
            )
            self.ws.sendTextMessage(json.dumps(data))

    def tick(self):
        if self.player.isPlaying():
            self.report()

    def report(self, engine=None):
        if not self.track.get("id") or self.changing or self.terminal:
            return
        if not engine:
            if self.player.mediaStatus() == QMediaPlayer.StalledMedia:
                engine = "buffering"
            elif self.player.isPlaying():
                engine = "playing"
            elif self.track.get("paused"):
                engine = "paused"
            else:
                engine = "loading"
        self.send(
            engine=engine,
            value=self.player.position() / 1000,
            seconds=round(self.player.duration() / 1000),
        )

    def fail(self, reason):
        if not self.terminal:
            self.terminal = True
            label = {
                "unsupported": "Нужен браузер",
                "missing": "Файл не найден",
                "format": "Формат не поддерживается",
            }[reason]
            self.tray.showMessage(NAME, label + " · " + self.track.get("title", ""))
            self.send(a="failed", reason=reason)

    def error(self, code, message):
        if not self.track.get("id") or self.changing or self.terminal:
            return
        if code == QMediaPlayer.FormatError:
            self.fail("format")
        elif code != QMediaPlayer.NoError:
            self.report("network")
            self.tray.showMessage(NAME, message)
            self.reload.start()

    def retry_media(self):
        if self.track.get("id"):
            state = self.track.copy()
            state["pos"] = self.player.position() / 1000 or state["pos"]
            self.track = {}
            self.receive(json.dumps(state))

    def media_status(self, status):
        if not self.track.get("id") or self.changing or self.terminal:
            return
        if status == QMediaPlayer.EndOfMedia:
            if self.track.get("repeat"):
                self.player.setPosition(0)
                self.player.play()
            else:
                self.terminal = True
                self.send(a="ended")
        elif status == QMediaPlayer.LoadedMedia:
            self.player.setPosition(round(self.track["pos"] * 1000))
            self.report()
        elif status in (QMediaPlayer.StalledMedia, QMediaPlayer.BufferedMedia):
            self.report()

    def receive(self, raw):
        state = json.loads(raw)
        if "active" not in state:
            return
        if self.loading and state["active"] and state.get("id") and not self.files:
            self.pending = raw
            return
        self.pending = None
        if state.get("site"):
            self.seen_site = True
            self.quit_timer.stop()
        elif (
            self.seen_site
            and self.settings.value("exit", False, type=bool)
            and not self.quit_timer.isActive()
        ):
            self.quit_timer.start()
        if self.enabled != state["active"]:
            self.enabled = state["active"]
            self.hotkeys.configure()
        prev, self.track = self.track, state
        if not self.enabled or not state.get("id"):
            self.track = state if self.enabled else {}
            self.reload.stop()
            self.player.stop()
            return
        self.audio.setVolume(state["volume"] / 100)
        self.audio.setMuted(bool(state.get("mute")))
        changed = prev.get("id") != state["id"]
        if changed:
            self.reload.stop()
            self.changing = True
            self.terminal = False
            self.player.stop()
            self.player.setSource(QUrl())
            self.changing = False
            entry = self.files.get(state.get("video"))
            if not state["desktop"]:
                return self.fail("unsupported")
            if not entry or (
                entry[1].isLocalFile() and not Path(entry[1].toLocalFile()).is_file()
            ):
                return self.fail("missing")
            self.player.setSource(entry[1])
        if self.terminal:
            return
        if changed or prev.get("seek") != state.get("seek"):
            self.player.setPosition(round(state["pos"] * 1000))
            if not changed:
                self.report()
        if changed or prev.get("paused") != state["paused"]:
            if state["paused"]:
                self.player.pause()
            else:
                self.player.play()
            self.report()


if __name__ == "__main__":
    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    if "--check" in sys.argv:
        from PySide6.QtNetwork import QSslSocket

        sys.exit(
            0
            if QMediaPlayer().isAvailable()
            and QSslSocket.supportsSsl()
            and WinVaultKeyring.priority > 0
            else 1
        )
    lock = QLockFile(
        QStandardPaths.writableLocation(QStandardPaths.TempLocation)
        + "/camca-desktop.lock"
    )
    lock.setStaleLockTime(0)
    if lock.tryLock():
        desktop = Desktop(app)
        sys.exit(app.exec())
