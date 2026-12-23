import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { verify, origin, digest, safeWidget } from "./security.ts";
import { action } from "./actions.ts";
import { Twitch, rewardEvent } from "./twitch.ts";
import {
  Youtube,
  parse,
  variants,
  finish,
  duplicate,
  enqueue,
  quota,
} from "./music.ts";
const state = () => ({
  cfg: {
    volume: 40,
    mute: false,
    lastVolume: 40,
    auto: true,
    alternatives: true,
    alternativeQueries: 5,
    accepting: true,
    search: true,
    repeat: 60,
    minimum: 30,
    maximum: 360,
  },
  widget: { mode: "Стандартный" },
  account: { id: "99" },
  client: "client",
  rewardId: "reward",
  moderators: ["88"],
  queue: [],
  pending: [],
  blocks: [],
  history: [],
  favorites: [],
  billing: {},
  cache: {},
  quota: {},
  lists: {},
  status: {},
  revision: 1,
  active: false,
  pos: 0,
});
const track = () => ({
  id: "order",
  video: "-owlJQrcQUg",
  title: "FL@GMAN",
  user: "viewer",
  channel: "Release - Topic",
  cost: 500,
  seconds: 190,
  at: 1,
  rid: "rid",
  rewardId: "reward",
  owner: "99",
});
function signed(body, stamp = new Date().toISOString()) {
  const id = "id1",
    mac = createHmac("sha256", "test")
      .update(id + stamp + body)
      .digest("hex");
  return new Headers({
    "Twitch-Eventsub-Message-Id": id,
    "Twitch-Eventsub-Message-Timestamp": stamp,
    "Twitch-Eventsub-Message-Signature": "sha256=" + mac,
    "Twitch-Eventsub-Message-Type": "webhook_callback_verification",
  });
}
test("Webhook requires signed original bytes and fresh timestamp", async () => {
  assert(await verify(signed("{}"), "{}", "test"));
  assert(!(await verify(signed("{}"), "{ }", "test")));
  assert(
    !(await verify(signed("{}", new Date(0).toISOString()), "{}", "test")),
  );
});
test("direct links, normalized titles and budget", async () => {
  assert.equal(
    parse("https://music.youtube.com/watch?v=-owlJQrcQUg&list=x").video,
    track().video,
  );
  assert.throws(() => parse("https://youtube.com.fake/watch?v=-owlJQrcQUg"));
  assert.deepEqual(variants("FL@GMAN").slice(0, 3), [
    "FL@GMAN",
    "FLAGMAN",
    "FL GMAN",
  ]);
  const s = state(),
    yt = new Youtube(s, "");
  let calls = 0;
  yt.get = async () => {
    calls++;
    return [{ id: { videoId: "video" } }];
  };
  await yt.ids("Title");
  await yt.ids("title");
  assert.equal(calls, 1);
  assert.equal(s.quota.left, 99);
  quota(s).left = 0;
  await assert.rejects(yt.ids("other"));
});
test("150 keeps order through alternatives, excludes duplicates, refunds once", async () => {
  const s = state(),
    t = track(),
    yt = new Youtube(s, "");
  enqueue(s, t);
  let n = 0;
  yt.ids = async () => (++n === 1 ? [t.video] : ["new", "new"]);
  yt.details = async (ids) =>
    ids.length
      ? [{ title: "FLAGMAN", channel: "Release", video: "new", seconds: 193 }]
      : [];
  await action(s, { a: "failed", code: 150, id: t.id }, yt, true);
  assert.equal(t.video, "new");
  assert.equal(t.rid, "rid");
  assert.equal(t.cost, 500);
  assert.equal(t.replacement.title, "FL@GMAN");
  assert.equal(n, 2);
  assert.equal(s.billing.rid, undefined);
  await action(s, { a: "failed", code: 101, id: t.id }, yt, true);
  assert.equal(s.billing.rid.target, "CANCELED");
  assert.equal(s.history.length, 1);
  assert(!s.status.outage);
});
test("redeliveries and retries do not duplicate orders or repeat successful PATCH", async () => {
  const s = state(),
    t = track(),
    tw = new Twitch(s, {}, {});
  s.active = true;
  enqueue(s, t);
  assert(duplicate(s, t.rid));
  await tw.receive({ id: "rid" }, null);
  assert.equal(s.queue.length, 1);
  finish(s, t, "Пропущен", true);
  let patches = 0,
    status = "UNFULFILLED";
  tw.ask = async (path, p, body) => {
    if (body) {
      patches++;
      status = body.status;
    }
    return { data: [{ status }] };
  };
  await tw.settle(t.rid, s.billing.rid);
  await tw.settle(t.rid, s.billing.rid);
  assert.equal(patches, 1);
  assert.equal(s.billing.rid.state, "CANCELED");
});
test("same reward is paused without main panels", async () => {
  const s = state(),
    tw = new Twitch(s, {}, {});
  s.active = true;
  const calls = [];
  tw.ask = async (path, p, body, method) =>
    calls.push([p.id, body.is_paused, method]);
  await tw.sync(true);
  await tw.sync(false);
  await tw.sync(false);
  assert.deepEqual(calls, [
    ["reward", false, "PATCH"],
    ["reward", true, "PATCH"],
  ]);
});
test("moderator cannot grant access, widget contains no secrets, playback independent from volume", async () => {
  const s = state();
  enqueue(s, track());
  await assert.rejects(action(s, { a: "moderators", ids: ["1"] }, null, false));
  await action(s, { a: "cfg", data: { volume: 0 } }, null, false);
  assert.equal(s.paused, false);
  await action(s, { a: "seek", id: "order", value: 27 }, null, false);
  assert.equal(safeWidget(s, true).pos, 27);
  assert.equal(safeWidget(s, true).track.rid, undefined);
  assert.equal(safeWidget(s, true).cfg, undefined);
});
test("Pages middleware, D1, real hibernating WebSockets and webhook challenge", async () => {
  const { outputFiles } = await build({
    stdin: {
      contents:
        'import {onRequest} from "./functions/_middleware.ts";export {Room} from "./cloud/room.ts";export default {fetch(request,env){return onRequest({request,env,next:()=>new Response("static")})}}',
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    external: ["cloudflare:workers"],
    write: false,
  });
  const mf = new Miniflare({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-07-30",
    d1Databases: ["DB"],
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
    bindings: { WEBHOOK_SECRET: "test", TWITCH_SECRET: "fake" },
    outboundService: async (request) => {
      const u = new URL(request.url);
      if (u.pathname === "/oauth2/token") {
        const p = new URLSearchParams(await request.text());
        assert.equal(p.get("redirect_uri"), origin + "/callback");
        return Response.json({
          access_token: "test-access",
          scope: ["channel:manage:redemptions"],
        });
      }
      if (u.pathname === "/helix/users")
        return Response.json({ data: [{ id: "99" }] });
      if (
        u.pathname === "/helix/channel_points/custom_rewards" &&
        u.searchParams.get("id") === "reward"
      )
        return Response.json({ data: [{ id: "reward" }] });
      return new Response(null, { status: 403 });
    },
  });
  const sockets = [];
  try {
    const db = await mf.getD1Database("DB");
    await db.exec(
      readFileSync("migrations/0001_cloud.sql", "utf8")
        .replace(/^\uFEFF/, "")
        .trim(),
    );
    await db
      .prepare("INSERT INTO state VALUES(1,?)")
      .bind(JSON.stringify(state()))
      .run();
    await db
      .prepare("INSERT INTO sessions VALUES(?,?,?)")
      .bind(await digest("session"), "99", Date.now() + 60000)
      .run();
    const req = (path, init) =>
      mf.dispatchFetch(origin + path, { redirect: "manual", ...init });
    assert.equal((await req("/session")).status, 401);
    const cookie = "__Host-camca=session";
    assert.equal((await req("/session", { headers: { cookie } })).status, 200);
    assert.equal((await req("/callback?state=bad&code=x")).status, 403);
    assert.equal(
      (
        await req("/api", {
          method: "POST",
          headers: { cookie, origin: "https://other.invalid" },
          body: "{}",
        })
      ).status,
      403,
    );
    const start = await req("/login");
    const nonce = new URL(start.headers.get("location")).searchParams.get(
      "state",
    );
    const callback = await req("/callback?state=" + nonce + "&code=ok", {
      headers: { cookie: start.headers.get("set-cookie").split(";")[0] },
    });
    assert.equal(callback.headers.get("location"), origin + "/settings");
    assert.match(callback.headers.get("set-cookie"), /__Host-camca=/);
    const chat = JSON.stringify({
      subscription: {
        type: "channel.chat.message",
        transport: { callback: origin + "/eventsub" },
      },
      event: { message: { text: "hello" } },
    });
    const headers = signed(chat);
    headers.set("Twitch-Eventsub-Message-Type", "notification");
    assert.equal(
      (
        await req("/eventsub", {
          method: "POST",
          headers: Object.fromEntries(headers),
          body: chat,
        })
      ).status,
      204,
    );
    const body = JSON.stringify({
      challenge: "works",
      subscription: {
        id: "sub",
        type: rewardEvent,
        transport: { callback: origin + "/eventsub" },
        condition: { broadcaster_user_id: "99", reward_id: "reward" },
      },
    });
    const hook = () =>
      req("/eventsub", {
        method: "POST",
        headers: Object.fromEntries(signed(body)),
        body,
      });
    assert.equal(await (await hook()).text(), "works");
    await hook();
    assert.equal(
      (await db.prepare("SELECT COUNT(*) AS n FROM inbox").first()).n,
      1,
    );
    async function connect(path, headers) {
      const r = await req(path, {
        headers: { ...headers, origin, Upgrade: "websocket" },
      });
      assert.equal(r.status, 101);
      const ws = r.webSocket;
      sockets.push(ws);
      const first = new Promise((resolve) =>
        ws.addEventListener("message", (e) => resolve(JSON.parse(e.data)), {
          once: true,
        }),
      );
      ws.accept();
      return first;
    }
    const a = await connect("/ws", { cookie }),
      b = await connect("/ws", { cookie });
    assert(a.master);
    assert(!b.master);
    assert.equal(
      (await req("/ws?widget=1", { headers: { Upgrade: "websocket", origin } }))
        .status,
      403,
    );
    const widget = await connect("/ws?widget=1", {
      "Sec-WebSocket-Protocol": a.widgetKey,
    });
    assert.equal(widget.cfg, undefined);
    assert.equal(widget.widgetKey, undefined);
    const command = (d) =>
      req("/api", {
        method: "POST",
        headers: { cookie, origin },
        body: JSON.stringify(d),
      });
    const token = "a".repeat(64),
      auth = { Authorization: "Bearer " + token };
    const rejected = async () =>
      assert.equal(
        (
          await req("/ws?desktop=1", {
            headers: { ...auth, origin, Upgrade: "websocket" },
          })
        ).status,
        403,
      );
    await rejected();
    assert.equal(
      (await command({ a: "pair", hash: await digest(token) })).status,
      200,
    );
    const device = await connect("/ws?desktop=1", auth);
    assert(!device.active);
    assert.equal(device.cfg, undefined);
    assert.equal(device.widgetKey, undefined);
    const desktop = sockets.at(-1);
    const next = () =>
      new Promise((resolve) =>
        desktop.addEventListener(
          "message",
          (e) => resolve(JSON.parse(e.data)),
          { once: true },
        ),
      );
    let msg = next();
    desktop.send(JSON.stringify({ catalog: [["b".repeat(64), "Song", 123]] }));
    await msg;
    msg = next();
    assert.equal(
      (await command({ a: "output", value: "desktop" })).status,
      200,
    );
    assert((await msg).active);
    msg = next();
    assert.equal(
      (await command({ a: "add", query: "Song", place: "now" })).status,
      200,
    );
    const track = await msg;
    assert.equal(track.title, "Song");
    assert.equal(track.desktop, true);
    const event = { id: track.id, video: track.video, seek: track.seek };
    msg = next();
    desktop.send(
      JSON.stringify({ ...event, engine: "playing", value: 12, seconds: 123 }),
    );
    assert.equal((await msg).pos, 12);
    const clear = new Promise((resolve) =>
      desktop.addEventListener("message", function listener(e) {
        if (!JSON.parse(e.data).id) {
          desktop.removeEventListener("message", listener);
          resolve();
        }
      }),
    );
    desktop.send(JSON.stringify({ ...event, a: "ended" }));
    desktop.send(JSON.stringify({ ...event, a: "ended" }));
    await clear;
    assert.equal(
      (await db.prepare("SELECT count(*) n FROM history").first()).n,
      1,
    );
    await command({ a: "unpair" });
    await rejected();
    await command({ a: "output", value: "browser" });
    const rotate = await req("/api", {
      method: "POST",
      headers: { cookie, origin },
      body: JSON.stringify({ a: "rotate" }),
    });
    assert.equal(rotate.status, 200);
    assert.equal(
      (
        await req("/ws?widget=1", {
          headers: {
            Upgrade: "websocket",
            origin,
            "Sec-WebSocket-Protocol": a.widgetKey,
          },
        })
      ).status,
      403,
    );
    const change = await req("/api", {
      method: "POST",
      headers: { cookie, origin },
      body: JSON.stringify({ a: "cfg", data: { volume: 12 } }),
    });
    assert.equal(change.status, 200);
    assert.equal(
      JSON.parse((await db.prepare("SELECT data FROM state").first()).data).cfg
        .volume,
      12,
    );
  } finally {
    for (const ws of sockets) ws.close();
    await mf.dispose();
  }
});
