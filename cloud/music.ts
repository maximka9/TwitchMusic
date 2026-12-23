export type Data = Record<string, any>;
export const now = () => Date.now() / 1000;
export const uid = () => crypto.randomUUID();
export function ensure(ok: unknown, msg = "Недопустимая операция"): asserts ok {
  if (!ok) throw new Error(msg);
}
export const remaining = (s: Data) =>
  [...s.queue, ...s.pending].reduce((n, x) => n + x.seconds, 0) -
  Math.min(s.pos, s.queue[0]?.seconds || 0);
export function full(s: Data) {
  const c = s.cfg;
  return !!(
    (c.size && s.queue.length + s.pending.length >= c.size) ||
    (c.minutes && remaining(s) >= c.minutes * 60)
  );
}
export function check(s: Data, t: Data, replace?: Data) {
  const c = s.cfg,
    r = t.region || {},
    a = [...s.queue, ...s.pending].filter((x) => x !== replace);
  ensure(
    !r.blocked?.includes(c.region) &&
      (!r.allowed || r.allowed.includes(c.region)),
    "Региональное ограничение",
  );
  for (const [key, flag] of Object.entries({
    shorts: t.short,
    live: t.live,
    premiere: t.premiere,
    adult: t.adult,
    embed: t.unembeddable,
  }))
    ensure(!flag || c[key], "Запрещено настройками: " + key);
  if (!t.local) {
    ensure(!c.views || t.views >= c.views, "Мало просмотров");
    ensure(!c.minimum || t.seconds >= c.minimum, "Слишком короткий трек");
    ensure(!c.maximum || t.seconds <= c.maximum, "Слишком длинный трек");
  }
  for (const b of s.blocks) {
    if (b.until && b.until < now()) continue;
    const fields: Data = {
      Зритель: [t.user, t.userId],
      Канал: [t.channel, t.channelId],
      Видео: [t.video],
    };
    const v = b.value.toLowerCase(),
      values = Object.hasOwn(fields, b.kind) ? fields[b.kind] : null;
    ensure(
      !(values
        ? values.some((x: string) => x?.toLowerCase() === v)
        : [t.title, t.channel, t.query].join(" ").toLowerCase().includes(v)),
      "Блокировка: " + b.reason,
    );
  }
  ensure(!c.size || a.length < c.size, "Очередь заполнена");
  ensure(
    !c.minutes ||
      a.reduce((n, x) => n + x.seconds, 0) +
        t.seconds -
        (a.includes(s.queue[0]) ? s.pos : 0) <=
        c.minutes * 60,
    "Лимит длительности очереди",
  );
  if (!t.rid) return;
  if (!replace) {
    ensure(c.accepting && s.active && !s.panic, "Заказы выключены");
    ensure(
      !c.active || a.filter((x) => x.userId === t.userId).length < c.active,
      "Лимит заказов зрителя",
    );
    ensure(
      !c.delay ||
        ![...a, ...s.history].some(
          (x) =>
            x.userId === t.userId &&
            x.status !== "Отклонён" &&
            now() - x.at < c.delay,
        ),
      "Слишком частые заказы",
    );
  }
  ensure(
    !c.repeat ||
      ![...a, ...s.history].some(
        (x) =>
          x.video === t.video &&
          x.status !== "Отклонён" &&
          (a.includes(x) || now() - x.at < c.repeat * 60),
      ),
    "Повтор композиции",
  );
}
export function enqueue(s: Data, t: Data, place = "end") {
  const q = s.queue;
  if (place === "now" || !q.length) {
    if (q.length) q[0].resumePos = s.pos;
    s.pos = 0;
    if (!s.panic && !s.status.outage) s.paused = false;
  }
  t.status = "В очереди";
  q.splice(place === "now" ? 0 : place === "next" ? 1 : q.length, 0, t);
}
export function replay(s: Data, x: Data, place = "end", bg = false) {
  const t = {
    ...x,
    id: uid(),
    user: "Стример",
    at: now(),
    session: s.session,
    cost: 0,
    bg,
  } as Data;
  for (const k of [
    "rid",
    "rewardId",
    "owner",
    "userId",
    "started",
    "reason",
    "choices",
    "avatar",
    "replacement",
    "errors",
    "alternates",
    "resumePos",
  ])
    delete t[k];
  check(s, t);
  enqueue(s, t, place);
}
export function finish(s: Data, t: Data, status: string, refund = false) {
  if (!t || s.history.some((x: Data) => x.id === t.id)) return;
  if (s.queue[0] === t) {
    s.pos = s.queue[1]?.resumePos || 0;
    if (!s.cfg.auto) s.paused = true;
    s.prompt = null;
  }
  for (const a of [s.queue, s.pending]) {
    const n = a.indexOf(t);
    if (n >= 0) a.splice(n, 1);
  }
  delete t.alternates;
  delete t.choices;
  t.status = status;
  s.history.unshift(t);
  if (t.rid && !s.billing[t.rid])
    s.billing[t.rid] = {
      target: refund ? "CANCELED" : "FULFILLED",
      state: "Ожидает",
      reward: t.rewardId,
      owner: t.owner,
    };
}
export const duplicate = (s: Data, rid: string) =>
  Object.hasOwn(s.billing, rid) ||
  [...s.queue, ...s.pending, ...s.history].some((x) => x.rid === rid);
export function quota(s: Data) {
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Los_Angeles",
  }).format(Date.now());
  if (day !== s.quota.day) {
    s.quota = { day, left: 100 };
    s.cache = {};
  }
  return s.quota;
}
export function parse(q: string) {
  const raw = q.trim();
  if (!/^(?:\S+:\/\/|(?:[\w.-]+\.)[a-z]{2,}(?:\/|$))/i.test(raw)) {
    ensure(raw, "Введите название");
    return { video: "", short: false };
  }
  const u = new URL(raw.includes("://") ? raw : "https://" + raw),
    parts = u.pathname.split("/");
  ensure(
    ["https:", "http:"].includes(u.protocol) &&
      [
        "www.youtube.com",
        "music.youtube.com",
        "m.youtube.com",
        "youtube.com",
        "youtu.be",
      ].includes(u.hostname),
    "Нужна ссылка YouTube",
  );
  const v =
    u.hostname === "youtu.be"
      ? parts[1]
      : parts[1] === "watch"
        ? u.searchParams.get("v")
        : ["shorts", "embed"].includes(parts[1])
          ? parts[2]
          : "";
  ensure(v && /^[\w-]{11}$/.test(v), "Некорректная ссылка");
  return { video: v, short: parts[1] === "shorts" };
}
export function variants(q: string) {
  const plain = q.replace(/[^\p{L}\p{N}\s]/gu, " ");
  const seen = new Set<string>();
  return [
    q,
    q
      .replace(/@/g, "A")
      .replace(/\$/g, "S")
      .replace(/!/g, "I")
      .replace(/€/g, "E"),
    plain,
    q.replace(/[^\p{L}\p{N}\s]/gu, ""),
    plain.normalize("NFKC").toLowerCase().replace(/ё/g, "е"),
  ]
    .map((x) => x.trim().replace(/\s+/g, " "))
    .filter((x) => {
      if (!x || seen.has(x.toLowerCase())) return false;
      seen.add(x.toLowerCase());
      return true;
    });
}
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/ё/g, "е")
      .match(/[\p{L}\p{N}]+/gu) || [],
  );
function similarity(a: string, b: string) {
  const targets = variants(b).map(words);
  return Math.max(
    0,
    ...variants(a)
      .map(words)
      .flatMap((w) =>
        targets.map(
          (y) => [...w].filter((v) => y.has(v)).length / Math.max(1, w.size),
        ),
      ),
  );
}
const penalty = (q: string, t: string) =>
  [
    "remix",
    "cover",
    "nightcore",
    "slowed",
    "sped up",
    "bass boosted",
    "reaction",
    "karaoke",
    "live",
    "1 hour",
    "10 hours",
  ].filter((w) => t.toLowerCase().includes(w) && !q.toLowerCase().includes(w))
    .length * 0.45;
export class Youtube {
  constructor(
    public s: Data,
    private key: string,
    private catalog: [string, string, number][] = [],
  ) {}
  async get(method: string, params: Record<string, string>) {
    if (method === "videos") {
      const c = quota(this.s);
      c.videoCalls ??= 0;
      ensure(c.videoCalls < 9500, "Дневной лимит запросов метаданных исчерпан");
      c.videoCalls++;
    }
    const r = await fetch(
      "https://www.googleapis.com/youtube/v3/" +
        method +
        "?" +
        new URLSearchParams(params),
      {
        headers: { "X-Goog-Api-Key": this.key },
        signal: AbortSignal.timeout(7000),
      },
    );
    if (!r.ok) {
      this.s.status.youtube = "limited";
      if (r.status === 403 && method === "search") quota(this.s).left = 0;
      throw Error("YouTube API " + r.status);
    }
    this.s.status.youtube = "on";
    return (await r.json<Data>()).items;
  }
  async ids(q: string) {
    const s = this.s,
      c = quota(s),
      key = "q:" + q.toLowerCase();
    if (s.cache[key]?.expires > now()) return s.cache[key].ids as string[];
    ensure(c.left > 0, "Квота поиска исчерпана");
    c.left--;
    const ids: string[] = (
      await this.get("search", {
        q,
        type: "video",
        part: "snippet",
        maxResults: "10",
      })
    ).map((x: Data) => x.id.videoId);
    s.cache[key] = { ids, expires: now() + 3600 };
    return ids;
  }
  async details(ids: string[], short = false): Promise<Data[]> {
    if (!ids.length) return [];
    const data = await this.get("videos", {
      part: "snippet,contentDetails,status,statistics",
      id: ids.join(","),
    });
    return data
      .filter(
        (i: Data) =>
          i.status.privacyStatus !== "private" &&
          ["uploaded", "processed"].includes(i.status.uploadStatus),
      )
      .map((i: Data) => {
        const a = i.snippet,
          d = i.contentDetails,
          units: Data = { D: 86400, H: 3600, M: 60, S: 1 };
        const seconds = Array.from(
          String(d.duration).matchAll(/(\d+)([DHMS])/g),
        ).reduce((n, m) => n + Number(m[1]) * units[m[2]], 0);
        return {
          video: i.id,
          title: a.title,
          description: a.description.slice(0, 600),
          channel: a.channelTitle,
          channelId: a.channelId,
          published: a.publishedAt,
          cover: a.thumbnails.default.url,
          seconds,
          views: Number(i.statistics?.viewCount || 0),
          region: d.regionRestriction || {},
          adult: !!d.contentRating?.ytRating,
          unembeddable: !i.status.embeddable,
          live: a.liveBroadcastContent === "live",
          premiere: a.liveBroadcastContent === "upcoming",
          short:
            short ||
            (seconds <= 180 &&
              /#shorts?\b/i.test(a.title + " " + a.description)),
        };
      });
  }
  async add(base: Data) {
    if (this.s.output === "desktop") {
      const q = base.query.trim().toLowerCase();
      ensure(
        q && !/^(https?:|www\.)/i.test(q),
        "Desktop: используйте название из библиотеки. Для YouTube нужен браузер",
      );
      ensure(!base.rid || this.s.cfg.search, "Поиск выключен");
      const matches = this.catalog.filter(([, title]) =>
        title.toLowerCase().includes(q),
      );
      const exact = matches.filter(([, title]) => title.toLowerCase() === q);
      const choices = exact.length ? exact : matches;
      ensure(
        choices.length === 1,
        choices.length ? "Уточните название трека" : "Нет в библиотеке Desktop",
      );
      const [video, title, seconds] = choices[0];
      if (base.rid && seconds) {
        ensure(
          !this.s.cfg.minimum || seconds >= this.s.cfg.minimum,
          "Слишком короткий трек",
        );
        ensure(
          !this.s.cfg.maximum || seconds <= this.s.cfg.maximum,
          "Слишком длинный трек",
        );
      }
      const track: Data = {
        ...base,
        video,
        title,
        local: true,
        desktop: true,
        seconds,
        channel: "Desktop",
        views: 0,
      };
      check(this.s, track);
      if (base.rid && ["Все", "Поиск"].includes(this.s.cfg.review)) {
        track.choices = [];
        track.status = "На проверке";
        this.s.pending.push(track);
      } else enqueue(this.s, track, base.place);
      return track;
    }
    const s = this.s,
      q = base.query,
      { video, short } = parse(q);
    ensure(video || s.cfg.search, "Поиск выключен");
    const found: Data[] = [];
    let reason = "Видео не найдено";
    for (const info of await this.details(
      video ? [video] : await this.ids(q),
      short,
    )) {
      const t = {
        ...base,
        ...info,
        rank:
          similarity(q, info.title + " " + info.channel) -
          penalty(q, info.title),
      };
      try {
        check(s, t);
        found.push(t);
      } catch (e) {
        reason = (e as Error).message;
      }
    }
    ensure(found.length, reason);
    found.sort((a, b) => b.rank - a.rank);
    const [t, ...choices] = found;
    if (
      (!video && (t.rank < 0.5 || t.rank - choices[0]?.rank < 0.1)) ||
      (base.rid &&
        (s.cfg.review === "Все" || (!video && s.cfg.review === "Поиск")))
    ) {
      t.choices = choices;
      t.status = "На проверке";
      s.pending.push(t);
    } else enqueue(s, t, base.place);
    return t;
  }
  async replace(t: Data) {
    const s = this.s;
    if (!t.replacement) {
      const parts = t.title.split(/\s+[-–—]\s+/),
        artist =
          parts.length > 1
            ? parts.shift()
            : t.channel.replace(/(\s*-\s*topic|vevo|official)$/i, "").trim(),
        song =
          parts
            .join(" - ")
            .replace(
              /\s*[(\[]\s*(official\s+)?(music video|video|audio|lyrics?|visualizer|клип|текст песни)\s*[)\]]/gi,
              "",
            )
            .trim() || t.title;
      const queries = variants(song);
      if (artist && !song.toLowerCase().startsWith(artist.toLowerCase() + " "))
        queries.unshift(artist + " " + song);
      t.replacement = {
        artist,
        song,
        title: t.title,
        channel: t.channel,
        seconds: t.seconds,
        video: t.video,
        queries,
        attempts: [],
        seen: [t.video],
      };
      t.alternates = [];
    }
    const p = t.replacement;
    const reject = (v: string, reason: string) => {
      const a = p.attempts.find((x: Data) => x.ids.includes(v));
      if (a) a.rejected[v] = reason;
    };
    reject(t.video, t.reason);
    while (t.errors.length <= 5) {
      while (t.alternates.length) {
        const x = t.alternates.shift();
        try {
          check(s, { ...t, ...x }, t);
          ensure(
            !s.queue.some((i: Data) => i.video === x.video),
            "Уже в очереди",
          );
        } catch (e) {
          reject(x.video, (e as Error).message);
          continue;
        }
        Object.assign(t, x);
        s.pos = 0;
        t.reason += " · Замена " + t.errors.length + " из 5";
        return true;
      }
      if (
        p.attempts.length >=
        Math.min(s.cfg.alternativeQueries, p.queries.length)
      )
        break;
      const a: Data = {
        query: p.queries[p.attempts.length],
        ids: [],
        found: 0,
        rejected: {},
        duplicates: 0,
      };
      p.attempts.push(a);
      try {
        for (const v of await this.ids(a.query)) {
          if (p.seen.includes(v)) {
            a.duplicates++;
            continue;
          }
          p.seen.push(v);
          a.ids.push(v);
        }
        const results = await this.details(a.ids);
        for (const v of a.ids) {
          const x = results.find((i) => i.video === v);
          if (!x || x.unembeddable || x.live || x.premiere) {
            reject(v, "Встраивание недоступно");
            continue;
          }
          const title = similarity(p.song, x.title),
            artist = p.artist
              ? similarity(p.artist, x.title + " " + x.channel)
              : 1,
            delta = Math.abs(p.seconds - x.seconds),
            tol = Math.max(12, Math.min(45, p.seconds * 0.15));
          if (title < 0.7 || penalty(p.title, x.title))
            reject(v, "Не совпало название или версия");
          else if (artist < 0.5) reject(v, "Не совпал исполнитель");
          else if (delta > tol)
            reject(v, "Разница длительности " + delta + " с");
          else {
            a.found++;
            t.alternates.push({
              ...x,
              rank: 0.55 * title + 0.3 * artist + 0.15 * (1 - delta / tol),
            });
          }
        }
        t.alternates.sort((a: Data, b: Data) => b.rank - a.rank);
      } catch (e) {
        a.error = (e as Error).message;
        break;
      }
    }
    return false;
  }
}
