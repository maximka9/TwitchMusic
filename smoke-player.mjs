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
    "import app,uvicorn;from test_player import fake_api;from test_music import result,base;from music import metadata;app.Services.youtube=staticmethod(fake_api(['replacement']));app.enqueue(app.s,base()|metadata(result()['items'][0]));app.ORIGIN='http://127.0.0.1:18765';print(app.admin,flush=True);uvicorn.run(app.app,host='127.0.0.1',port=18765,access_log=False)",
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
    window.attempts = [];
    window.YT = {
      Player: class {
        constructor(el, opts) {
          window.attempts.push(opts.videoId);
          if (window.attempts.length === 1)
            setTimeout(() => opts.events.onError({ data: 150 }), 100);
          else window.finish = () => opts.events.onError({ data: 100 });
        }
        destroy() {}
      },
    };
  });
  await page.goto("http://127.0.0.1:18765/#" + key);
  await page.waitForFunction(() => window.attempts.length === 2);
  assert.deepEqual(await page.evaluate(() => window.attempts), [
    "dQw4w9WgXcQ",
    "replacement",
  ]);
  await page
    .locator(".playing")
    .getByText(/YouTube 150/)
    .waitFor();
  await page.evaluate(() => window.finish());
  await page.waitForSelector(".art");
  await page.locator("aside [title='История']").click();
  await page.locator("article summary").filter({hasText:/найдено 1/}).waitFor();
  await page.locator("article details summary").click();
  await page
    .locator("article details")
    .getByText(/replacement · YouTube 100/)
    .waitFor();
  assert.deepEqual(errors, []);
  console.log("Player replacement and history OK");
} finally {
  await browser?.close();
  server.kill();
}
