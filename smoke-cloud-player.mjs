import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const origin = "https://camca-yt-check.pages.dev";
const state = JSON.parse(
  execFileSync(".venv/Scripts/python.exe", [
    "-c",
    "import json;from music import initial;print(json.dumps(initial()))",
  ]),
);
const orders = Array.from({ length: 12 }, (_, i) => ({
  id: "order-" + i,
  video: "video-" + i,
  title: "Трек " + i,
  channel: "Test",
  user: "Viewer",
  seconds: 200,
  cost: 500,
  views: 100000,
}));
Object.assign(state, {
  queue: [...orders],
  quota: { left: 100 },
  revision: 1,
  status: {},
  moderators: [],
  widgetKey: "test-widget",
});
const sockets = new Set();
const requests = [];
const diagnostics = [];
let closeActive;
let playerKey = 0;
const broadcast = () => {
  const master = [...sockets].find(
    (s) => s.kind === (state.output === "obs" ? "widget" : "player"),
  );
  for (const { socket, kind, key } of sockets) {
    const data =
      kind === "widget"
        ? {
            widget: { ...state.widget, mode: "С клипом" },
            track: state.queue[0],
            master: key === master?.key,
            playerKey: key === master?.key ? key : null,
            queue: key === master?.key ? state.queue.slice(0, 1) : [],
            sound: state.cfg,
            seek: state.seek,
            pos: state.pos,
            paused: state.paused,
            playing: state.playing,
          }
        : {
            ...state,
            owner: true,
            master: key && key === master?.key,
            playerKey: key === master?.key ? key : null,
          };
    socket.send(JSON.stringify(data));
  }
};

const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: 860, height: 900 },
  });
  await context.addInitScript(() => {
    window.calls = [];
    window.YT = {
      Player: class {
        constructor(node, { events }) {
          window.yt = this;
          this.events = events;
          this.position = 0;
          this.state = -1;
          window.calls.push(["create"]);
          setTimeout(() => events.onReady({ target: this }), 0);
        }
        change(state) {
          this.state = state;
          this.events.onStateChange({ target: this, data: state });
        }
        loadVideoById({ videoId, startSeconds }) {
          window.calls.push(["load", videoId, this.level, this.silent]);
          this.video = videoId;
          this.position = startSeconds;
          this.change(1);
        }
        cueVideoById({ videoId, startSeconds }) {
          this.video = videoId;
          this.position = startSeconds;
          this.change(5);
        }
        getPlayerState() {
          return this.state;
        }
        getVideoUrl() {
          return "https://www.youtube.com/watch?v=" + this.video;
        }
        getCurrentTime() {
          return this.position;
        }
        playVideo() {
          window.calls.push(["play"]);
          this.change(1);
        }
        pauseVideo() {
          this.change(2);
        }
        stopVideo() {
          this.change(-1);
        }
        setVolume(value) {
          this.level = value;
        }
        mute() {
          this.silent = true;
        }
        unMute() {
          this.silent = false;
        }
        seekTo(value) {
          this.position = value;
        }
        destroy() {
          window.calls.push(["destroy"]);
        }
      },
    };
  });
  await context.routeWebSocket(/\/ws(\?|$)/, (socket) => {
    const params = new URL(socket.url()).searchParams;
    const kind = params.has("player")
      ? "player"
      : params.has("widget")
        ? "widget"
        : "panel";
    const connection = {
      socket,
      kind,
      key: String(++playerKey),
    };
    sockets.add(connection);
    if (kind === "player") closeActive = () => socket.close({ code: 1012 });
    socket.onClose(() => {
      sockets.delete(connection);
      broadcast();
    });
    socket.onMessage((raw) => {
      const event = JSON.parse(raw);
      if (
        event.type === "event" &&
        event.a === "ended" &&
        event.id === state.queue[0]?.id
      ) {
        state.queue.shift();
        state.pos = 0;
        broadcast();
      }
      if (event.type === "playback") {
        diagnostics.push(event);
        state.playing = event.state === "playing";
        state.playback = event;
        broadcast();
      }
    });
    broadcast();
  });
  await context.route("**/*", async (route) => {
    if (
      !route
        .request()
        .url()
        .startsWith(origin + "/")
    )
      return route.abort();
    const { pathname } = new URL(route.request().url());
    if (pathname === "/session")
      return route.fulfill({ json: { owner: true } });
    if (pathname === "/api") {
      const d = route.request().postDataJSON();
      requests.push(d);
      if (
        ["ended", "next", "refund"].includes(d.a) &&
        d.id === state.queue[0]?.id
      ) {
        state.queue.shift();
        state.pos = 0;
      } else if (d.a === "seek") {
        state.pos = d.value;
        state.seek = String(state.revision);
      } else if (d.a === "cfg") Object.assign(state.cfg, d.data);
      else if (d.a === "play" || d.a === "pause")
        state.paused = d.a === "pause";
      state.revision++;
      broadcast();
      return route.fulfill({ json: { revision: state.revision } });
    }
    return route.fulfill({
      path:
        "cloud-dist" +
        (pathname.startsWith("/assets/") ? pathname : "/index.html"),
    });
  });
  const errors = [];
  context.on("page", (page) =>
    page.on("pageerror", (e) => errors.push(e.message)),
  );
  const panel = await context.newPage();
  await panel.goto(origin);
  const player = panel;
  const waitVideo = (video) =>
    player.waitForFunction(
      (id) => window.yt?.video === id && window.yt.state === 1,
      video,
      { timeout: 6000 },
    );
  await waitVideo(orders[0].video);
  for (let i = 0; i < 10; i++) {
    await player.evaluate(() => {
      window.yt.change(0);
      window.yt.change(0);
    });
    await waitVideo(orders[i + 1].video);
  }
  assert.equal(requests.filter((d) => d.a === "ended").length, 10);
  assert.deepEqual(
    await player.evaluate(() =>
      window.calls.filter((c) => c[0] === "create" || c[0] === "destroy"),
    ),
    [["create"]],
  );

  await panel.locator("aside").getByRole("button", { name: "История" }).click();
  await panel
    .locator("aside")
    .getByRole("button", { name: "Настройки" })
    .click();
  await player.evaluate(() => window.dispatchEvent(new Event("blur")));
  await waitVideo(orders[10].video);
  await player.evaluate(() => {
    window.yt.change(3);
    window.yt.events.onAutoplayBlocked();
  });
  await player
    .getByText("Браузер заблокировал автозапуск.", { exact: false })
    .first()
    .waitFor();
  assert.equal(
    requests.some((d) => d.a === "failed"),
    false,
  );
  await player
    .getByRole("button", { name: "Воспроизвести", exact: true })
    .click();
  await waitVideo(orders[10].video);
  assert(diagnostics.some((e) => e.state === "buffering"));
  assert(diagnostics.some((e) => e.state === "blocked"));
  await player.evaluate(() => window.yt.change(2));
  assert(requests.every((d) => d.a !== "failed"));
  await player.waitForFunction(() => window.yt.state === 2);
  await player.locator("button.round").first().click();
  await waitVideo(orders[10].video);
  const manualPauses = requests.filter((d) => d.a === "pause").length;
  assert.equal(manualPauses, 1);

  await player.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await player.waitForFunction(() => window.yt.state === 2);
  assert.equal(requests.filter((d) => d.a === "pause").length, manualPauses);
  await player.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitVideo(orders[10].video);
  await player.getByRole("button", { name: "+10 сек" }).click();
  await player.waitForFunction(() => window.yt.position === 10);
  await player.getByRole("slider", { name: "Громкость" }).fill("0");
  await player.waitForFunction(() => window.yt.level === 0 && window.yt.silent);
  await player.getByRole("button", { name: "Следующий" }).click();
  await waitVideo(orders[11].video);
  closeActive();
  await player.waitForFunction(() => window.yt.state === 2);
  await waitVideo(orders[11].video);
  assert.equal(
    await player.evaluate(
      () => window.calls.filter((c) => c[0] === "create").length,
    ),
    1,
  );
  const obs = await context.newPage();
  await obs.goto(origin + "/widget#test-widget");
  await obs.getByText(orders[11].title, { exact: true }).waitFor();
  assert.equal(await obs.evaluate(() => !!window.yt), false);
  state.output = "obs";
  state.pos = 32;
  broadcast();
  await player.waitForFunction(() => window.yt.state === 2);
  await obs.waitForFunction(
    () => window.yt?.state === 1 && window.yt.position === 32,
  );
  await panel.close();
  state.queue.push(orders[0]);
  await obs.evaluate(() => window.yt.change(0));
  await obs.waitForFunction(
    () => window.yt.video === "video-0" && window.yt.state === 1,
  );
  assert.equal(
    await obs.evaluate(
      () => window.calls.filter((c) => c[0] === "create").length,
    ),
    1,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Cloud browser test OK: 10 transitions, single player, navigation, blur, hidden/visible, buffering, blocked autoplay, seek, mute, skip, reconnect and OBS.",
  );
} finally {
  await browser.close();
}
