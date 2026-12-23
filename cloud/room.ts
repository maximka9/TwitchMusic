import { DurableObject } from "cloudflare:workers";
import {
  type Data,
  now,
  quota,
  full,
  Youtube,
  ensure,
  duplicate,
} from "./music";
import {
  origin,
  cookie,
  digest,
  verify,
  setCookie,
  safeWidget,
  random,
} from "./security";
import { Twitch, type Env, rewardEvent, chatEvent } from "./twitch";
import { action, background } from "./actions";
import defaults from "./widget.json";

const json = (obj: unknown, status = 200) =>
  Response.json(obj, { status, headers: { "Cache-Control": "no-store" } });
const error = (detail: string, status = 400) => json({ detail }, status);
const redirect = (location: string, cookies: string[]) => {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers });
};
export class Room extends DurableObject<Env> {
  s!: Data;
  tail: Promise<any> = Promise.resolve();
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => {
      this.s = undefined as any;
    });
    return next;
  }
  async load() {
    if (this.s) return;
    const db = this.env.DB;
    const row = await db
      .prepare("SELECT data FROM state WHERE id=1")
      .first<string>("data");
    ensure(row, "Данные не импортированы");
    const state = JSON.parse(row);
    state.history = (
      await db
        .prepare("SELECT data FROM history ORDER BY seq DESC")
        .all<{ data: string }>()
    ).results.map((r) => JSON.parse(r.data));
    state.defaultWidget = defaults;
    state.status ??= { twitch: "off", youtube: "limited", error: "" };
    state.widgetKey ??= await this.widgetKey("widget");
    state.obsKey = await this.widgetKey("obs");
    const pos = await this.ctx.storage.get<Data>("position");
    if (
      pos &&
      pos.id === state.queue[0]?.id &&
      pos.video === state.queue[0]?.video &&
      pos.seek === state.seek &&
      pos.revision === state.revision
    )
      state.pos = pos.pos;
    state.graceUntil = (await this.ctx.storage.get<number>("graceUntil")) || 0;
    this.s = state;
  }
  async widgetKey(name: string) {
    let key = await this.ctx.storage.get<string>(name);
    if (!key) {
      key = random();
      await this.ctx.storage.put(name, key);
    }
    return key;
  }
  get twitch() {
    return new Twitch(this.s, this.env, this.ctx.storage);
  }
  get youtube() {
    return new Youtube(this.s, this.env.YOUTUBE_KEY);
  }
  sockets() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === 1);
  }
  allowed(user: string) {
    return (
      !!user && (user === this.s.account.id || this.s.moderators.includes(user))
    );
  }
  master() {
    const panels = this.sockets().filter((ws) => {
      const a = ws.deserializeAttachment();
      return this.s.output === "obs"
        ? a?.kind === "widget" && !!a.playerKey
        : a?.kind === "player" &&
            this.allowed(a.user) &&
            a.expires > Date.now();
    });
    return panels.sort((a, b) => {
      const first = a.deserializeAttachment();
      const second = b.deserializeAttachment();
      return (
        first.at - second.at || first.playerKey.localeCompare(second.playerKey)
      );
    })[0];
  }
  receiving() {
    return this.available() || Date.now() < (this.s.graceUntil || 0);
  }
  available() {
    return (
      !!this.master() &&
      !["blocked", "hidden", "error"].includes(this.playback()?.state)
    );
  }
  async availability() {
    if (this.available()) {
      if (this.s.graceUntil) await this.ctx.storage.delete("graceUntil");
      this.s.graceUntil = 0;
    } else if (!this.s.graceUntil) {
      this.s.graceUntil = Date.now() + 30000;
      await this.ctx.storage.put("graceUntil", this.s.graceUntil);
      await this.schedule(30000);
    }
  }
  playback() {
    const a = this.master()?.deserializeAttachment();
    const state = a?.playback;
    return state?.id === this.s.queue[0]?.id &&
      state?.video === this.s.queue[0]?.video
      ? state
      : undefined;
  }
  broadcast() {
    const s = this.s,
      sockets = this.sockets(),
      master = this.master(),
      obs = sockets.some((ws) => {
        const a = ws.deserializeAttachment();
        return a?.kind === "widget" && !!a.playerKey;
      });
    const playback = this.playback();
    const playing = !!playback?.playing && !s.paused && !s.status.outage;
    const {
      widgetKey,
      obsKey,
      cache,
      rewardSync,
      defaultWidget,
      moderators,
      client,
      ...data
    } = s;
    for (const ws of sockets) {
      const a = ws.deserializeAttachment();
      try {
        if (a.kind === "widget") {
          const view = safeWidget(s, !!master);
          const active = ws === master;
          ws.send(
            JSON.stringify({
              ...view,
              playing,
              master: active,
              playerKey: active ? a.playerKey : null,
              queue: active && s.queue.length ? [view.track] : [],
              sound: active
                ? { volume: s.cfg.volume, mute: s.cfg.mute || s.panic }
                : null,
              repeatTrack: !!s.repeatTrack,
              seek: s.seek,
              paused: s.paused || s.status.outage,
            }),
          );
          continue;
        }
        if (!this.allowed(a.user) || a.expires <= Date.now()) {
          ws.close(4001, "Session expired");
          continue;
        }
        const owner = a.user === s.account.id;
        const historyChanged = a.historyCount !== s.history.length;
        if (historyChanged)
          ws.serializeAttachment({ ...a, historyCount: s.history.length });
        ws.send(
          JSON.stringify({
            ...data,
            history: historyChanged ? s.history : undefined,
            owner,
            moderators: owner ? moderators : [],
            widgetKey: owner ? obsKey : undefined,
            master: ws === master,
            playerKey: ws === master ? a.playerKey : null,
            playback: playback ?? null,
            playing,
            obs,
            full: full(s),
            quota: quota(s),
            status: { ...s.status, offline: !master },
          }),
        );
      } catch {
        ws.close(1011);
      }
    }
  }
  async persist(eventId?: string) {
    const { history, defaultWidget, widgetKey, obsKey, graceUntil, ...state } =
      this.s;
    state.revision = ++this.s.revision;
    const db = this.env.DB;
    const queries = [
      db
        .prepare("UPDATE state SET data=? WHERE id=1")
        .bind(JSON.stringify(state)),
    ];
    for (const t of history.slice(0, this.added).reverse())
      queries.push(
        db
          .prepare("INSERT OR IGNORE INTO history(id,data) VALUES(?,?)")
          .bind(t.id, JSON.stringify(t)),
      );
    if (eventId)
      queries.push(
        db.prepare("UPDATE inbox SET payload=NULL WHERE id=?").bind(eventId),
      );
    await db.batch(queries);
    this.added = 0;
  }
  added = 0;
  async schedule(ms: number) {
    const at = await this.ctx.storage.getAlarm();
    if (!at || at > Date.now() + ms)
      await this.ctx.storage.setAlarm(Date.now() + ms);
  }
  async sync(force = false) {
    const s = this.s;
    try {
      await this.twitch.sync(this.receiving() && s.verified, force);
      if (s.active) {
        s.status.twitch = s.verified ? "on" : "limited";
        s.status.error = "";
      }
    } catch (e) {
      s.rewardSync = null;
      s.status.twitch = "error";
      s.status.error = (e as Error).message;
      await this.schedule(30000);
    }
  }
  async after() {
    const s = this.s;
    if (s.active) {
      const before = s.rewardSync;
      await this.sync();
      if (before !== s.rewardSync) await this.persist();
    }
    if (
      s.active &&
      Object.values(s.billing).some((b: any) =>
        ["Ожидает", "Ошибка"].includes(b.state),
      )
    )
      await this.schedule(500);
    if (s.queue[0]?.bg && s.queue[1] && s.cfg.interrupt >= 0 && !s.paused)
      await this.schedule(
        Math.max(100, (s.queue[1].at + s.cfg.interrupt - now()) * 1000),
      );
    this.broadcast();
  }
  async login(req: Request, u: URL) {
    const s = this.s;
    const path = origin + "/callback";
    if (u.pathname === "/login") {
      const state = random();
      const scope = u.searchParams.has("moderator")
        ? ""
        : "channel:manage:redemptions user:read:chat user:write:chat user:bot channel:bot";
      return redirect(
        "https://id.twitch.tv/oauth2/authorize?" +
          new URLSearchParams({
            client_id: s.client,
            redirect_uri: path,
            response_type: "code",
            scope,
            state,
            force_verify: "true",
          }),
        [setCookie("__Host-state", state, 600)],
      );
    }
    const state = cookie(req, "__Host-state");
    if (!state || state !== u.searchParams.get("state"))
      return error("Недействительный запрос Twitch", 403);
    const code = u.searchParams.get("code");
    if (!code)
      return redirect(origin + "/?login=cancelled", [
        setCookie("__Host-state", "", 0),
      ]);
    const tw = this.twitch;
    const auth = await tw.token({
      grant_type: "authorization_code",
      code,
      redirect_uri: path,
    });
    const user = (
      await tw.ask("users", {}, undefined, "GET", auth.access_token)
    ).data[0];
    if (
      !this.allowed(user.id) ||
      (user.id === s.account.id &&
        !auth.scope?.includes("channel:manage:redemptions"))
    )
      return redirect(origin + "/?login=denied", [
        setCookie("__Host-state", "", 0),
      ]);
    if (
      user.id === s.account.id &&
      auth.scope?.includes("channel:manage:redemptions")
    ) {
      const rewards = (
        await tw.ask(
          "channel_points/custom_rewards",
          {
            broadcaster_id: user.id,
            id: s.rewardId,
            only_manageable_rewards: "true",
          },
          undefined,
          "GET",
          auth.access_token,
        )
      ).data;
      ensure(
        rewards.some((x: Data) => x.id === s.rewardId),
        "Награда недоступна старому Client ID",
      );
      await this.ctx.storage.put("oauth", auth);
      s.account = {
        id: user.id,
        name: user.display_name,
        avatar: user.profile_image_url,
      };
      s.status.twitch = s.active && s.verified ? "on" : "limited";
      await this.persist();
    }
    const token = random(),
      ttl = 12 * 3600;
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM sessions WHERE expires<?").bind(
        Date.now(),
      ),
      this.env.DB.prepare("INSERT INTO sessions VALUES(?,?,?)").bind(
        await digest(token),
        user.id,
        Date.now() + ttl * 1000,
      ),
    ]);
    return redirect(origin + "/settings", [
      setCookie("__Host-state", "", 0),
      setCookie("__Host-camca", token, ttl),
    ]);
  }
  async inbox(id: string, event: Data) {
    await this.env.DB.prepare("INSERT OR IGNORE INTO inbox VALUES(?,?,?)")
      .bind(id, JSON.stringify(event), Date.now())
      .run();
    await this.schedule(100);
  }
  async webhook(req: Request) {
    const raw = await req.text();
    if (!(await verify(req.headers, raw, this.env.WEBHOOK_SECRET)))
      return error("Invalid signature", 403);
    const msg = JSON.parse(raw),
      sub = msg.subscription;
    const type = req.headers.get("Twitch-Eventsub-Message-Type");
    if (
      ![rewardEvent, chatEvent].includes(sub.type) ||
      sub.transport?.callback !== origin + "/eventsub"
    )
      return error("Subscription", 403);
    if (type === "webhook_callback_verification") {
      await this.inbox("verify:" + sub.id, { kind: "verify", sub });
      return new Response(msg.challenge, {
        headers: { "Content-Type": "text/plain" },
      });
    }
    if (type === "revocation")
      await this.inbox("revoked:" + sub.id, { kind: "revoked", sub });
    else if (type === "notification") {
      const event = msg.event;
      if (
        sub.type === chatEvent &&
        !/^!(song|queue|next|mysong|volume|setvolume|skip|pause|play|refund|sr)(?:\s|$)/i.test(
          event?.message?.text || "",
        )
      )
        return new Response(null, { status: 204 });
      await this.inbox(
        sub.type === rewardEvent
          ? "reward:" + event.id
          : "chat:" + event.message_id,
        { kind: sub.type, event },
      );
    } else return error("Type");
    return new Response(null, { status: 204 });
  }
  async fetch(req: Request) {
    const u = new URL(req.url);
    if (u.pathname === "/eventsub") return this.webhook(req);
    return this.serialize(async () => {
      await this.load();
      const s = this.s,
        user = req.headers.get("X-User") || "",
        owner = user === s.account.id;
      if (["/login", "/callback"].includes(u.pathname)) {
        try {
          return await this.login(req, u);
        } catch {
          return redirect(origin + "/?login=failed", [
            setCookie("__Host-state", "", 0),
          ]);
        }
      }
      const widget =
        u.pathname === "/ws" && u.searchParams.get("widget") === "1";
      if (!widget && !this.allowed(user))
        return error("Войдите через Twitch", 403);
      if (u.pathname === "/session") return json({ owner });
      if (u.pathname === "/logout") {
        const session = req.headers.get("X-Session");
        await this.env.DB.prepare("DELETE FROM sessions WHERE id=?")
          .bind(session)
          .run();
        for (const ws of this.sockets())
          if (ws.deserializeAttachment().session === session) ws.close(4001);
        return new Response("{}", {
          headers: { "Set-Cookie": setCookie("__Host-camca", "", 0) },
        });
      }
      if (u.pathname === "/ws") {
        if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket")
          return error("WS", 426);
        const protocol = req.headers.get("Sec-WebSocket-Protocol");
        const obs = widget && protocol === s.obsKey;
        if (widget && !obs && protocol !== s.widgetKey)
          return error("Widget", 403);
        const pair = new WebSocketPair(),
          ws = pair[1];
        const kind = widget
          ? "widget"
          : u.searchParams.has("player")
            ? "player"
            : u.searchParams.has("compact")
              ? "compact"
              : "panel";
        this.ctx.acceptWebSocket(ws, [kind]);
        ws.serializeAttachment({
          kind,
          user,
          session: req.headers.get("X-Session"),
          at: Date.now(),
          expires: Number(req.headers.get("X-Expires")),
          playerKey: kind === "player" || obs ? random() : undefined,
        });
        await this.availability();
        await this.schedule(s.active ? 100 : 60000);
        this.broadcast();
        return new Response(null, {
          status: 101,
          webSocket: pair[0],
          headers: widget ? { "Sec-WebSocket-Protocol": protocol! } : {},
        });
      }
      if (u.pathname !== "/api") return error("Not found", 404);
      const raw = await req.text();
      if (raw.length > 32000) return error("Слишком большой запрос");
      const d = JSON.parse(raw);
      if (typeof d.a !== "string") return error("Нет команды");
      if (["ended", "failed"].includes(d.a) || d.playerKey !== undefined) {
        const player = this.master()?.deserializeAttachment();
        if (
          !player ||
          player.kind === "widget" ||
          player.session !== req.headers.get("X-Session") ||
          player.playerKey !== d.playerKey
        )
          return error("Нет активного плеера", 403);
        const track = s.queue[0];
        if (!track || d.id !== track.id || d.video !== track.video)
          return json({ revision: s.revision, stale: true });
        if (
          d.a === "failed" &&
          !track.local &&
          ![2, 100, 101, 150].includes(d.code)
        )
          return error("Код не завершает заказ");
      }
      if (d.a === "rotate") {
        if (!owner) return error("Только владелец", 403);
        const key = random();
        await this.ctx.storage.put("widget", key);
        s.widgetKey = key;
        s.obsKey = random();
        await this.ctx.storage.put("obs", s.obsKey);
        for (const ws of this.ctx.getWebSockets("widget"))
          ws.close(4003, "Link revoked");
        await this.availability();
        this.broadcast();
        return json({ revision: s.revision });
      }
      const previous = structuredClone(s),
        n = s.history.length;
      try {
        if (d.a === "activate") {
          ensure(owner && !s.active);
          await this.twitch.sync(false, true);
          s.verified = await this.twitch.subscribe();
          for (const event of await this.twitch.pending())
            if (!duplicate(s, event.id))
              await this.inbox("recover:" + event.id, {
                kind: rewardEvent,
                event,
                recover: true,
              });
        }
        if (d.a === "deactivate") {
          ensure(
            ![...s.queue, ...s.pending].some((t) => t.rid) &&
              !Object.values(s.billing).some((b: any) =>
                ["Ошибка", "Ожидает"].includes(b.state),
              ),
            "Завершите заказы и возвраты перед переключением",
          );
          ensure(owner);
          await this.twitch.sync(false, true);
        }
        if (d.a === "cfg" && d.data.chat !== undefined && s.active && owner) {
          const old = s.cfg.chat;
          s.cfg.chat = d.data.chat;
          await this.twitch.subscribe();
          s.cfg.chat = old;
        }
        if (d.a === "output") {
          ensure(owner && ["browser", "obs"].includes(d.value));
          if (
            d.id === s.queue[0]?.id &&
            d.seek === s.seek &&
            this.playback()?.playing &&
            Number.isFinite(d.pos)
          )
            s.pos = Math.max(0, Math.min(d.pos, s.queue[0]?.seconds || 1e7));
          const old = this.master();
          if (old)
            old.serializeAttachment({
              ...old.deserializeAttachment(),
              playback: null,
            });
          s.output = d.value;
          await this.availability();
        } else await action(s, d, this.youtube, owner);
        background(s);
      } catch (e) {
        previous.cache = s.cache;
        previous.quota = s.quota;
        this.s = previous;
        if (d.a === "add") await this.persist();
        return error((e as Error).message);
      }
      this.added = s.history.length - n;
      await this.persist();
      if (["ended", "failed", "output"].includes(d.a)) {
        this.broadcast();
        await this.schedule(100);
      } else {
        await this.after();
      }
      return json({
        revision: s.revision,
        message:
          d.a === "failed"
            ? s.queue[0]?.id === d.id
              ? s.queue[0]?.reason
              : s.history[0]?.reason
            : undefined,
      });
    });
  }
  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== "string" || data.length > 500) return;
    return this.serialize(async () => {
      await this.load();
      const s = this.s,
        t = s.queue[0];
      if (ws !== this.master()) return;
      let m;
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (!m || typeof m !== "object") return;
      if (m.type === "event") {
        const a = ws.deserializeAttachment();
        if (
          a.kind !== "widget" ||
          !t ||
          (t.local && m.a === "failed") ||
          m.playerKey !== a.playerKey ||
          m.id !== t.id ||
          m.video !== t.video ||
          m.seek !== s.seek ||
          !["ended", "failed"].includes(m.a) ||
          (m.a === "failed" && ![2, 100, 101, 150].includes(m.code)) ||
          (m.a === "ended" &&
            ((!t.started && a.playedId !== t.id) || s.paused || s.repeatTrack))
        )
          return;
        const n = s.history.length;
        await action(
          s,
          { a: m.a, id: t.id, video: t.video, code: m.code },
          this.youtube,
          false,
        );
        background(s);
        this.added = s.history.length - n;
        await this.persist();
        this.broadcast();
        await this.schedule(100);
        return;
      }
      if (m.type === "playback") {
        if (m.id !== (t?.id ?? null) || m.video !== (t?.video ?? null)) return;
        if (
          ![
            "playing",
            "buffering",
            "paused",
            "hidden",
            "blocked",
            "ready",
            "ended",
            "loading",
            "error",
            "waiting",
            "idle",
          ].includes(m.state)
        )
          return;
        const a = ws.deserializeAttachment();
        ws.serializeAttachment({
          ...a,
          playedId: m.state === "playing" ? t?.id : a.playedId,
          playback: {
            id: m.id,
            video: m.video,
            state: m.state,
            playing:
              m.state === "playing" &&
              (!!t?.local || m.visibility === "visible"),
            visibility: m.visibility === "visible" ? "visible" : "hidden",
            yt: Number.isInteger(m.yt) ? m.yt : null,
          },
        });
        const recovering = !!s.graceUntil;
        await this.availability();
        if (recovering && !s.graceUntil && s.active) await this.schedule(100);
        this.broadcast();
        return;
      }
      if (!t || s.paused || !this.playback()?.playing) return;
      if (
        m.id !== t.id ||
        m.video !== t.video ||
        m.seek !== s.seek ||
        !Number.isFinite(m.value)
      )
        return;
      s.pos = Math.floor(Math.min(t.seconds || 1e7, Math.max(0, m.value)));
      if (s.pos > 0) s.failures = 0;
      if (!t.started) {
        t.started = now();
        t.status = "Воспроизводится";
        await this.persist();
        this.broadcast();
      }
      await this.ctx.storage.put("position", {
        id: t.id,
        video: t.video,
        pos: s.pos,
        seek: s.seek,
        revision: s.revision,
      });
      for (const other of this.sockets())
        if (other !== ws) other.send(JSON.stringify({ pos: s.pos }));
    });
  }
  async webSocketClose(ws: WebSocket) {
    if (ws.readyState !== 3) ws.close();
    await this.serialize(async () => {
      await this.load();
      await this.availability();
      this.broadcast();
    });
  }
  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }
  async alarm() {
    return this.serialize(async () => {
      await this.load();
      const s = this.s,
        tw = this.twitch;
      const rows = await this.env.DB.prepare(
        "SELECT id,payload FROM inbox WHERE payload IS NOT NULL ORDER BY received LIMIT 3",
      ).all<{ id: string; payload: string }>();
      for (const row of rows.results) {
        const { kind, event, sub, recover } = JSON.parse(row.payload);
        const n = s.history.length;
        if (
          sub?.condition?.broadcaster_user_id === s.account.id &&
          sub.type === rewardEvent &&
          sub.condition.reward_id === s.rewardId
        )
          s.verified = kind === "verify";
        if (s.active) {
          if (kind === rewardEvent) {
            const accepting = s.cfg.accepting;
            s.cfg.accepting = recover || (accepting && this.receiving());
            await tw.receive(event, this.youtube);
            s.cfg.accepting = accepting;
          } else if (kind === chatEvent) await tw.command(event, this.youtube);
        }
        this.added = s.history.length - n;
        await this.persist(row.id);
      }
      if (rows.results.length === 3) await this.schedule(200);
      const n = s.history.length,
        before = s.queue[0]?.id;
      if (this.master()) background(s);
      let changed = before !== s.queue[0]?.id;
      this.added = s.history.length - n;
      if (!this.available() && s.graceUntil > Date.now())
        await this.schedule(s.graceUntil - Date.now());
      if (s.active) {
        const prev = s.rewardSync;
        await this.sync();
        changed ||= prev !== s.rewardSync;
        let budget = 4;
        for (const [id, b] of Object.entries(s.billing) as [string, Data][]) {
          if (!["Ошибка", "Ожидает"].includes(b.state)) continue;
          if ((b.retry || 0) <= now() && budget-- > 0) {
            await tw.settle(id, b);
            changed = true;
          }
          if (["Ошибка", "Ожидает"].includes(b.state))
            await this.schedule(b.state === "Ошибка" ? 60000 : 500);
        }
      }
      if (
        s.queue[0]?.bg &&
        s.queue[1] &&
        s.cfg.interrupt >= 0 &&
        !s.paused &&
        this.master()
      )
        await this.schedule(
          Math.max(100, (s.queue[1].at + s.cfg.interrupt - now()) * 1000),
        );
      if (changed) await this.persist();
      if (changed || rows.results.length || !this.master()) this.broadcast();
      if (
        this.sockets().some(
          (ws) => ws.deserializeAttachment().kind !== "widget",
        )
      ) {
        await this.schedule(60000);
        for (const ws of this.sockets()) {
          const a = ws.deserializeAttachment();
          if (a.kind !== "widget" && a.expires <= Date.now()) ws.close(4001);
        }
      }
    });
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
