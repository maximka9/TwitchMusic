import { DurableObject } from "cloudflare:workers";
import {
  type Data,
  now,
  quota,
  full,
  Youtube,
  ensure,
  duplicate,
  finish,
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
  device: Data = {};
  async saveDevice() {
    await this.ctx.storage.put("desktop", this.device);
  }
  desktop() {
    return this.sockets().find(
      (ws) => ws.deserializeAttachment()?.kind === "desktop",
    );
  }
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
    state.widgetKey ??= await this.widgetKey();
    const pos = await this.ctx.storage.get<Data>("position");
    if (
      pos &&
      pos.id === state.queue[0]?.id &&
      pos.video === state.queue[0]?.video &&
      pos.seek === state.seek &&
      pos.revision === state.revision
    )
      state.pos = pos.pos;
    this.device = (await this.ctx.storage.get<Data>("desktop")) || {};
    this.s = state;
  }
  async widgetKey() {
    let key = await this.ctx.storage.get<string>("widget");
    if (!key) {
      key = random();
      await this.ctx.storage.put("widget", key);
    }
    return key;
  }
  get twitch() {
    return new Twitch(this.s, this.env, this.ctx.storage);
  }
  get youtube() {
    return new Youtube(this.s, this.env.YOUTUBE_KEY, this.device.catalog);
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
    if (this.s.output === "desktop") return this.desktop();
    const panels = this.sockets().filter((ws) => {
      const a = ws.deserializeAttachment();
      return (
        a?.kind === "panel" && this.allowed(a.user) && a.expires > Date.now()
      );
    });
    return panels.sort(
      (a, b) => a.deserializeAttachment().at - b.deserializeAttachment().at,
    )[0];
  }
  available() {
    const a = this.master()?.deserializeAttachment();
    return (
      !!a &&
      !(this.s.queue[0]?.desktop && a.kind !== "desktop") &&
      !(
        a.kind === "desktop" &&
        a.engine === "network" &&
        a.trackId === this.s.queue[0]?.id
      )
    );
  }
  receiving() {
    return this.available() || Date.now() < (this.device.until || 0);
  }
  async availability() {
    if (this.available()) {
      if (this.device.until) {
        delete this.device.until;
        await this.saveDevice();
        await this.schedule(100);
      }
    } else if (!this.device.until) {
      this.device.until = Date.now() + 30000;
      await this.saveDevice();
      await this.schedule(30000);
    }
  }
  broadcast() {
    const s = this.s,
      sockets = this.sockets(),
      master = this.master(),
      obs = sockets.some((ws) => ws.deserializeAttachment()?.kind === "widget");
    const desktop = this.desktop()?.deserializeAttachment();
    const engine =
      s.output === "desktop"
        ? (desktop?.trackId === s.queue[0]?.id ? desktop?.engine : null) ||
          "waiting"
        : null;
    const site = this.sockets().some(
      (ws) => ws.deserializeAttachment().kind === "panel",
    );
    const {
      widgetKey,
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
        if (a.kind === "desktop") {
          const t = s.queue[0];
          ws.send(
            JSON.stringify({
              active: ws === master,
              site,
              repeat: !!s.desktopRepeat,
              id: t?.id,
              video: t?.video,
              title: t?.title,
              desktop: !!t?.desktop,
              paused: !!(s.paused || s.panic),
              volume: s.cfg.volume,
              mute: s.cfg.mute || s.panic,
              pos: s.pos,
              seek: s.seek,
            }),
          );
          continue;
        }
        if (a.kind === "widget") {
          ws.send(JSON.stringify({ ...safeWidget(s, !!master), engine }));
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
            widgetKey: owner ? widgetKey : undefined,
            engine,
            device: {
              paired: !!this.device.hash,
              online: !!this.desktop(),
              last: this.device.last,
              count: this.device.catalog?.length || 0,
            },
            master: ws === master,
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
    const { history, defaultWidget, widgetKey, ...state } = this.s;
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
      const desktop =
        u.pathname === "/ws" && u.searchParams.get("desktop") === "1";
      if (desktop) {
        const token = req.headers.get("Authorization") || "";
        if (
          widget ||
          !/^Bearer [a-f0-9]{64}$/.test(token) ||
          (await digest(token.slice(7))) !== this.device.hash
        )
          return error("Device", 403);
      }
      if (!desktop && !widget && !this.allowed(user))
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
        if (widget && req.headers.get("Sec-WebSocket-Protocol") !== s.widgetKey)
          return error("Widget", 403);
        const pair = new WebSocketPair(),
          ws = pair[1];
        const kind = desktop
          ? "desktop"
          : widget
            ? "widget"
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
        });
        if (desktop) {
          for (const old of this.ctx.getWebSockets("desktop"))
            if (old !== ws) old.close(4002, "Replaced");
          this.device.last = Date.now();
          await this.saveDevice();
        }
        if (kind === "panel" || desktop) {
          await this.availability();
          await this.schedule(60000);
          if (s.active) {
            await this.sync();
            await this.persist();
          }
        }
        this.broadcast();
        return new Response(null, {
          status: 101,
          webSocket: pair[0],
          headers: widget ? { "Sec-WebSocket-Protocol": s.widgetKey } : {},
        });
      }
      if (u.pathname !== "/api") return error("Not found", 404);
      const raw = await req.text();
      if (raw.length > 32000) return error("Слишком большой запрос");
      const d = JSON.parse(raw);
      if (typeof d.a !== "string") return error("Нет команды");
      if (
        ["ended", "failed"].includes(d.a) &&
        (!this.master() ||
          this.master()?.deserializeAttachment().session !==
            req.headers.get("X-Session"))
      )
        return error("Нет активного плеера", 403);
      if (["pair", "unpair", "output"].includes(d.a)) {
        if (!owner) return error("Только владелец", 403);
        if (d.a === "output") {
          if (!["browser", "desktop"].includes(d.value))
            return error("Источник");
          if (
            d.id === s.queue[0]?.id &&
            d.seek === s.seek &&
            Number.isFinite(d.pos)
          )
            s.pos = Math.min(s.queue[0]?.seconds || 1e7, Math.max(0, d.pos));
          s.output = d.value;
          const selected = this.desktop();
          if (selected)
            selected.serializeAttachment({
              ...selected.deserializeAttachment(),
              engine: null,
              trackId: null,
            });
          await this.persist();
        } else {
          if (d.a === "pair" && !/^[a-f0-9]{64}$/.test(d.hash))
            return error("Неверный код");
          this.device = d.a === "pair" ? { hash: d.hash } : {};
          await this.saveDevice();
          for (const socket of this.ctx.getWebSockets("desktop"))
            socket.close(4003, "Revoked");
        }
        await this.availability();
        this.broadcast();
        await this.schedule(100);
        return json({ revision: s.revision });
      }
      if (d.a === "rotate") {
        if (!owner) return error("Только владелец", 403);
        const key = random();
        await this.ctx.storage.put("widget", key);
        s.widgetKey = key;
        for (const ws of this.ctx.getWebSockets("widget"))
          ws.close(4003, "Link revoked");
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
        await action(s, d, this.youtube, owner);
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
      await this.availability();
      await this.after();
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
    if (
      typeof data !== "string" ||
      data.length >
        (ws.deserializeAttachment()?.kind === "desktop" ? 100000 : 500)
    )
      return;
    return this.serialize(async () => {
      await this.load();
      const s = this.s,
        t = s.queue[0];
      let m;
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (!m || typeof m !== "object") return;
      if (ws === this.desktop() && Array.isArray(m.catalog)) {
        if (
          m.catalog.length > 500 ||
          !m.catalog.every(
            (e: any) =>
              Array.isArray(e) &&
              e.length === 3 &&
              Number.isSafeInteger(e[2]) &&
              e[2] >= 0 &&
              e[2] <= 86400 &&
              typeof e[0] === "string" &&
              /^[a-f0-9]{64}$/.test(e[0]) &&
              typeof e[1] === "string" &&
              e[1].length <= 100,
          )
        )
          return;
        while (
          new TextEncoder().encode(JSON.stringify(m.catalog)).length > 118000
        )
          m.catalog.splice(-10);
        this.device.catalog = m.catalog;
        await this.saveDevice();
        this.broadcast();
        return;
      }
      if (ws !== this.master()) return;
      if (ws === this.desktop()) {
        if (m.id !== t?.id || m.video !== t?.video || m.seek !== s.seek) return;
        if (m.a) {
          if (
            s.panic &&
            ["toggle", "prev", "next", "ended", "failed"].includes(m.a)
          )
            return;
          const n = s.history.length;
          if (m.a === "failed") {
            if (!t || !["missing", "format", "unsupported"].includes(m.reason))
              return;
            t.reason =
              m.reason === "missing"
                ? "Файл отсутствует в библиотеке Desktop"
                : m.reason === "format"
                  ? "Desktop: формат или кодек не поддерживается"
                  : "Для этого источника нужен браузер";
            finish(s, t, "Ошибка воспроизведения", true);
            if (t.rid && !s.cfg.refund) s.billing[t.rid].state = "Вручную";
          } else {
            if (
              ![
                "toggle",
                "next",
                "prev",
                "up",
                "down",
                "mute",
                "ended",
              ].includes(m.a)
            )
              return;
            if (m.a === "ended" && (!t || s.paused || s.desktopRepeat)) return;
            await action(
              s,
              { a: m.a, id: t?.id, video: t?.video },
              this.youtube,
              false,
            );
          }
          if (m.a !== "failed" || !t?.bg) background(s);
          else s.paused = true;
          this.added = s.history.length - n;
          await this.persist();
          await this.availability();
          this.broadcast();
          await this.schedule(100);
          return;
        }
        if (
          !t ||
          !["playing", "paused", "loading", "buffering", "network"].includes(
            m.engine,
          )
        )
          return;
        const a = ws.deserializeAttachment();
        let changed = a.engine !== m.engine || a.trackId !== t.id;
        ws.serializeAttachment({ ...a, engine: m.engine, trackId: t.id });
        if (
          Number.isSafeInteger(m.seconds) &&
          m.seconds > 0 &&
          m.seconds <= 86400 &&
          t.seconds !== m.seconds
        ) {
          t.seconds = m.seconds;
          changed = true;
        }
        if (Number.isFinite(m.value))
          s.pos = Math.max(0, Math.min(m.value, t.seconds || 1e7));
        if (changed) {
          await this.availability();
          this.broadcast();
        }
        if (m.engine !== "playing" && m.engine !== "paused") return;
      }
      if (
        !t ||
        (s.paused && ws !== this.desktop()) ||
        (ws === this.desktop() && s.paused && m.engine !== "paused")
      )
        return;
      if (
        m.id !== t.id ||
        m.video !== t.video ||
        m.seek !== s.seek ||
        !Number.isFinite(m.value)
      )
        return;
      s.pos = Math.floor(Math.min(t.seconds || 1e7, Math.max(0, m.value)));
      if (s.pos > 0) s.failures = 0;
      if (!t.started && !s.paused) {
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
      this.broadcast();
      await this.availability();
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
      await this.availability();
      if (this.device.until > Date.now())
        await this.schedule(this.device.until - Date.now());
      if (this.master()) background(s);
      let changed = before !== s.queue[0]?.id;
      this.added = s.history.length - n;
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
          if (
            !["desktop", "widget"].includes(a.kind) &&
            a.expires <= Date.now()
          )
            ws.close(4001);
        }
      }
    });
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
