import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const home = mkdtempSync(join(tmpdir(), "camca-"));
const server = spawn(
  ".venv/Scripts/python.exe",
  [
    "-c",
    "import app,uvicorn;from test_player import fake_api;from test_music import result,base;from music import metadata;app.Services.youtube=staticmethod(fake_api(['replacement']));app.enqueue(app.s,base()|metadata(result()['items'][0]));app.replay(app.s,app.current());app.ORIGIN='http://127.0.0.1:18765';print(app.admin,flush=True);uvicorn.run(app.app,host='127.0.0.1',port=18765,access_log=False)",
  ],
  {
    env: { ...process.env, CAMCA_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
let browser;
try {
  const key = await new Promise((r) =>
    server.stdout.once("data", (d) => r(d.toString().trim())),
  );
  for (let i = 0; i < 80; i++) {
    try {
      await fetch("http://127.0.0.1:18765/");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 950 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.addInitScript(() => {
    window.calls = [];
    window.YT = {
      Player: class {
        constructor(el, opts) {
          window.y = this;
          this.n = 0;
          setTimeout(() => opts.events.onReady({ target: this }), 10);
        }
        playVideo() {
          window.calls.push(["play", this.level, this.muted]);
        }
        pauseVideo() {
          window.calls.push(["pause"]);
        }
        setVolume(n) {
          this.level = n;
        }
        mute() {
          this.muted = true;
        }
        unMute() {
          this.muted = false;
        }
        getCurrentTime() {
          return this.n;
        }
        seekTo(n) {
          this.n = n;
        }
        destroy() {}
      },
    };
  });
  const base = "http://127.0.0.1:18765";
  await page.goto(base + "/#" + key);
  await page.waitForFunction(() => window.calls.length);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["play", 65, false],
  ]);
  let writes = 0;
  await page.route("**/api", async (route) => {
    const d = route.request().postDataJSON();
    if (d.a === "cfg" && d.data.volume !== undefined) {
      writes++;
      await new Promise((r) => setTimeout(r, 80));
    }
    await route.continue();
  });
  const range = page.getByLabel("Громкость", { exact: true });
  const box = await range.boundingBox();
  await page.mouse.move(box.x + box.width * 0.65, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x, box.y + 2, { steps: 5 });
  assert.deepEqual(
    await page.evaluate(() => [window.y.level, window.y.muted]),
    [0, true],
  );
  await page.mouse.up();
  await page.waitForTimeout(500);
  assert.equal(await range.inputValue(), "0");
  assert(writes >= 1);
  writes = 0;
  await range.evaluate((el) => {
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    for (const n of [10, 23, 48, 31, 12, 0]) {
      set.call(el, String(n));
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  assert.equal(writes, 0);
  await page.waitForTimeout(500);
  assert.equal(writes, 1);
  await range.hover();
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => window.y.level === 2 && !window.y.muted);
  const enter = async (p, n) => {
    await p.getByTitle("Ввести громкость").click();
    const field = p.getByLabel("Процент громкости");
    await field.fill(String(n));
    await field.press("Enter");
  };
  await enter(page, 47);
  await page.getByTitle("Звук", { exact: true }).click();
  await page.waitForFunction(() => window.y.muted);
  await enter(page, 81);
  assert(await page.evaluate(() => window.y.muted));
  await page.getByTitle("Звук", { exact: true }).click();
  await page.waitForFunction(() => window.y.level === 47 && !window.y.muted);
  await page.waitForTimeout(500);
  assert.equal(await range.inputValue(), "47");
  const compact = await browser.newPage();
  await compact.goto(base + "/compact#" + key);
  await enter(compact, 29);
  await page.waitForFunction(() => window.y.level === 29);
  const seek = page.getByLabel("Перемотка", { exact: true });
  await seek.fill("85");
  assert.equal(await page.evaluate(() => window.y.n), 85);
  await page.waitForTimeout(600);
  assert.equal(
    await compact.getByLabel("Перемотка", { exact: true }).inputValue(),
    "85",
  );
  await compact.getByLabel("Перемотка", { exact: true }).fill("45");
  await page.waitForFunction(() => window.y.n === 45);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["play", 65, false],
  ]);
  await page.reload();
  await page.waitForFunction(() => window.calls.length);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["play", 29, false],
  ]);
  await enter(compact, 0);
  await page.waitForFunction(() => window.y.muted && window.y.level === 0);
  await page.evaluate(async () => {
    await fetch("/api", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + sessionStorage.keyToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ a: "ended", id: "1" }),
    });
  });
  await page.waitForFunction(() => window.calls.length === 2);
  assert.deepEqual(await page.evaluate(() => window.calls[1]), [
    "play",
    0,
    true,
  ]);
  await page.reload();
  await page.waitForFunction(() => window.calls.length);
  assert.deepEqual(await page.evaluate(() => window.calls[0]), [
    "play",
    0,
    true,
  ]);
  assert.deepEqual(errors, []);
  console.log("Volume and seek OK");
} finally {
  await browser?.close();
  server.kill();
}
