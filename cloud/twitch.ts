import {
  type Data,
  full,
  now,
  uid,
  duplicate,
  finish,
  Youtube,
} from "./music.ts";
import { origin } from "./security.ts";
import { action } from "./actions.ts";
export const rewardEvent =
    "channel.channel_points_custom_reward_redemption.add",
  chatEvent = "channel.chat.message";
const reward = "channel_points/custom_rewards",
  redeem = reward + "/redemptions",
  subscriptions = "eventsub/subscriptions";
export type Env = {
  DB: D1Database;
  TWITCH_SECRET: string;
  YOUTUBE_KEY: string;
  WEBHOOK_SECRET: string;
};
export class Twitch {
  constructor(
    public s: Data,
    private env: Env,
    public store: DurableObjectStorage,
  ) {}
  get owner() {
    return this.s.account.id;
  }
  get params() {
    return { broadcaster_id: this.owner, reward_id: this.s.rewardId };
  }
  async token(params: Record<string, string>) {
    const r = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.s.client,
        client_secret: this.env.TWITCH_SECRET,
        ...params,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw Error("Ошибка входа Twitch " + r.status);
    return r.json<Data>();
  }
  async ask(
    path: string,
    params: Record<string, string> = {},
    body?: Data,
    method = body ? "POST" : "GET",
    access?: string,
  ) {
    let auth = await this.store.get<Data>("oauth");
    for (let i = 0; i < 2; i++) {
      const token = access || auth?.access_token;
      if (!token) throw Error("Войдите как владелец");
      const r = await fetch(
        "https://api.twitch.tv/helix/" +
          path +
          "?" +
          new URLSearchParams(params),
        {
          method,
          headers: {
            "Client-Id": this.s.client,
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!access && r.status === 401 && !i && auth?.refresh_token) {
        auth = await this.token({
          grant_type: "refresh_token",
          refresh_token: auth.refresh_token,
        });
        await this.store.put("oauth", auth);
        continue;
      }
      if (!r.ok) throw Error("Twitch " + path + " · " + r.status);
      return r.status === 204 ? { data: [] } : await r.json<Data>();
    }
    throw Error("Повторите вход в Twitch");
  }
  async subscribe() {
    const app = (await this.token({ grant_type: "client_credentials" }))
      .access_token;
    const callback = origin + "/eventsub";
    let after = "",
      all: Data[] = [];
    do {
      const r = await this.ask(
        subscriptions,
        after ? { after } : {},
        undefined,
        "GET",
        app,
      );
      all.push(...r.data);
      after = r.pagination?.cursor;
    } while (after && all.length < 500);
    let verified = false;
    for (const type of [rewardEvent, chatEvent]) {
      const existing = all.find(
        (i) =>
          i.type === type &&
          i.transport.callback === callback &&
          i.condition.broadcaster_user_id === this.owner &&
          (type !== rewardEvent || i.condition.reward_id === this.s.rewardId) &&
          ["enabled", "webhook_callback_verification_pending"].includes(
            i.status,
          ),
      );
      if (type === chatEvent && !this.s.cfg.chat) {
        if (existing)
          await this.ask(
            subscriptions,
            { id: existing.id },
            undefined,
            "DELETE",
            app,
          );
        continue;
      }
      if (existing) {
        if (type === rewardEvent) verified = existing.status === "enabled";
        continue;
      }
      const condition = {
        broadcaster_user_id: this.owner,
        ...(type === rewardEvent
          ? { reward_id: this.s.rewardId }
          : { user_id: this.owner }),
      };
      await this.ask(
        subscriptions,
        {},
        {
          type,
          version: "1",
          condition,
          transport: {
            method: "webhook",
            callback,
            secret: this.env.WEBHOOK_SECRET,
          },
        },
        "POST",
        app,
      );
    }
    return verified;
  }
  async pending() {
    let after = "",
      events: Data[] = [];
    do {
      const r = await this.ask(redeem, {
        ...this.params,
        status: "UNFULFILLED",
        first: "50",
        sort: "OLDEST",
        ...(after ? { after } : {}),
      });
      events.push(...r.data);
      after = r.pagination?.cursor;
    } while (after && events.length < 500);
    return events;
  }
  async sync(online: boolean, force = false) {
    const s = this.s,
      c = s.cfg;
    if (!s.active && !force) return;
    const paused =
      !s.active ||
      !online ||
      s.panic ||
      !c.accepting ||
      s.status.outage ||
      full(s);
    const body: Data = {
      is_enabled: true,
      is_paused: !!paused,
      title: c.reward,
      cost: c.cost,
      is_user_input_required: true,
      should_redemptions_skip_request_queue: false,
      prompt:
        "Ссылка YouTube" +
        (c.search ? " или название" : "") +
        ". Длительность " +
        c.minimum +
        "–" +
        (c.maximum || "∞") +
        " с. Просмотров от " +
        c.views +
        "." +
        (c.refund ? " При отказе баллы вернутся." : ""),
    };
    for (const [k, n] of [
      ["cooldown", "global_cooldown"],
      ["streamMax", "max_per_stream"],
      ["viewerMax", "max_per_user_per_stream"],
    ]) {
      body["is_" + n + "_enabled"] = !!c[k];
      if (c[k]) body[n + (k === "cooldown" ? "_seconds" : "")] = c[k];
    }
    if (!force && JSON.stringify(body) === s.rewardSync) return;
    await this.ask(
      reward,
      { broadcaster_id: this.owner, id: s.rewardId },
      body,
      "PATCH",
    );
    s.rewardSync = JSON.stringify(body);
  }
  async say(text: string) {
    if (this.s.cfg.chat)
      try {
        await this.ask(
          "chat/messages",
          {},
          {
            broadcaster_id: this.owner,
            sender_id: this.owner,
            message: text.slice(0, 490),
          },
        );
      } catch {
        this.s.status.error = "Ошибка отправки в чат";
      }
  }
  async settle(id: string, b: Data) {
    if (b.owner !== this.owner || b.reward !== this.s.rewardId) {
      b.state = "Вручную";
      return;
    }
    const params = { ...this.params, id };
    try {
      let state = (await this.ask(redeem, params)).data[0].status;
      if (state === "UNFULFILLED")
        state = (await this.ask(redeem, params, { status: b.target }, "PATCH"))
          .data[0].status;
      if (!["FULFILLED", "CANCELED"].includes(state)) throw Error();
      b.state = state;
      if (state === "CANCELED" && this.s.cfg.chat) {
        const t = this.s.history.find((x: Data) => x.rid === id);
        if (t)
          await this.say(
            template(this.s.cfg.rejection || "@{user}, баллы возвращены.", {
              ...t,
              reason: t.reason || "Заказ отменён",
            }),
          );
      }
    } catch {
      b.state = "Ошибка";
      b.retry = now() + 60;
    }
  }
  async receive(e: Data, yt: Youtube) {
    const s = this.s;
    if (
      duplicate(s, e.id) ||
      e.reward.id !== s.rewardId ||
      e.broadcaster_user_id !== this.owner
    )
      return;
    const t: Data = {
      id: uid(),
      rid: e.id,
      rewardId: s.rewardId,
      owner: this.owner,
      user: e.user_name,
      userId: e.user_id,
      cost: e.reward.cost,
      query: e.user_input.trim(),
      at: Date.parse(e.redeemed_at) / 1000,
      session: s.session,
    };
    try {
      t.avatar = (
        await this.ask("users", { id: t.userId })
      ).data[0].profile_image_url;
    } catch {}
    try {
      const result = await yt.add(t),
        n = s.queue.indexOf(result);
      if (n >= 0)
        await this.say(
          template(s.cfg.greeting, {
            ...result,
            number: n + 1,
            wait: Math.max(
              0,
              Math.round(
                (s.queue
                  .slice(0, n)
                  .reduce((a: number, x: Data) => a + x.seconds, 0) -
                  s.pos) /
                  60,
              ),
            ),
          }),
        );
    } catch (e) {
      t.reason = (e as Error).message;
      finish(s, t, "Отклонён", true);
      if (!s.cfg.refund) s.billing[t.rid].state = "Вручную";
    }
  }
  async command(e: Data, yt: Youtube) {
    const s = this.s,
      c = s.cfg,
      q = s.queue;
    if (
      !c.chat ||
      e.broadcaster_user_id !== this.owner ||
      !e.message.text.startsWith("!")
    )
      return;
    const [cmd, arg] = e.message.text.slice(1).toLowerCase().split(/\s+/),
      user = e.chatter_user_id;
    const role =
      user === this.owner
        ? 2
        : Number(e.badges.some((b: Data) => b.set_id === "moderator"));
    const key = cmd === "volume" && arg ? "setvolume" : cmd;
    if (
      ![
        "song",
        "queue",
        "next",
        "mysong",
        "volume",
        "setvolume",
        "skip",
        "pause",
        "play",
        "refund",
        "sr",
      ].includes(key)
    )
      return;
    const [level, delay] = s.commands[key] || [
      key === "sr"
        ? 2
        : Number(
            ["setvolume", "skip", "pause", "play", "refund"].includes(key),
          ),
      5,
    ];
    s.cool ??= {};
    if (role < level || s.cool[key] > now()) return;
    s.cool[key] = now() + delay;
    const answers: Data = {
      song: q[0]?.title,
      queue: q
        .slice(1, 4)
        .map((t: Data) => t.title)
        .join(" · "),
      next: q[1]?.title,
      volume: c.volume + "%",
      mysong: q.findIndex((t: Data) => t.userId === user) + 1,
    };
    if (Object.hasOwn(answers, key))
      await this.say(String(answers[key] || "Нет заказа"));
    else if (key === "setvolume" && /^\d+$/.test(arg))
      await action(
        s,
        { a: "cfg", data: { volume: Math.min(100, +arg) } },
        yt,
        true,
      );
    else if (key === "sr" && ["on", "off"].includes(arg) && !s.panic)
      c.accepting = arg === "on";
    else if (["skip", "pause", "play", "refund"].includes(key) && !s.panic)
      await action(s, { a: key === "skip" ? "next" : key }, yt, true);
  }
}
function template(msg: string, t: Data) {
  return msg.replace(/\{(user|title|number|wait|reason)\}/g, (_, k) =>
    String(t[k] ?? ""),
  );
}
