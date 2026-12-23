import { origin, cookie, digest } from "../cloud/security";
export const onRequest: PagesFunction<{
  ROOM: DurableObjectNamespace;
  DB: D1Database;
}> = async ({ request, env, next }) => {
  const u = new URL(request.url),
    path = u.pathname;
  const deny = (status = 403) => new Response("Доступ закрыт", { status });
  if (u.origin !== origin) return deny();
  if (
    ![
      "/api",
      "/ws",
      "/login",
      "/callback",
      "/eventsub",
      "/logout",
      "/session",
    ].includes(path)
  )
    return next();
  if (
    ((request.method === "POST" && path !== "/eventsub") || path === "/ws") &&
    request.headers.get("Origin") !== origin
  )
    return deny();
  if (path === "/eventsub" && request.method !== "POST") return deny(405);
  if (["/api", "/logout"].includes(path) && request.method !== "POST")
    return deny(405);
  const headers = new Headers(request.headers);
  headers.delete("X-User");
  headers.delete("X-Expires");
  headers.delete("X-Session");
  if (
    !["/login", "/callback", "/eventsub"].includes(path) &&
    !(
      path === "/ws" &&
      (u.searchParams.get("widget") === "1" ||
        u.searchParams.get("desktop") === "1")
    )
  ) {
    const token = cookie(request, "__Host-camca");
    if (!token) return deny(401);
    const id = await digest(token);
    const session = await env.DB.prepare(
      "SELECT user,expires FROM sessions WHERE id=? AND expires>?",
    )
      .bind(id, Date.now())
      .first<{ user: string; expires: number }>();
    if (!session) return deny(401);
    headers.set("X-User", session.user);
    headers.set("X-Expires", String(session.expires));
    headers.set("X-Session", id);
  }
  const room = env.ROOM.get(env.ROOM.idFromName("channel"), {
    locationHint: "weur",
  });
  return room.fetch(new Request(request, { headers }));
};
