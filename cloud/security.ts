export const origin = "https://camca-yt-check.pages.dev";
const bytes = (s: string) => new TextEncoder().encode(s);
export async function digest(text: string) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(text))),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
}
export async function verify(
  headers: Headers,
  raw: string,
  secret: string,
  now = Date.now(),
) {
  const get = (key: string) =>
    headers.get("Twitch-Eventsub-Message-" + key) ?? "";
  const id = get("Id"),
    stamp = get("Timestamp"),
    signature = get("Signature");
  if (
    !secret ||
    !id ||
    !Number.isFinite(Date.parse(stamp)) ||
    Math.abs(now - Date.parse(stamp)) > 600000 ||
    !/^sha256=[a-f0-9]{64}$/.test(signature)
  )
    return false;
  const key = await crypto.subtle.importKey(
    "raw",
    bytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(signature.slice(7).match(/../g)!, (x) => parseInt(x, 16)),
    bytes(id + stamp + raw),
  );
}
export function cookie(req: Request, name: string) {
  return (
    req.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((x) => x.startsWith(name + "="))
      ?.slice(name.length + 1) ?? ""
  );
}
export const setCookie = (name: string, value: string, ttl: number) =>
  name +
  "=" +
  value +
  "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=" +
  ttl;
export const random = () =>
  crypto.randomUUID().replaceAll("-", "") +
  crypto.randomUUID().replaceAll("-", "");
export function safeWidget(s: any, online: boolean) {
  const t = s.queue[0] ?? {};
  return {
    widget: s.widget,
    track: Object.fromEntries(
      [
        "id",
        "video",
        "title",
        "channel",
        "user",
        "seconds",
        "avatar",
        "cost",
        "cover",
        "local",
      ].map((k) => [k, t[k]]),
    ),
    hidden: !online || s.cfg.hidden || s.panic,
    next: s.queue[1]?.title ?? "",
    count: Math.max(0, s.queue.length - 1),
    paused: s.paused,
    pos: s.pos,
  };
}
