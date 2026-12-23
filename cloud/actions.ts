import {
  type Data,
  uid,
  now,
  check,
  enqueue,
  finish,
  replay,
  ensure,
  Youtube,
} from "./music.ts";
const reasons: Data = {
  2: "Некорректный ID",
  5: "Ошибка HTML5",
  100: "Видео удалено или доступ ограничен",
  101: "Владелец запретил встраивание",
  150: "Владелец запретил встраивание",
  153: "Не передан Referer",
};
function patch(obj: Data, data: Data) {
  for (const [k, v] of Object.entries(data)) {
    ensure(Object.hasOwn(obj, k) && typeof v === typeof obj[k]);
    if (typeof v === "number")
      ensure(
        Number.isSafeInteger(v) &&
          v >= (k === "interrupt" ? -1 : 0) &&
          v <= 1000000000,
      );
    if (typeof v === "string") ensure(v.length <= 600);
  }
  Object.assign(obj, data);
}
export async function action(s: Data, d: Data, yt: Youtube, owner: boolean) {
  const c = s.cfg,
    q = s.queue,
    p = s.pending,
    t = q[0],
    a = d.a,
    x = [
      ...q,
      ...p,
      ...s.history,
      ...s.favorites,
      ...Object.values(s.lists).flat(),
    ].find((i) => i.id === d.id);
  if (!owner)
    ensure(
      ![
        "moderators",
        "commands",
        "activate",
        "deactivate",
        "session",
        "keys",
        "rotate",
      ].includes(a) &&
        (a !== "cfg" ||
          Object.keys(d.data).every((k) =>
            ["volume", "mute", "lastVolume", "auto", "hidden"].includes(k),
          )),
      "Только владелец",
    );
  if (
    [
      "failed",
      "ended",
      "play",
      "pause",
      "next",
      "refund",
      "skip",
      "seek",
    ].includes(a) &&
    ((d.id && t?.id !== d.id) || (d.video && t?.video !== d.video))
  )
    return;
  switch (a) {
    case "activate":
      s.active = true;
      c.accepting = false;
      break;
    case "deactivate":
      s.active = false;
      c.accepting = false;
      break;
    case "moderators":
      ensure(
        Array.isArray(d.ids) &&
          d.ids.length < 100 &&
          d.ids.every((v: any) => typeof v === "string" && /^\d+$/.test(v)),
      );
      s.moderators = d.ids;
      break;
    case "cfg":
      ensure(
        !d.data.accepting || (s.active && !s.panic),
        "Сначала подключите облачную награду",
      );
      ensure(!s.panic || !(d.data.mute === false || d.data.hidden === false));
      ensure(
        (d.data.volume ?? 0) <= 100 &&
          (d.data.lastVolume ?? 1) > 0 &&
          (d.data.lastVolume ?? 1) <= 100 &&
          (d.data.cost ?? 1) > 0 &&
          (d.data.alternativeQueries ?? 1) >= 1 &&
          (d.data.alternativeQueries ?? 1) <= 5,
      );
      patch(c, d.data);
      break;
    case "keys":
      patch(s.keys, d.data);
      break;
    case "commands":
      ensure(
        Object.values(d.data).every(
          (v: any) => Array.isArray(v) && [0, 1, 2].includes(v[0]) && v[1] >= 0,
        ),
      );
      s.commands = d.data;
      break;
    case "widgetStyle":
      patch(s.widget, d.data);
      break;
    case "preset":
      ensure(!["__proto__", "constructor"].includes(d.name));
      s.presets[d.name] = { ...s.widget };
      break;
    case "reset":
      s.widget = { ...s.defaultWidget };
      break;
    case "panic":
      s.panic = true;
      s.paused = true;
      Object.assign(c, { mute: true, hidden: true, accepting: false });
      break;
    case "resume":
      s.panic = false;
      s.paused = false;
      Object.assign(c, { mute: false, hidden: false });
      break;
    case "toggle":
    case "stop":
    case "play":
    case "pause":
      ensure(!s.panic);
      s.paused = a === "toggle" ? !s.paused : a !== "play";
      if (a === "stop") {
        s.pos = 0;
        s.seek = uid();
        s.seekSource = "";
      }
      break;
    case "desktopRepeat":
      s.desktopRepeat = !s.desktopRepeat;
      break;
    case "widget":
      ensure(!s.panic);
      c.hidden = !c.hidden;
      break;
    case "up":
    case "down":
      c.volume = Math.max(0, Math.min(100, c.volume + (a === "up" ? 5 : -5)));
      break;
    case "mute":
      if (c.mute || !c.volume) {
        c.volume = c.lastVolume;
        c.mute = false;
      } else c.mute = true;
      break;
    case "retryYoutube":
      s.failures = 0;
      s.status.outage = false;
      s.paused = s.panic;
      break;
    case "prev": {
      const last = s.history.find((i: Data) => i.video);
      if (last) replay(s, last, "now");
      break;
    }
    case "cancel":
      s.prompt = null;
      break;
    case "seek":
      if (t) {
        ensure(Number.isFinite(d.value));
        s.pos = Math.min(t.seconds, Math.max(0, d.value));
        s.seek = uid();
        s.seekSource = d.source || "";
      }
      break;
    case "failed":
      if (!t) return;
      t.reason = t.local
        ? "Локальный файл недоступен"
        : "YouTube " + d.code + ": " + (reasons[d.code] || "Плеер не отвечает");
      t.errors = [
        ...(t.errors || []),
        { video: t.video, code: d.code, reason: t.reason },
      ];
      if (!t.local) {
        if ([2, 100, 101, 150].includes(d.code)) {
          if (
            c.alternatives &&
            ([101, 150].includes(d.code) || t.alternates) &&
            (await yt.replace(t))
          )
            break;
        } else if ((s.failures = (s.failures || 0) + 1) >= 3) {
          s.paused = true;
          s.status.outage = true;
          break;
        }
      }
      finish(s, t, "Ошибка воспроизведения", true);
      break;
    case "next":
    case "refund":
    case "skip":
    case "ended":
      if (!t) return;
      if (a === "next" && t.rid && c.skip === "Спросить") s.prompt = t.id;
      else
        finish(
          s,
          t,
          a === "ended" ? "Воспроизведён" : "Пропущен",
          a === "refund" || (a === "next" && c.skip === "Вернуть"),
        );
      break;
    case "add":
      await yt.add({
        id: uid(),
        query: d.query.trim().slice(0, 500),
        place: d.place,
        cost: 0,
        user: "Стример",
        session: s.session,
        at: now(),
      });
      break;
    case "file":
      ensure(
        /^[a-f0-9-]{36}$/.test(d.video) &&
          d.seconds > 0 &&
          Number.isSafeInteger(d.seconds),
      );
      replay(s, {
        video: d.video,
        local: true,
        seconds: d.seconds,
        views: 0,
        title: d.title,
        channel: "Локальный файл",
      });
      break;
    case "move": {
      ensure(q.includes(x) && Number.isInteger(d.index) && d.index >= 0);
      q.splice(q.indexOf(x), 1);
      q.splice(d.index, 0, x);
      if (t !== q[0]) {
        t.resumePos = s.pos;
        s.pos = q[0].resumePos || 0;
        s.paused = s.panic;
      }
      break;
    }
    case "shuffle":
      for (let i = q.length - 1; i > 1; i--) {
        const j = 1 + Math.floor(Math.random() * i);
        [q[i], q[j]] = [q[j], q[i]];
      }
      break;
    case "clear":
      for (const i of [...q])
        if (d.ids.includes(i.id)) finish(s, i, "Пропущен", !!d.refund);
      break;
    case "approve": {
      ensure(p.includes(x));
      const y = [x, ...x.choices][d.index];
      check(s, y, x);
      p.splice(p.indexOf(x), 1);
      delete y.choices;
      enqueue(s, y);
      break;
    }
    case "remove":
      ensure(p.includes(x) || q.includes(x));
      finish(s, x, p.includes(x) ? "Отклонён" : "Пропущен", !!d.refund);
      break;
    case "retry": {
      const b = s.billing[d.rid];
      ensure(["Ошибка", "Вручную"].includes(b?.state));
      b.state = "Ожидает";
      b.retry = 0;
      break;
    }
    case "block":
      ensure(d.value.trim());
      s.blocks.push({
        id: uid(),
        kind: d.kind,
        value: d.value.trim(),
        at: now(),
        reason: d.reason,
        until: d.minutes > 0 ? now() + 60 * d.minutes : 0,
        session: d.minutes === -1,
      });
      if (x && (q.includes(x) || p.includes(x))) finish(s, x, "Отклонён", true);
      break;
    case "unblock":
      s.blocks = s.blocks.filter((b: Data) => b.id !== d.id);
      break;
    case "session":
      s.session = Math.floor(now());
      s.blocks = s.blocks.filter((b: Data) => !b.session);
      break;
    case "fav": {
      ensure(x?.video);
      const i = s.favorites.findIndex((v: Data) => v.video === x.video);
      if (i < 0) s.favorites.push({ ...x });
      else s.favorites.splice(i, 1);
      break;
    }
    case "list": {
      ensure(
        typeof d.name === "string" &&
          d.name.trim() &&
          !Object.hasOwn(Object.prototype, d.name),
      );
      if (d.delete) delete s.lists[d.name];
      else {
        const list = (s.lists[d.name] ??= []);
        if ("index" in d) list.splice(d.index, 1);
        else
          list.push(...(d.all ? q : x ? [x] : []).map((i: Data) => ({ ...i })));
      }
      break;
    }
    case "replay":
      ensure(x?.video);
      replay(s, x, d.place);
      break;
    case "batch": {
      const selected = [...(d.name ? s.lists[d.name] : s.favorites)];
      if (d.random) selected.sort(() => Math.random() - 0.5);
      for (const item of selected) replay(s, item);
      break;
    }
    default:
      throw Error("Неизвестная команда");
  }
  if (!c.mute && c.volume) c.lastVolume = c.volume;
  if (s.panic || s.status.outage) s.paused = true;
}
export function background(s: Data) {
  const c = s.cfg,
    q = s.queue,
    songs = s.lists[c.background];
  if (!c.auto || s.paused || s.panic || s.status.outage) return;
  if (q[0]?.bg && q[1] && c.interrupt >= 0 && now() - q[1].at >= c.interrupt)
    finish(s, q[0], "Пропущен");
  if (!q.length && songs?.length) {
    for (let i = 0; i < songs.length; i++) {
      const index = (s.index || 0) % songs.length;
      s.index = index + 1;
      if (!!songs[index].desktop !== (s.output === "desktop")) continue;
      try {
        replay(s, songs[index], "end", true);
        return;
      } catch {}
    }
  }
}
