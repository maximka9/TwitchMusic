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
    "import app,uvicorn;app.ORIGIN='http://127.0.0.1:18765';print(app.admin,flush=True);uvicorn.run(app.app,host='127.0.0.1',port=18765,access_log=False)",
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
  await page.goto("http://127.0.0.1:18765/#" + key);
  await page.waitForSelector(".playing");
  await page.waitForTimeout(500);
  await page.screenshot({ path: "build/home.png" });
  for (const title of [
    "История",
    "Избранное",
    "Плейлисты",
    "Модерация",
    "Виджет OBS",
    "Статистика",
    "Настройки",
    "Главная",
  ]) {
    await page.locator("aside [title='" + title + "']").click();
    await page
      .getByRole("heading", { name: title, exact: true })
      .first()
      .waitFor();
  }
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: "build/mobile.png" });
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= 360),
  );
  await page.locator('[title="Экстренный стоп"]').click();
  await page
    .getByText(/Возобновить/)
    .first()
    .click();
  const wav = Buffer.alloc(44 + 16000 * 15);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  await page
    .locator("input[type=file]")
    .setInputFiles({ name: "test.wav", mimeType: "audio/wav", buffer: wav });
  await page.waitForSelector("video");
  await page.locator(".sound input[type=range]").fill("0");
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v.muted && v.volume === 0;
  });
  await page.locator(".sound input[type=range]").fill("37");
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return !v.muted && v.volume === 0.37;
  });
  const widget = await browser.newPage();
  await widget.goto("http://127.0.0.1:18765/widget");
  await widget.getByText("test.wav").waitFor({ timeout: 5000 });
  await page.locator(".playing [title='Избранное']").click();
  await page.locator(".playing [title='Избранное'].active").waitFor();
  await page.locator("footer [title='Следующий']").click();
  await page.waitForSelector("video", { state: "detached" });
  assert.deepEqual(errors, []);
  console.log("Edge smoke OK");
} finally {
  await browser?.close();
  server.kill();
}
