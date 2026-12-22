import { writeFileSync, mkdirSync, copyFileSync } from "node:fs";
const root = "cloud-dist/";
mkdirSync(root + "check", { recursive: true });
copyFileSync("youtube-test/index.html", root + "check/index.html");
writeFileSync(
  root + "_routes.json",
  JSON.stringify({
    version: 1,
    include: [
      "/api",
      "/ws",
      "/session",
      "/login",
      "/callback",
      "/eventsub",
      "/logout",
    ],
    exclude: [],
  }),
);
writeFileSync(
  root + "_headers",
  "/*\n  X-Frame-Options: DENY\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Content-Type-Options: nosniff\n  Permissions-Policy: camera=(), microphone=(), geolocation=()\n",
);
