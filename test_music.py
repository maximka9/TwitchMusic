import asyncio
import time
from unittest.mock import AsyncMock
import pytest
from music import initial, parse, resolve, finish, replay, full, score, quota
from twitch import Services

ID = "dQw4w9WgXcQ"
LINK = "https://youtu.be/" + ID


@pytest.mark.parametrize(
    "prefix",
    [
        "www.youtube.com/watch?v=",
        "youtu.be/",
        "music.youtube.com/watch?v=",
        "www.youtube.com/shorts/",
        "youtube.com/embed/",
    ],
)
def test_links(prefix):
    assert parse(
        "https://" + prefix + ID + ("&list=x" if "?" in prefix else "?t=3")
    ) == (ID, "shorts" in prefix)


@pytest.mark.parametrize(
    "bad",
    [
        "https://youtube.com.example.org/watch?v=" + ID,
        "https://youtu.be@evil.org/" + ID,
        "https://youtu.be/foo",
        "ftp://youtu.be/" + ID,
    ],
)
def test_bad(bad):
    with pytest.raises(ValueError):
        parse(bad)


def base():
    return dict(
        id="1",
        query=LINK,
        user="u",
        userId="9",
        rid="r",
        owner="o",
        rewardId="w",
        cost=500,
        at=time.time(),
    )


def result():
    return dict(
        items=[
            dict(
                id=ID,
                status=dict(
                    privacyStatus="public", uploadStatus="processed", embeddable=True
                ),
                snippet=dict(
                    title="Band Song",
                    description="",
                    channelTitle="Band",
                    channelId="1",
                    publishedAt="",
                    thumbnails={"default": {"url": "pic"}},
                    liveBroadcastContent="none",
                ),
                contentDetails=dict(duration="PT3M12S"),
                statistics=dict(viewCount="100000"),
            )
        ]
    )


def test_queue_and_replay():
    s = initial()
    s["cfg"].update(accepting=True, size=1)
    api = AsyncMock(return_value=result())
    x = asyncio.run(resolve(s, base(), api))
    assert x["seconds"] == 192 and full(s) and not s["billing"] and api.await_count == 1
    finish(s, x, "Воспроизведён")
    assert s["billing"]["r"]["target"] == "FULFILLED"
    replay(s, x)
    assert "rid" not in s["queue"][0] and s["queue"][0]["cost"] == 0


@pytest.mark.parametrize(
    "key,value", [("views", 200000), ("minimum", 200), ("maximum", 190), ("minutes", 3)]
)
def test_limits(key, value):
    s = initial()
    s["cfg"].update(accepting=True, **{key: value})
    with pytest.raises(ValueError):
        asyncio.run(resolve(s, base(), AsyncMock(return_value=result())))
    assert not s["queue"]


def test_cache():
    s = initial()
    s["cfg"].update(accepting=True, delay=0, repeat=0)
    api = AsyncMock(
        side_effect=[dict(items=[dict(id=dict(videoId=ID))]), result(), result()]
    )
    for _ in range(2):
        asyncio.run(resolve(s, dict(base(), query="Band Song"), api))
    assert api.await_count == 3 and quota(s)["left"] == 99
    assert score("song", {"title": "Song Remix", "channel": ""}) < score(
        "song", {"title": "Song", "channel": ""}
    )


def service():
    server = Services.__new__(Services)
    server.s = initial()
    server.s.update(rewardId="w", account=dict(id="o"))
    server.save = lambda: None
    server.helix = AsyncMock(return_value=[])
    server.youtube = AsyncMock(return_value=result())
    return server


def test_duplicate_and_retry():
    server = service()
    e = dict(
        id="r",
        reward=dict(id="w", cost=500),
        user_name="u",
        user_id="9",
        user_input=LINK,
        redeemed_at="2026-01-01T10:00:00Z",
    )
    for _ in range(2):
        asyncio.run(server.receive(e))
    assert len(server.s["history"]) == 1
    b = server.s["billing"]["r"]
    assert b["target"] == "CANCELED"
    asyncio.run(server.settle("r", b))
    assert b["state"] == "Ошибка"
    server.helix = AsyncMock(return_value=[dict(status="CANCELED")])
    asyncio.run(server.settle("r", b))
    assert b["state"] == "CANCELED" and server.helix.await_count == 1


def test_refund():
    server = service()
    b = dict(target="CANCELED", owner="o", reward="w")
    server.s["history"] = [base()]
    server.helix = AsyncMock(
        side_effect=[[dict(status="UNFULFILLED")], [dict(status="CANCELED")]]
    )
    asyncio.run(server.settle("r", b))
    assert b["state"] == "CANCELED" and server.helix.await_args.args[1] == "PATCH"
