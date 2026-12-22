import asyncio, json, time, secrets
from urllib.parse import urlencode
import httpx, keyring, websockets
from music import full, resolve, finish, uid, quota

ORIGIN = "http://127.0.0.1:8765"
CALLBACK = "http://localhost:8765/callback"
AUTH = "https://id.twitch.tv/oauth2/"
REWARD = "channel_points/custom_rewards"
REDEEM = REWARD + "/redemptions"
EVENT = "channel.channel_points_custom_reward_redemption.add"


from contextlib import AsyncExitStack
from urllib.parse import urlparse


def diagnostic(stage, exc):
    code = (
        exc.response.status_code
        if isinstance(exc, httpx.HTTPStatusError)
        else type(exc).__name__
    )
    return f"Twitch · {stage} · {code}"


class Services:
    def __init__(self, s, save, control):
        self.s, self.save, self.control = s, save, control
        self.http = httpx.AsyncClient(timeout=12)
        self.secrets = {
            k: keyring.get_password("CAMCA Music", k) or ""
            for k in ("access", "refresh", "secret", "youtube")
        }
        self.lock = asyncio.Lock()
        self.status = dict(
            twitch="off",
            youtube="limited" if self.secrets["youtube"] else "off",
            error="",
        )
        self.connected = False
        self.nonce = ""
        self.cool = {}
        self.sync = None
        self.player_lost = time.monotonic()
        self.failures = 0

    def player_changed(self, connected):
        self.player_lost = None if connected else time.monotonic()

    def failure(self):
        self.failures += 1
        if self.failures >= 3:
            self.status["outage"] = True
            self.s["paused"] = True
            self.save()

    def put(self, k, v):
        if v:
            keyring.set_password("CAMCA Music", k, v)
        elif self.secrets[k]:
            keyring.delete_password("CAMCA Music", k)
        self.secrets[k] = v

    def login(self):
        self.nonce = secrets.token_urlsafe()
        return (
            AUTH
            + "authorize?"
            + urlencode(
                dict(
                    client_id=self.s["client"],
                    redirect_uri=CALLBACK,
                    response_type="code",
                    scope="channel:manage:redemptions user:read:chat user:write:chat",
                    state=self.nonce,
                )
            )
        )

    async def token(self, **params):
        r = await self.http.post(
            AUTH + "token",
            data=dict(
                client_id=self.s["client"],
                client_secret=self.secrets["secret"],
                **params,
            ),
        )
        r.raise_for_status()
        for k in ("access", "refresh"):
            self.put(k, r.json()[k + "_token"])

    async def helix(self, path, method="GET", body=None, **params):
        for attempt in range(2):
            token = self.secrets["access"]
            r = await self.http.request(
                method,
                "https://api.twitch.tv/helix/" + path,
                params=params,
                json=body,
                headers={
                    "Authorization": "Bearer " + token,
                    "Client-Id": self.s["client"],
                },
            )
            if r.status_code != 401 or attempt:
                r.raise_for_status()
                return r.json()["data"] if r.content else []
            async with self.lock:
                if token == self.secrets["access"]:
                    await self.token(
                        grant_type="refresh_token",
                        refresh_token=self.secrets["refresh"],
                    )

    async def authorize(self, code):
        await self.token(
            grant_type="authorization_code", code=code, redirect_uri=CALLBACK
        )
        a = (await self.helix("users"))[0]
        if self.s.get("rewardOwner") != a["id"]:
            self.s["rewardId"] = ""
        self.s["account"] = dict(
            id=a["id"], name=a["display_name"], avatar=a["profile_image_url"]
        )
        self.save()

    async def youtube(self, path, **params):
        if not self.secrets["youtube"]:
            raise ValueError("Добавьте ключ YouTube в настройках")
        try:
            r = await self.http.get(
                "https://www.googleapis.com/youtube/v3/" + path,
                params=params,
                headers={"X-Goog-Api-Key": self.secrets["youtube"]},
            )
            if r.status_code == 403 and path == "search":
                quota(self.s)["left"] = 0
            r.raise_for_status()
            self.status["youtube"] = "on"
            if path == "videos":
                self.api_errors = 0
            return r.json()
        except httpx.HTTPError as exc:
            if (
                isinstance(exc, httpx.HTTPStatusError)
                and exc.response.status_code < 500
            ):
                self.status["youtube"] = "limited"
                raise ValueError(
                    f"YouTube API {exc.response.status_code}: проверьте ключ и квоту"
                ) from None
            self.api_errors = getattr(self, "api_errors", 0) + 1
            if self.api_errors >= 3:
                self.failures = 2
                self.failure()
            self.status["youtube"] = "error"
            raise ValueError("YouTube недоступен. Проверьте ключ и квоту") from None

    @property
    def owner(self):
        return self.s["account"]["id"]

    async def reward(self, stop=False):
        s = self.s
        c = s["cfg"]
        prompt = (
            "Ссылка YouTube"
            + (" или исполнитель и название" if c["search"] else "")
            + f". Длительность {c['minimum'] or 'от 0'}–{c['maximum'] or '∞'} сек. Просмотров от {c['views']}."
            + (" При отклонении баллы вернутся." if c["refund"] else "")
        )
        body = dict(
            title=c["reward"],
            cost=c["cost"],
            prompt=prompt,
            background_color="#8B5CF6",
            is_user_input_required=True,
            should_redemptions_skip_request_queue=False,
        )
        for k, name in [
            ("cooldown", "global_cooldown"),
            ("streamMax", "max_per_stream"),
            ("viewerMax", "max_per_user_per_stream"),
        ]:
            body["is_" + name + "_enabled"] = bool(c[k])
            if c[k]:
                body[name + ("_seconds" if k == "cooldown" else "")] = c[k]
        if not s["rewardId"]:
            items = await self.helix(
                REWARD, broadcaster_id=self.owner, only_manageable_rewards="true"
            )
            item = next((x for x in items if x["title"] == c["reward"]), None)
            if not item:
                item = (
                    await self.helix(
                        REWARD,
                        "POST",
                        dict(body, is_enabled=False),
                        broadcaster_id=self.owner,
                    )
                )[0]
            s.update(rewardId=item["id"], rewardOwner=self.owner)
            self.save()
        body.update(
            is_enabled=True,
            is_paused=stop
            or not c["accepting"]
            or full(s)
            or s["panic"]
            or self.status.get("outage", False)
            or self.status.get("offline", False)
            or not self.connected,
        )
        if self.sync != body:
            await self.helix(
                REWARD, "PATCH", body, broadcaster_id=self.owner, id=s["rewardId"]
            )
            self.sync = body

    async def say(self, msg):
        if self.s["cfg"]["chat"]:
            try:
                await self.helix(
                    "chat/messages",
                    "POST",
                    dict(
                        broadcaster_id=self.owner,
                        sender_id=self.owner,
                        message=msg[:490],
                    ),
                )
            except Exception:
                self.status["error"] = "Не удалось отправить сообщение в чат"

    async def receive(self, e):
        s = self.s
        rid = e["id"]
        if (
            e["reward"]["id"] != s["rewardId"]
            or rid in s["billing"]
            or rid in s["recent"]
            or any(x.get("rid") == rid for x in s["queue"] + s["pending"])
        ):
            return
        s["recent"].append(rid)
        from datetime import datetime

        t = dict(
            id=uid(),
            rid=rid,
            rewardId=s["rewardId"],
            owner=self.owner,
            user=e["user_name"],
            userId=e["user_id"],
            cost=e["reward"]["cost"],
            query=e["user_input"].strip(),
            at=datetime.fromisoformat(e["redeemed_at"]).timestamp(),
            status="Проверяется",
            session=s["session"],
        )
        try:
            try:
                t["avatar"] = (await self.helix("users", id=t["userId"]))[0][
                    "profile_image_url"
                ]
            except Exception:
                pass
            result = await resolve(s, t, self.youtube)
        except Exception as exc:
            t["reason"] = str(exc) if isinstance(exc, ValueError) else "Ошибка проверки"
            finish(s, t, "Отклонён", True)
            if not s["cfg"]["refund"]:
                s["billing"][rid]["state"] = "Вручную"
        finally:
            s["recent"].remove(rid)
            self.save()
        if t.get("reason") is None and result in s["queue"]:
            n = s["queue"].index(result)
            await self.say(
                template(
                    s["cfg"]["greeting"],
                    result,
                    number=n + 1,
                    wait=max(
                        0,
                        round(
                            (sum(x["seconds"] for x in s["queue"][:n]) - s["pos"]) / 60
                        ),
                    ),
                )
            )

    async def settle(self, rid, b):
        params = dict(broadcaster_id=b["owner"], reward_id=b["reward"], id=rid)
        try:
            current = (await self.helix(REDEEM, **params))[0]["status"]
            if current == "UNFULFILLED":
                current = (
                    await self.helix(REDEEM, "PATCH", {"status": b["target"]}, **params)
                )[0]["status"]
            if current not in ("CANCELED", "FULFILLED"):
                raise ValueError()
            b["state"] = current
            self.save()
            if current == "CANCELED":
                t = next(x for x in self.s["history"] if x.get("rid") == rid)
                await self.say(
                    template(
                        self.s["cfg"]["rejection"], dict(reason="Заказ отменён") | t
                    )
                )
        except Exception:
            b.update(state="Ошибка", retry=time.time() + 60)
            self.save()

    async def monitor(self):
        while True:
            self.status["offline"] = (
                self.player_lost is not None
                and time.monotonic() - self.player_lost >= 10
            )
            await asyncio.sleep(0.25)

    async def maintain(self):
        while True:
            if self.s["account"]:
                try:
                    await self.reward()
                    if self.connected:
                        self.status.update(twitch="on", error="")
                except Exception as exc:
                    self.status.update(
                        twitch="error",
                        error=diagnostic("награда", exc),
                    )
                for rid, b in list(self.s["billing"].items()):
                    if (
                        self.s["account"]
                        and b["owner"] == self.owner
                        and b["state"] in ("Ожидает", "Ошибка")
                        and b.get("retry", 0) < time.time()
                    ):
                        await self.settle(rid, b)
            await asyncio.sleep(1)

    async def recover(self):
        cursor = {}
        while True:
            r = await self.http.get(
                "https://api.twitch.tv/helix/" + REDEEM,
                params=dict(
                    broadcaster_id=self.owner,
                    reward_id=self.s["rewardId"],
                    status="UNFULFILLED",
                    sort="OLDEST",
                    first=50,
                    **cursor,
                ),
                headers={
                    "Authorization": "Bearer " + self.secrets["access"],
                    "Client-Id": self.s["client"],
                },
            )
            r.raise_for_status()
            for item in r.json()["data"]:
                await self.receive(item)
            after = r.json()["pagination"].get("cursor")
            if not after:
                return
            cursor = {"after": after}

    async def events(self):
        while True:
            if not self.s["account"] or not self.s["rewardId"]:
                await asyncio.sleep(1)
                continue
            self.status["twitch"] = "limited"
            try:
                async with AsyncExitStack() as stack:
                    ws = await stack.enter_async_context(
                        websockets.connect(
                            "wss://eventsub.wss.twitch.tv/ws", ping_interval=None
                        )
                    )
                    session = json.loads(await asyncio.wait_for(ws.recv(), 12))[
                        "payload"
                    ]["session"]
                    chat = self.s["cfg"]["chat"]
                    for kind in [EVENT, "channel.chat.message"] if chat else [EVENT]:
                        condition = dict(broadcaster_user_id=self.owner)
                        if kind == EVENT:
                            condition["reward_id"] = self.s["rewardId"]
                        else:
                            condition["user_id"] = self.owner
                        await self.helix(
                            "eventsub/subscriptions",
                            "POST",
                            dict(
                                type=kind,
                                version="1",
                                condition=condition,
                                transport=dict(
                                    method="websocket", session_id=session["id"]
                                ),
                            ),
                        )
                    self.connected = True
                    self.status.update(twitch="on", error="")
                    await self.recover()
                    while self.s["account"] and self.s["cfg"]["chat"] == chat:
                        msg = json.loads(
                            await asyncio.wait_for(
                                ws.recv(), session["keepalive_timeout_seconds"] + 8
                            )
                        )
                        kind = msg["metadata"]["message_type"]
                        if kind == "notification":
                            e = msg["payload"]["event"]
                            if "reward" in e:
                                await self.receive(e)
                            else:
                                await self.command(e)
                        elif kind == "session_reconnect":
                            url = msg["payload"]["session"]["reconnect_url"]
                            parsed = urlparse(url)
                            if parsed.scheme != "wss" or not (
                                parsed.hostname or ""
                            ).endswith(".twitch.tv"):
                                raise ValueError("Invalid reconnect URL")
                            new = await stack.enter_async_context(
                                websockets.connect(url, ping_interval=None)
                            )
                            welcome = json.loads(await asyncio.wait_for(new.recv(), 12))
                            if welcome["metadata"]["message_type"] != "session_welcome":
                                raise ValueError("Invalid welcome")
                            session = welcome["payload"]["session"]
                            old, ws = ws, new
                            await old.close()
                            await self.recover()
                        elif kind != "session_keepalive":
                            break
            except Exception as exc:
                self.status.update(twitch="error", error=diagnostic("EventSub", exc))
            finally:
                self.connected = False
            await asyncio.sleep(3)

    async def command(self, e):
        parts = e["message"]["text"].lower().split()
        if not parts or not parts[0].startswith("!"):
            return
        cmd = parts[0][1:]
        user = e["chatter_user_id"]
        role = (
            2
            if user == self.owner
            else int(any(b["set_id"] == "moderator" for b in e["badges"]))
        )
        c = self.s["cfg"]
        q = self.s["queue"]
        action = "setvolume" if cmd == "volume" and len(parts) > 1 else cmd
        level, delay = self.s["commands"].get(
            action,
            [
                2
                if cmd == "sr"
                else int(action in ("setvolume", "skip", "pause", "play", "refund")),
                5,
            ],
        )
        if role < level or time.time() < self.cool.get(action, 0):
            return
        self.cool[action] = time.time() + delay
        answers = dict(
            song=q[0]["title"] if q else "",
            queue=" · ".join(t["title"] for t in q[1:4]),
            next=q[1]["title"] if len(q) > 1 else "",
            volume=str(c["volume"]) + "%",
            mysong=next(
                ("#" + str(i + 1) for i, t in enumerate(q) if t.get("userId") == user),
                "",
            ),
        )
        if action in answers:
            await self.say(answers[action] or "Очередь пуста или заказ не найден")
        elif action == "setvolume" and parts[1].isdecimal():
            c["volume"] = min(100, int(parts[1]))
        elif action == "sr" and parts[1:] in (["on"], ["off"]) and not self.s["panic"]:
            c["accepting"] = parts[1] == "on"
        elif action in ("skip", "refund", "pause", "play"):
            self.control("next" if action == "skip" else action)
        self.save()


def template(msg, t, **values):
    for k, v in (t | values).items():
        msg = msg.replace("{" + k + "}", str(v))
    return msg
