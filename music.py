import re, time, uuid
from datetime import datetime
from zoneinfo import ZoneInfo
from urllib.parse import urlparse, parse_qs

defaults = dict(
    cost=500,
    cooldown=30,
    streamMax=0,
    viewerMax=0,
    reward="Заказать музыку",
    views=100000,
    minimum=30,
    maximum=360,
    size=30,
    minutes=120,
    active=2,
    repeat=60,
    delay=60,
    search=True,
    shorts=False,
    live=False,
    premiere=False,
    adult=False,
    embed=False,
    review="Нет",
    refund=True,
    skip="Спросить",
    volume=65,
    mute=False,
    accepting=False,
    auto=True,
    hidden=False,
    chat=False,
    region="RU",
    background="",
    interrupt=-1,
    accent="#8b5cf6",
    startup=False,
    closeTab=True,
    exitDelay=10,
    stayBackground=False,
    openBrowser=True,
    restoreQueue=True,
    autoResume=False,
    greeting="@{user}, «{title}» в очереди №{number}, ожидание ~{wait} мин.",
    rejection="@{user}, {reason}. Баллы возвращены.",
)
widget = dict(
    mode="Стандартный",
    width=480,
    height=0,
    scale=100,
    opacity=100,
    bg="#121218",
    alpha=90,
    radius=18,
    pad=16,
    shadow=True,
    border=False,
    blur=0,
    vertical=False,
    font="Inter",
    size=18,
    weight=700,
    color="#ffffff",
    userColor="#c084fc",
    timeColor="#aaaaaa",
    scroll=False,
    speed=14,
    cover=True,
    title=True,
    artist=False,
    user=True,
    avatar=False,
    cost=False,
    progress=True,
    clock=True,
    left=True,
    next=True,
    count=True,
    animation="Плавно",
    duration=350,
)
keys = dict(
    toggle="space",
    next="right",
    prev="left",
    up="up",
    down="down",
    mute="m",
    refund="r",
    widget="w",
    panic="x",
)


def initial():
    return dict(
        cfg=defaults.copy(),
        widget=widget.copy(),
        presets={},
        queue=[],
        pending=[],
        history=[],
        favorites=[],
        lists={},
        blocks=[],
        cache={},
        billing={},
        recent=[],
        account={},
        rewardId="",
        client="",
        paused=False,
        panic=False,
        pos=0,
        keys=keys.copy(),
        commands={},
        quota={},
        session=int(time.time()),
    )


def uid():
    return uuid.uuid4().hex


def parse(q):
    u = urlparse(q if "://" in q else "https://" + q)
    host = u.hostname
    if host in (
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
    ) and u.scheme in ("https", "http"):
        parts = u.path.strip("/").split("/")
        v = (
            parts[0]
            if host == "youtu.be"
            else parse_qs(u.query).get("v", [""])[0]
            if u.path == "/watch"
            else parts[1]
            if len(parts) == 2 and parts[0] in ("shorts", "embed")
            else ""
        )
        if re.fullmatch(r"[\w-]{11}", v, re.ASCII):
            return v, parts[0] == "shorts"
        raise ValueError("Некорректная ссылка YouTube")
    if "://" in q or re.match(r"^\S+\.[a-zA-Z]{2,}(/|$)", q) or not q:
        raise ValueError("Нужна ссылка YouTube или название")
    return "", False


def score(q, t):
    words = lambda s: set(re.findall(r"\w+", s.lower()))
    name = t["title"].lower()
    rank = len(words(q) & words(name + " " + t["channel"])) / max(1, len(words(q)))
    for word in "remix|cover|nightcore|slowed|sped up|bass boosted|reaction|karaoke|live|1 hour|10 hours".split(
        "|"
    ):
        if word in name and word not in q.lower():
            rank -= 0.45
    return rank


def check(s, t, short=False):
    c = s["cfg"]
    region = t.get("region", {})
    if c["region"] in region.get("blocked", []) or (
        "allowed" in region and c["region"] not in region["allowed"]
    ):
        raise ValueError("Региональное ограничение")
    for flag, key in [
        (short, "shorts"),
        (t.get("live"), "live"),
        (t.get("premiere"), "premiere"),
        (t.get("adult"), "adult"),
        (t.get("unembeddable"), "embed"),
    ]:
        if flag and not c[key]:
            raise ValueError("Запрещено настройками: " + key)
    for k, n, bad in [
        ("views", "Мало просмотров", t["views"] < c["views"]),
        ("minimum", "Слишком короткий трек", t["seconds"] < c["minimum"]),
        ("maximum", "Слишком длинный трек", t["seconds"] > c["maximum"]),
    ]:
        if not t.get("local") and c[k] and bad:
            raise ValueError(f"{n} (порог {c[k]})")
    for b in s["blocks"]:
        if b["until"] and b["until"] < time.time():
            continue
        v = b["value"].casefold()
        k = b["kind"]
        match = {
            "Зритель": [t["user"], t.get("userId", "")],
            "Видео": [t["video"]],
            "Канал": [t["channel"], t.get("channelId", "")],
        }
        if (
            v in [x.casefold() for x in match[k]]
            if k in match
            else v
            in (t["title"] + " " + t["channel"] + " " + t.get("query", "")).casefold()
        ):
            raise ValueError("Блокировка: " + b["reason"])


def full(s, extra=0):
    c = s["cfg"]
    a = s["queue"] + s["pending"]
    return bool(
        (c["size"] and len(a) >= c["size"])
        or (
            c["minutes"]
            and sum(t["seconds"] for t in a)
            - min(s["pos"], s["queue"][0]["seconds"] if s["queue"] else 0)
            + extra
            >= c["minutes"] * 60
        )
    )


def limits(s, t, *, approval=False):
    c = s["cfg"]
    a = s["queue"] + s["pending"]
    if full(s) or full(s, t["seconds"] - 1):
        raise ValueError("Очередь заполнена")
    if not t.get("rid"):
        return
    if not approval and not c["accepting"]:
        raise ValueError("Заказы выключены")
    if c["active"] and sum(x.get("userId") == t["userId"] for x in a) >= c["active"]:
        raise ValueError("Лимит заказов зрителя")
    for x in a + s["history"]:
        if not x.get("video") or x["status"] == "Отклонён":
            continue
        age = time.time() - x["at"]
        if (
            c["repeat"]
            and x["video"] == t["video"]
            and (x in a or age < c["repeat"] * 60)
        ):
            raise ValueError("Повтор композиции")
        if x.get("userId") == t["userId"] and age < c["delay"]:
            raise ValueError("Слишком частые заказы")


def quota(s):
    day = str(datetime.now(ZoneInfo("America/Los_Angeles")).date())
    if s["quota"].get("day") != day:
        s["quota"] = dict(day=day, left=100)
        s["cache"] = {}
    return s["quota"]


async def resolve(s, base, api):
    q = base["query"]
    video, short = parse(q)
    if video:
        ids = [video]
    else:
        if not s["cfg"]["search"]:
            raise ValueError("Поиск выключен")
        count = quota(s)
        entry = s["cache"].get(q.casefold())
        ids = (
            entry["ids"]
            if isinstance(entry, dict) and entry["expires"] > time.time()
            else None
        )
        if ids is None:
            if count["left"] <= 0:
                raise ValueError("Квота поиска исчерпана")
            count["left"] -= 1
            data = await api("search", part="snippet", q=q, type="video", maxResults=10)
            ids = [i["id"]["videoId"] for i in data["items"]]
            s["cache"][q.casefold()] = dict(ids=ids, expires=time.time() + 3600)
    reason = "Видео не найдено"
    found = []
    if ids:
        data = await api(
            "videos", part="snippet,contentDetails,status,statistics", id=",".join(ids)
        )
        for i in data["items"]:
            a, d, b = i["snippet"], i["contentDetails"], i["status"]
            if b["privacyStatus"] == "private" or b["uploadStatus"] not in (
                "processed",
                "uploaded",
            ):
                continue
            seconds = sum(
                int(n) * dict(D=86400, H=3600, M=60, S=1)[k]
                for n, k in re.findall(r"(\d+)([DHMS])", d["duration"])
            )
            t = dict(
                base,
                video=i["id"],
                title=a["title"],
                description=a["description"],
                channel=a["channelTitle"],
                channelId=a["channelId"],
                published=a["publishedAt"],
                cover=a["thumbnails"]["default"]["url"],
                seconds=seconds,
                views=int(i["statistics"].get("viewCount", 0)),
                region=d.get("regionRestriction", {}),
                adult=bool(d.get("contentRating", {}).get("ytRating")),
                unembeddable=not b["embeddable"],
                live=a["liveBroadcastContent"] == "live",
                premiere=a["liveBroadcastContent"] == "upcoming",
                short=short
                or bool(
                    seconds <= 180
                    and re.search(
                        r"#shorts?\b", a["title"] + " " + a["description"], re.I
                    )
                ),
            )
            try:
                check(s, t, t["short"])
                limits(s, t)
                found.append(t)
            except ValueError as e:
                reason = str(e)
    if not found:
        raise ValueError(reason)
    found.sort(key=lambda t: score(q, t), reverse=True)
    t = found[0]
    ambiguous = not video and (
        score(q, t) < 0.5 or len(found) > 1 and score(q, t) - score(q, found[1]) < 0.1
    )
    if (
        ambiguous
        or base.get("rid")
        and s["cfg"]["review"] in (["Все"] if video else ["Все", "Поиск"])
    ):
        t["choices"] = found[1:]
        t["status"] = "На проверке"
        s["pending"].append(t)
    else:
        enqueue(s, t, base.get("place", "end"))
    return t


def enqueue(s, t, place="end"):
    q = s["queue"]
    t["status"] = "В очереди"
    if place == "now" or not q:
        if q:
            q[0]["resumePos"] = s["pos"]
        s["pos"] = 0
        if not s["panic"]:
            s["paused"] = False
    q.insert(0 if place == "now" else 1 if place == "next" else len(q), t)


def replay(s, t, place="end", bg=False):
    x = {
        k: v
        for k, v in t.items()
        if k
        not in ("rid", "rewardId", "userId", "choices", "avatar", "started", "reason")
    }
    x.update(
        id=uid(), at=time.time(), user="Стример", cost=0, session=s["session"], bg=bg
    )
    check(s, x, x.get("short"))
    limits(s, x)
    enqueue(s, x, place)


def finish(s, t, status, refund=False):
    if s["queue"] and s["queue"][0] is t:
        s["pos"] = s["queue"][1].pop("resumePos", 0) if len(s["queue"]) > 1 else 0
        if not s["cfg"]["auto"]:
            s["paused"] = True
    for a in ("queue", "pending"):
        if t in s[a]:
            s[a].remove(t)
    t.pop("choices", None)
    t["status"] = status
    s["history"].insert(0, t)
    if t.get("rid"):
        s["billing"][t["rid"]] = dict(
            target="CANCELED" if refund else "FULFILLED",
            state="Ожидает",
            reward=t["rewardId"],
            owner=t["owner"],
        )
