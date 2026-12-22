import asyncio
import json
from test_oauth import panel
from test_music import result, base
from music import metadata, enqueue


def test_volume_hotkeys_and_chat(panel):
    c = panel.s["cfg"]
    panel.control("up")
    assert c["volume"] == 70
    panel.control("down")
    panel.control("mute")
    assert c["mute"] and c["lastVolume"] == 65
    panel.s["account"] = {"id": "9"}
    panel.api.cool = {}
    panel.api.save = panel.save
    event = {"message": {"text": "!volume 32"}, "chatter_user_id": "9", "badges": []}
    asyncio.run(panel.api.command(event))
    assert c["mute"] and c["volume"] == 32
    panel.control("mute")
    assert not c["mute"] and c["volume"] == 65
    panel.api.cool.clear()
    asyncio.run(panel.api.command(event))
    assert c["volume"] == c["lastVolume"] == 32
    asyncio.run(panel.action({"a": "cfg", "data": {"volume": 0}}))
    saved = json.loads(
        panel.db.execute("SELECT data FROM settings WHERE id=1").fetchone()[0]
    )
    assert saved["cfg"]["volume"] == 0 and saved["cfg"]["lastVolume"] == 32
    panel.control("mute")
    assert c["volume"] == 32 and not c["mute"]


def test_stale_writes_and_seek(panel):
    t = base() | metadata(result()["items"][0])
    enqueue(panel.s, t)

    def send(a, **fields):
        return asyncio.run(
            panel.action(
                dict(a=a, client="one", id=t["id"], video=t["video"], **fields)
            )
        )

    send("cfg", data={"volume": 23}, sequence=2)
    send("cfg", data={"volume": 79}, sequence=1)
    assert panel.s["cfg"]["volume"] == 23
    send("seek", value=60, sequence=4)
    send("seek", value=8, sequence=3)
    send("tick", value=1)
    assert panel.s["pos"] == 60
    send("tick", value=61, seek=panel.s["seek"])
    assert panel.s["pos"] == 61
    enqueue(panel.s, dict(t, id="other"), "now")
    send("seek", value=101, sequence=5)
    assert panel.s["pos"] == 0
    assert panel.s["cfg"]["volume"] == 23
