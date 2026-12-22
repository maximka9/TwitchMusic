import asyncio
from unittest.mock import AsyncMock, Mock
import pytest
from test_music import base, result, ID
from test_oauth import panel
from music import metadata, enqueue, quota


def setup_order(panel):
    track = base() | metadata(result()["items"][0])
    panel.s["cfg"].update(accepting=True)
    enqueue(panel.s, track)
    panel.api.failures = 0
    return track


def failed(panel, t, code):
    return panel.action(dict(a="failed", id=t["id"], video=t["video"], code=code))


def fake_api(ids):
    async def youtube(path, **params):
        if path == "search":
            return {"items": [{"id": {"videoId": v}} for v in ids]}
        assert ID not in params["id"]
        items = []
        for vid in params["id"].split(","):
            item = result()["items"][0]
            item["id"] = vid
            if vid == "long":
                item["contentDetails"]["duration"] = "PT5M"
            if vid == "other":
                item["snippet"]["title"] = "Different"
            if vid == "blocked":
                item["status"]["embeddable"] = False
            items.append(item)
        return {"items": items}

    return AsyncMock(side_effect=youtube)


@pytest.mark.parametrize("code", [2, 100, 101, 150])
def test_specific_errors(panel, code):
    panel.api.youtube = fake_api([])
    for i in range(4):
        t = setup_order(panel)
        t.update(id=str(i), rid=str(i))
        asyncio.run(failed(panel, t, code))
        assert panel.s["billing"][str(i)]["target"] == "CANCELED"
        assert str(code) in panel.s["history"][0]["reason"]
    assert panel.api.failures == 0 and not panel.api.status.get("outage")
    assert panel.s["cfg"]["accepting"]
    assert panel.api.youtube.await_count == (1 if code in (101, 150) else 0)


def test_replace_then_end(panel):
    t = setup_order(panel)
    original = t.copy()
    panel.api.youtube = fake_api([ID, "blocked", "other", "long", "match"])
    asyncio.run(failed(panel, t, 150))
    assert t["video"] == "match" and panel.current() is t
    assert all(
        t[k] == original[k]
        for k in ("at", "user", "userId", "cost", "rid", "id", "rewardId")
    )
    asyncio.run(failed(panel, original, 150))
    assert not panel.s["history"] and not panel.s["billing"]
    asyncio.run(panel.action(dict(a="ended", id=t["id"], video=t["video"])))
    assert panel.s["billing"]["r"]["target"] == "FULFILLED"
    assert panel.s["history"][0]["errors"][0]["code"] == 150


def test_exhaustion(panel):
    t = setup_order(panel)
    following = dict(t, id="other", rid="next", video="next")
    enqueue(panel.s, following)
    panel.api.youtube = fake_api([ID, "a", "a", "b", "c", "d", "e", "f"])
    for vid in "abcde":
        asyncio.run(failed(panel, t, 101))
        assert t["video"] == vid
        assert not panel.s["billing"]
    asyncio.run(failed(panel, t, 150))
    assert panel.current() is following
    assert panel.s["billing"]["r"]["target"] == "CANCELED"
    assert len(panel.s["history"]) == 1
    assert panel.api.youtube.await_count == 2


@pytest.mark.parametrize("disabled", [True, False])
def test_disabled_and_quota(panel, disabled):
    t = setup_order(panel)
    panel.api.youtube = fake_api(["x"])
    if disabled:
        panel.s["cfg"]["alternatives"] = False
    else:
        quota(panel.s)["left"] = 0
    asyncio.run(failed(panel, t, 150))
    panel.api.youtube.assert_not_awaited()
    assert panel.s["billing"]["r"]["target"] == "CANCELED"


def test_pending_and_late_result(panel):
    async def run():
        t = setup_order(panel)
        started = asyncio.Event()
        resume = asyncio.Event()

        async def youtube(path, **kw):
            started.set()
            await resume.wait()
            return {"items": []}

        panel.api.youtube = youtube
        task = asyncio.create_task(failed(panel, t, 150))
        await started.wait()
        await failed(panel, t, 150)
        assert not panel.s["billing"] and panel.current() is t
        panel.control("skip")
        resume.set()
        await task
        assert panel.s["billing"]["r"]["target"] == "FULFILLED"
        assert len(panel.s["history"]) == 1

    asyncio.run(run())


def test_general_failure(panel):
    t = setup_order(panel)
    panel.api.failure = Mock()
    asyncio.run(failed(panel, t, 0))
    panel.api.failure.assert_called_once()


def test_special_title_fallback(panel):
    track = setup_order(panel)
    track.update(title="FL@GMAN", channel="Release - Topic")
    queries = []

    async def lookup(path, **params):
        assert not panel.s["billing"]
        if path == "search":
            queries.append(params["q"])
            ids = [ID, "bad"] if len(queries) < 3 else ["bad", "good", "good"]
            return {"items": [{"id": {"videoId": v}} for v in ids]}
        item = result()["items"][0]
        item["id"] = params["id"]
        assert item["id"] in ("bad", "good")
        item["snippet"].update(title="FL GMAN", channelTitle="Release")
        if item["id"] == "bad":
            item["contentDetails"]["duration"] = "PT6M"
        return {"items": [item]}

    panel.api.youtube = lookup
    asyncio.run(failed(panel, track, 150))
    plan = track["replacement"]
    assert queries == ["Release FL@GMAN", "FL@GMAN", "FLAGMAN"]
    assert plan["queries"][3] == "FL GMAN"
    assert plan["title"] == "FL@GMAN" and plan["video"] == ID
    assert "длительности" in plan["attempts"][0]["rejected"]["bad"]
    assert track["video"] == "good" and track["rid"] == "r" and not panel.s["billing"]


def test_query_cap_and_cache(panel):
    panel.s["cfg"]["alternativeQueries"] = 2
    panel.api.youtube = fake_api([])
    for n in range(2):
        t = setup_order(panel)
        t.update(title="FL@GMAN", channel="Release - Topic", rid=str(n), id=str(n))
        asyncio.run(failed(panel, t, 101))
        assert len(t["replacement"]["attempts"]) == 2
        assert panel.s["billing"][str(n)]["target"] == "CANCELED"
    assert panel.api.youtube.await_count == 2
