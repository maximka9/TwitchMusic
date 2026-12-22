import asyncio, json, os, secrets, sqlite3, sys, threading, webbrowser, shutil, contextlib
from pathlib import Path
from fastapi import FastAPI, Request, HTTPException, WebSocket, UploadFile
from fastapi.responses import FileResponse, RedirectResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.trustedhost import TrustedHostMiddleware
import uvicorn
import time
import random
from music import (
    uid,
    initial,
    defaults,
    widget,
    quota,
    full,
    resolve,
    finish,
    replay,
    check,
    limits,
    enqueue,
)
from twitch import Services, ORIGIN

testing = "--self-test" in sys.argv
if testing:
    import tempfile

    temp = tempfile.TemporaryDirectory()
    os.environ["CAMCA_HOME"] = temp.name
root = Path(
    os.environ.get("CAMCA_HOME", Path(os.environ["LOCALAPPDATA"]) / "CAMCA Music")
)
root.mkdir(parents=True, exist_ok=True)
media = root / "media"
media.mkdir(exist_ok=True)
assets = Path(__file__).parent / "dist"
db = sqlite3.connect(root / "music.db", check_same_thread=False)
db.execute("CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY,data TEXT)")
row = db.execute("SELECT data FROM settings WHERE id=1").fetchone()
s = initial()
if row:
    s.update(json.loads(row[0]))
    with sqlite3.connect(root / "backup.db") as backup:
        db.backup(backup)
db.execute("CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY,data TEXT NOT NULL)")
db.execute(
    "CREATE TABLE IF NOT EXISTS active_redemptions(rid TEXT PRIMARY KEY, track TEXT NOT NULL)"
)
stored = [
    json.loads(r[0]) for r in db.execute("SELECT data FROM history ORDER BY rowid DESC")
]
stored_count = len(stored)
s["history"].extend(stored)
# Repair duplicate deliveries left by previous versions without charging twice.
seen = set(s["billing"])
for group in ("queue", "pending"):
    cleaned = []
    for item in s[group]:
        rid = item.get("rid")
        if rid and rid in seen:
            continue
        if rid:
            seen.add(rid)
        cleaned.append(item)
    s[group] = cleaned
s["recent"] = []
s["cfg"] = defaults | s["cfg"]
s["widget"] = widget | s["widget"]
admin = secrets.token_urlsafe(32)
revision = 0
watchers = set()
player = None
listener = None
prompt = None
loop = None


def persist():
    global stored_count
    with db:
        delta = len(s["history"]) - stored_count
        db.executemany(
            "INSERT INTO history VALUES(?,?)",
            [
                (item["id"], json.dumps(item, ensure_ascii=False))
                for item in reversed(s["history"][:delta])
            ],
        )
        db.execute("DELETE FROM active_redemptions")
        db.executemany(
            "INSERT INTO active_redemptions VALUES(?,?)",
            [(x["rid"], x["id"]) for x in s["queue"] + s["pending"] if x.get("rid")],
        )
        db.execute(
            "REPLACE INTO settings VALUES(1,?)",
            (
                json.dumps(
                    {k: v for k, v in s.items() if k != "history"}, ensure_ascii=False
                ),
            ),
        )
    stored_count = len(s["history"])


def save():
    global revision
    persist()
    revision += 1


def current():
    return s["queue"][0] if s["queue"] else {}


def control(action):
    global prompt
    c = s["cfg"]
    t = current()
    if action == "panic":
        s.update(paused=True, panic=True)
        c.update(accepting=False, mute=True, hidden=True)
    elif action == "resume":
        s.update(panic=False, paused=False)
        c.update(mute=False, hidden=False)
    elif s["panic"]:
        return
    elif action in ("toggle", "pause", "play", "stop"):
        s["paused"] = not s["paused"] if action == "toggle" else action != "play"
        if action == "stop":
            s["pos"] = 0
    elif action in ("up", "down"):
        c["volume"] = max(0, min(100, c["volume"] + (5 if action == "up" else -5)))
    elif action == "mute":
        c["mute"] = not c["mute"]
    elif action == "widget":
        c["hidden"] = not c["hidden"]
    elif action == "prev":
        last = next((x for x in s["history"] if x.get("video")), None)
        if last:
            replay(s, last, "now")
    elif action == "cancel":
        prompt = None
    elif t and action in ("next", "refund", "skip", "ended", "failed"):
        if action == "next" and t.get("rid") and c["skip"] == "Спросить":
            prompt = t["id"]
        else:
            prompt = None
            finish(
                s,
                t,
                {"ended": "Воспроизведён", "failed": "Ошибка воспроизведения"}.get(
                    action, "Пропущен"
                ),
                action in ("refund", "failed")
                or action == "next"
                and c["skip"] == "Вернуть",
            )
    save()


def register():
    global listener
    from pynput.keyboard import GlobalHotKeys

    if listener:
        listener.stop()

    def combo(v):
        return "+".join(
            "<" + x + ">" if len(x) > 1 else x
            for x in ("ctrl+alt+" + v if "+" not in v else v).lower().split("+")
        )

    listener = GlobalHotKeys(
        {
            combo(v): lambda k=k: loop.call_soon_threadsafe(control, k)
            for k, v in s["keys"].items()
            if v
        }
    )
    listener.start()


def startup():
    import winreg

    with winreg.OpenKey(
        winreg.HKEY_CURRENT_USER,
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        0,
        winreg.KEY_SET_VALUE,
    ) as k:
        if s["cfg"]["startup"]:
            cmd = '"' + sys.executable + '"'
            if not getattr(sys, "frozen", False):
                cmd += ' "' + str(Path(__file__).resolve()) + '"'
            winreg.SetValueEx(k, "CAMCA Music", 0, winreg.REG_SZ, cmd)
        else:
            with contextlib.suppress(FileNotFoundError):
                winreg.DeleteValue(k, "CAMCA Music")


async def background():
    while True:
        c = s["cfg"]
        q = s["queue"]
        songs = s["lists"].get(c["background"])
        if not s["panic"] and c["auto"] and not s["paused"]:
            if not q and songs:
                idx = s.get("index", 0) % len(songs)
                with contextlib.suppress(ValueError):
                    replay(s, songs[idx], bg=True)
                s["index"] = idx + 1
                save()
            elif (
                len(q) > 1
                and q[0].get("bg")
                and c["interrupt"] >= 0
                and time.time() - q[1]["at"] >= c["interrupt"]
            ):
                finish(s, q[0], "Пропущен")
                save()
        await asyncio.sleep(0.5)


@contextlib.asynccontextmanager
async def lifespan(app):
    global api, loop
    loop = asyncio.get_running_loop()
    api = Services(s, save, control)
    tasks = [
        asyncio.create_task(fn())
        for fn in (api.events, api.monitor, api.maintain, background)
    ]
    if __name__ == "__main__" and not testing:
        with contextlib.suppress(Exception):
            register()
        threading.Timer(1, open_panel).start()
    yield
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    if s["account"] and s["rewardId"]:
        with contextlib.suppress(Exception):
            await asyncio.wait_for(api.reward(True), 5)
    save()
    await api.http.aclose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1"])


@app.middleware("http")
async def protect(req: Request, call_next):
    if req.url.path.startswith("/api") and (
        req.headers.get("authorization") != "Bearer " + admin
        or req.headers.get("origin", ORIGIN) != ORIGIN
    ):
        return PlainTextResponse("Откройте панель через трей", 403)
    response = await call_next(req)
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["X-Frame-Options"] = "DENY"
    return response


@app.get("/callback")
async def callback(state: str, code: str):
    if not api.nonce or not secrets.compare_digest(state, api.nonce):
        raise HTTPException(403)
    api.nonce = ""
    try:
        await api.authorize(code)
    except Exception:
        return PlainTextResponse(
            "Ошибка Twitch. Проверьте Client ID, Secret и адрес перенаправления.", 400
        )
    return RedirectResponse("/settings")


def snapshot(public):
    t = current()
    if public:
        visible = {
            k: t[k]
            for k in (
                "id",
                "title",
                "channel",
                "user",
                "seconds",
                "avatar",
                "cost",
                "cover",
                "video",
                "local",
            )
            if k in t
        }
        return dict(
            track=visible,
            widget=s["widget"],
            hidden=s["cfg"]["hidden"] or s["panic"],
            next=s["queue"][1]["title"] if len(s["queue"]) > 1 else "",
            count=max(0, len(s["queue"]) - 1),
            paused=s["paused"],
            pos=s["pos"],
        )
    return {k: v for k, v in s.items() if k not in ("cache", "recent")} | dict(
        status=api.status,
        obs=bool(watchers),
        full=full(s),
        prompt=prompt,
        quota=quota(s),
        configured=bool(api.secrets["secret"]),
    )


@app.websocket("/ws")
async def socket(ws: WebSocket):
    global player
    if ws.headers.get("origin") != ORIGIN:
        return await ws.close()
    await ws.accept()
    public = ws.query_params.get("widget") == "1"
    if public:
        watchers.add(ws)
    elif await asyncio.wait_for(ws.receive_text(), 5) != admin:
        return await ws.close()
    last = None
    try:
        while True:
            if not public and player is None and not ws.query_params.get("compact"):
                player = ws
                api.player_changed(True)
            marker = (revision, str(api.status), bool(watchers), player is ws)
            if marker != last:
                await ws.send_json(snapshot(public) | dict(master=player is ws))
                last = marker
            else:
                await ws.send_json(dict(pos=s["pos"]))
            await asyncio.sleep(0.35)
    except Exception:
        pass
    finally:
        watchers.discard(ws)
        if player is ws:
            player = None
            api.player_changed(False)


@app.post("/api/upload")
async def upload(file: UploadFile, seconds: int):
    ext = Path(file.filename).suffix.lower()
    if ext not in (".mp3", ".wav", ".ogg", ".mp4", ".webm", ".m4a") or seconds <= 0:
        raise HTTPException(400, "Формат файла не поддерживается")
    name = uid() + ext
    with (media / name).open("wb") as out:
        await asyncio.to_thread(shutil.copyfileobj, file.file, out)
    try:
        replay(
            s,
            dict(
                video=name,
                title=file.filename,
                seconds=seconds,
                local=True,
                channel="Локальный файл",
                views=0,
            ),
        )
    except ValueError as exc:
        (media / name).unlink(missing_ok=True)
        raise HTTPException(400, str(exc))
    save()


def update(obj, data):
    if any(
        k not in obj or type(v) != type(obj[k]) or isinstance(v, str) and len(v) > 600
        for k, v in data.items()
    ):
        raise ValueError("Неверные параметры")
    obj.update(data)


@app.post("/api")
async def action(d: dict):
    global revision
    a = d["a"]
    c = s["cfg"]
    q = s["queue"]
    t = current()
    items = (
        q + s["pending"] + s["history"] + s["favorites"] + sum(s["lists"].values(), [])
    )
    x = next((v for v in items if v["id"] == d.get("id")), None)
    try:
        if a == "tick":
            if t and t["id"] == d["id"] and not s["paused"]:
                if not t.get("local") and d["value"] > s["pos"]:
                    api.failures = 0
                s["pos"] = max(0, int(d["value"]))
                if not t.get("started"):
                    t.update(started=time.time(), status="Воспроизводится")
                    save()
                elif s["pos"] % 10 == 0:
                    persist()
            return {}
        if a == "retryYoutube":
            api.status["outage"] = False
            api.failures = api.api_errors = 0
            if not s["panic"]:
                s["paused"] = False
            save()
            return {}
        if a == "failed" and t and t["id"] == d.get("id") and not t.get("local"):
            api.failure()
            if api.status.get("outage"):
                return {}
        if a == "auth":
            if s["account"]:
                raise ValueError("Сначала отключите Twitch")
            return dict(url=api.login())
        if a == "disconnect":
            if s["account"] and s["rewardId"]:
                with contextlib.suppress(Exception):
                    await api.reward(True)
            for k in ("access", "refresh", "secret"):
                api.put(k, "")
            s.update(account={}, client="", rewardId="")
            api.sync = None
            api.nonce = ""
            api.status.update(twitch="off")
            c["accepting"] = False
        elif a == "credentials":
            if d.get("youtube"):
                api.put("youtube", d["youtube"].strip())
                api.status["youtube"] = "limited"
            if not s["account"]:
                s["client"] = d["client"].strip()
                if d.get("secret"):
                    api.put("secret", d["secret"].strip())
        elif a == "cfg":
            data = d["data"]
            if s["panic"] and (
                data.get("accepting")
                or data.get("mute") == False
                or data.get("hidden") == False
            ):
                raise ValueError("Сначала снимите экстренную остановку")
            if (
                any(
                    type(v) == int and v < (-1 if k == "interrupt" else 0)
                    for k, v in data.items()
                )
                or data.get("volume", 0) > 100
                or not data.get("cost", 1)
            ):
                raise ValueError("Проверьте диапазон")
            update(c, data)
            if "startup" in data:
                startup()
        elif a == "keys":
            old = s["keys"].copy()
            update(s["keys"], d["data"])
            try:
                register()
            except Exception:
                s["keys"] = old
                register()
                raise ValueError("Неверная комбинация")
        elif a == "commands":
            s["commands"] = d["data"]
        elif a == "widgetStyle":
            update(s["widget"], d["data"])
        elif a == "preset":
            s["presets"][d["name"]] = s["widget"].copy()
        elif a == "reset":
            s["widget"] = widget.copy()
        elif a == "add":
            await resolve(
                s,
                dict(
                    id=uid(),
                    query=d["query"].strip()[:500],
                    place=d["place"],
                    cost=0,
                    user="Стример",
                    session=s["session"],
                    at=time.time(),
                ),
                api.youtube,
            )
        elif a == "seek" and t:
            s["pos"] = min(t["seconds"], max(0, int(d["value"])))
            s["seek"] = uid()
        elif a == "move" and x in q:
            switching = (d["index"] == 0) != (x is t)
            if switching:
                t["resumePos"] = s["pos"]
                if not s["panic"]:
                    s["paused"] = False
            q.remove(x)
            q.insert(d["index"], x)
            if switching:
                s["pos"] = q[0].pop("resumePos", 0)
        elif a == "shuffle":
            tail = q[1:]
            random.shuffle(tail)
            q[1:] = tail
        elif a == "clear":
            for item in q[:]:
                if item["id"] in d["ids"]:
                    finish(s, item, "Пропущен", d["refund"])
        elif a == "approve" and x in s["pending"]:
            y = ([x] + x.get("choices", []))[d["index"]]
            check(s, y, y.get("short"))
            s["pending"].remove(x)
            try:
                limits(s, y, approval=True)
            except ValueError:
                s["pending"].append(x)
                raise
            y.pop("choices", None)
            enqueue(s, y)
        elif a == "remove" and (x in q or x in s["pending"]):
            finish(s, x, "Отклонён" if x in s["pending"] else "Пропущен", d["refund"])
        elif a == "retry":
            b = s["billing"][d["rid"]]
            if b["state"] in ("Вручную", "Ошибка"):
                b.update(state="Ожидает", retry=0)
        elif a == "block":
            if not d["value"].strip():
                raise ValueError("Укажите значение")
            s["blocks"].append(
                dict(
                    id=uid(),
                    kind=d["kind"],
                    value=d["value"].strip(),
                    reason=d["reason"],
                    at=time.time(),
                    until=time.time() + d["minutes"] * 60 if d["minutes"] > 0 else 0,
                    session=d["minutes"] == -1,
                )
            )
            if x and (x in q or x in s["pending"]):
                finish(s, x, "Отклонён", True)
        elif a == "unblock":
            s["blocks"] = [b for b in s["blocks"] if b["id"] != d["id"]]
        elif a == "session":
            s["session"] = int(time.time())
            s["blocks"] = [b for b in s["blocks"] if not b["session"]]
        elif a == "fav" and x:
            f = s["favorites"]
            old = next((i for i in f if i["video"] == x["video"]), None)
            if old:
                f.remove(old)
            else:
                f.append(x.copy())
        elif a == "list":
            if d.get("delete"):
                del s["lists"][d["name"]]
            else:
                ls = s["lists"].setdefault(d["name"], [])
                if "index" in d:
                    ls.pop(d["index"])
                else:
                    ls.extend(
                        i.copy() for i in (q if d.get("all") else [x] if x else [])
                    )
        elif a == "replay" and x and x.get("video"):
            replay(s, x, d.get("place", "end"))
        elif a == "batch":
            selected = list(s["lists"][d["name"]] if d.get("name") else s["favorites"])
            if d.get("random"):
                random.shuffle(selected)
            trial = dict(s, queue=q.copy())
            for i in selected:
                replay(trial, i)
            s.update(queue=trial["queue"], paused=trial["paused"], pos=trial["pos"])
        elif (
            a in ("ended", "failed", "refund", "next", "skip", "pause", "play")
            and d.get("id")
            and d["id"] != t.get("id")
        ):
            return {}
        else:
            control(a)
            return {}
        save()
        return {}
    except (ValueError, KeyError, IndexError, TypeError) as e:
        raise HTTPException(400, str(e))


app.mount("/assets", StaticFiles(directory=assets / "assets", check_dir=False))
app.mount("/media", StaticFiles(directory=media))


@app.get("/{path:path}")
def index(path: str):
    return FileResponse(assets / "index.html")


def open_panel(*args):
    webbrowser.open(ORIGIN + "/#" + admin)


def tray(server):
    import pystray
    from PIL import Image, ImageDraw

    im = Image.new("RGB", (64, 64), "#8b5cf6")
    draw = ImageDraw.Draw(im)
    for i, h in enumerate([20, 38, 52, 30, 18]):
        draw.line((12 + i * 10, 32 - h // 2, 12 + i * 10, 32 + h // 2), "white", 6)

    def close(icon, item):
        server.should_exit = True
        icon.stop()

    item = pystray.MenuItem
    pystray.Icon(
        "CAMCA",
        im,
        "CAMCA Music",
        pystray.Menu(
            item("Открыть CAMCA Music", open_panel, default=True),
            item(lambda _: current().get("title", "Нет трека"), None, enabled=False),
            item("Выход", close),
        ),
    ).run()


if __name__ == "__main__":
    if testing:
        import socket
        import keyring
        from websockets.sync.client import connect
        import httpx

        assert "Windows" in str(keyring.get_keyring())
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        srv = uvicorn.Server(uvicorn.Config(app, access_log=False, log_config=None))
        worker = threading.Thread(
            target=srv.run, kwargs={"sockets": [sock]}, daemon=True
        )
        worker.start()
        for _ in range(100):
            if srv.started:
                break
            time.sleep(0.1)
        assert srv.started
        assert "CAMCA Music" in httpx.get(origin, trust_env=False).text
        with connect(
            origin.replace("http:", "ws:") + "/ws?widget=1", origin=ORIGIN, proxy=None
        ) as ws:
            assert "cfg" not in json.loads(ws.recv(timeout=5))
        srv.should_exit = True
        worker.join(8)
        db.close()
        temp.cleanup()
        sys.exit(0)
    server = uvicorn.Server(
        uvicorn.Config(
            app, host="127.0.0.1", port=8765, access_log=False, log_config=None
        )
    )
    threading.Thread(target=tray, args=(server,), daemon=True).start()
    server.run()
