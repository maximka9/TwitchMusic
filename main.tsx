import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AudioLines,
  House,
  History,
  Heart,
  ListMusic,
  Shield,
  Monitor,
  ChartColumn,
  Settings,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  OctagonX,
  Plus,
  Shuffle,
  Trash2,
  Power,
  PanelLeft,
  Music2,
  RotateCcw,
  RotateCw,
  Repeat1,
  Square,
  ExternalLink,
  Search,
  GripVertical,
  Radio,
  Copy,
  FolderPlus,
  ArrowUp,
  ArrowDown,
  X,
  UserX,
  Ban,
  FileAudio,
  Maximize2,
} from "lucide-react";
import "@fontsource-variable/inter";
import "./style.css";
declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady: any;
  }
}
import { media } from "./cloud/browser";
import { Playback } from "./cloud/playback";
import { commandHelp, settingHelp } from "./setting-help";
const cloud = import.meta.env.MODE === "cloud";
let connection: WebSocket | undefined,
  lastTick = 0,
  lastPosition = 0,
  runningSince = 0;
const publicView = location.pathname == "/widget",
  playerView = cloud && location.pathname !== "/compact",
  compact = location.pathname == "/compact";
let playback: Playback | undefined;
if (location.hash && (!cloud || publicView)) {
  sessionStorage.keyToken = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
}
const auth: Record<string, string> = cloud
  ? {}
  : { Authorization: "Bearer " + sessionStorage.keyToken };
let s: any = {},
  c: any = {},
  q: any[] = [],
  t: any,
  send: any,
  notify: any,
  repeat = false,
  engine: any;
const time = (n = 0) =>
  Math.floor(n / 60) + ":" + String(Math.floor(n % 60)).padStart(2, "0");
const stamp = (x: number) => new Date(x * 1000).toLocaleString("ru-RU");
const url = (x: any) =>
  x.local ? "/media/" + x.video : "https://youtu.be/" + x.video;
async function api(a: string, data: any = {}) {
  try {
    if (cloud && a === "tick") {
      if (!s.master || !connection || connection.readyState !== 1) return {};
      s.pos = Math.floor(data.value);
      lastPosition = s.pos;
      runningSince = performance.now();
      send({});
      if (!lastTick || performance.now() - lastTick > 15000) {
        lastTick = performance.now();
        connection.send(JSON.stringify(data));
      }
      return {};
    }
    if (a === "seek" || (a === "cfg" && data.data?.volume !== undefined))
      data = { ...data, client: source, sequence: ++sliderSequence };
    const r = await fetch("/api", {
      method: "POST",
      keepalive: a === "cfg" || a === "seek",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ a, ...data }),
    });
    if (!r.ok) throw Error((await r.json()).detail);
    return await r.json();
  } catch (e) {
    notify(String(e));
    return null;
  }
}
const cfg = (data: any) => api("cfg", { data });
function button(label: string, I: any, fn: any, active = false) {
  return (
    <button
      title={label}
      aria-label={label}
      className={active ? "active" : ""}
      onClick={fn}
    >
      <I size={18} />
    </button>
  );
}
function copy(v: string) {
  navigator.clipboard.writeText(v).then(() => notify("Скопировано"));
}
function download(name: string, data: string) {
  let a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function cover(x: any) {
  return x?.cover ? (
    <img className="cover" src={x.cover} />
  ) : (
    <span className="cover">
      <Music2 />
    </span>
  );
}
function toggleFav(x: any) {
  return button(
    "Избранное",
    Heart,
    () => api("fav", { id: x.id }),
    s.favorites.some((v: any) => v.video === x.video),
  );
}
let ytPromise: Promise<any> | undefined;
function loadYT() {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    const fail = () => {
      clearTimeout(timer);
      el.remove();
      reject(new Error("YouTube недоступен"));
    };
    const timer = setTimeout(fail, 15000);
    el.onerror = fail;
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timer);
      resolve(window.YT);
    };
    el.src = "https://www.youtube.com/iframe_api";
    document.head.append(el);
  });
}
function yt(): Promise<any> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  return (ytPromise ??= loadYT()
    .catch(() => {
      notify("YouTube не отвечает. Повторное подключение…");
      return loadYT();
    })
    .catch((e) => {
      ytPromise = undefined;
      throw e;
    }));
}
const source = crypto.randomUUID();
let sliderSequence = 0;
type Sound = { volume: number; mute: boolean; lastVolume: number };
let desired: Sound | undefined;
let scrubbing = false;

// Keep the preview until a snapshot includes the last acknowledged write.
function useSlider<T>(
  remote: T,
  write: (value: T) => Promise<any>,
  preview: (value: T) => void,
) {
  const [draft, setDraft] = useState<T>();
  const pending = useRef<{ value: T; revision: number; dirty: boolean } | null>(
    null,
  );
  const dragging = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const [, refresh] = useState(0);
  const flush = () => {
    clearTimeout(timer.current);
    const job = pending.current;
    if (!job?.dirty) return;
    job.dirty = false;
    write(job.value).then((response) => {
      if (pending.current !== job) return;
      job.revision = response?.revision ?? -1;
      refresh((n) => n + 1);
    });
  };
  const change = (value: T, instant = false) => {
    preview(value);
    setDraft(value);
    pending.current = { value, revision: Infinity, dirty: true };
    clearTimeout(timer.current);
    if (instant) flush();
    else timer.current = window.setTimeout(flush, 150);
  };
  useEffect(() => {
    if (
      !dragging.current &&
      pending.current &&
      s.revision >= pending.current.revision
    ) {
      pending.current = null;
      setDraft(undefined);
    }
  });
  useEffect(() => {
    const leave = () => flush();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);
  const end = () => {
    dragging.current = false;
    flush();
    refresh((n) => n + 1);
  };
  return {
    active: draft !== undefined,
    value: draft ?? remote,
    change,
    events: {
      onPointerDown: (e: React.PointerEvent<HTMLInputElement>) => {
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
      },
      onLostPointerCapture: end,
      onPointerUp: end,
      onPointerCancel: end,
      onBlur: end,
      onKeyUp: end,
    },
  };
}
function Player({ x, clip = false }: any) {
  let ref = useRef<HTMLDivElement>(null),
    p = useRef<any>(null);
  const paused = s.paused,
    pos = s.pos;
  useEffect(() => {
    let fileURL = "";
    let alive = true,
      local = x.local,
      host = ref.current!,
      id = x.id,
      ready = false;
    let last = 0,
      changed = Date.now(),
      failed = false;
    const fail = (code = 0) => {
      if (!alive || clip || failed || s.status.outage) return;
      failed = true;
      api("failed", { id, video: x.video, code }).then((r) => {
        if (r?.message) notify(r.message);
      });
    };
    function event(a: string) {
      if (!alive || clip || failed) return;
      if (a == "ended" && repeat) {
        seek(0);
        play();
        return;
      }
      api(a, { id, video: x.video });
    }
    function seek(n: number) {
      if (local) p.current.currentTime = n;
      else p.current.seekTo(n, true);
    }
    function play() {
      if (local) p.current.play().catch(() => event("pause"));
      else p.current.playVideo();
    }
    function pause() {
      if (local) p.current.pause();
      else p.current.pauseVideo();
    }
    function volume(sound: Sound = desired ?? c) {
      const level = clip ? 0 : sound.volume;
      const silent = clip || s.panic || sound.mute || level === 0;
      if (local) {
        if (silent) p.current.muted = true;
        p.current.volume = level / 100;
        if (!silent) p.current.muted = false;
      } else {
        if (silent) p.current.mute();
        p.current.setVolume(level);
        if (!silent) p.current.unMute();
      }
    }
    function start(obj: any) {
      if (!alive) return;
      p.current = obj;
      ready = true;
      volume();
      if (s.pos > 0) seek(s.pos);
      if (!clip) engine = { seek, play, pause, volume, id };
      if (!s.paused) play();
    }
    if (local) {
      const v = document.createElement("video");
      host.append(v);
      v.muted = true;
      v.volume = 0;
      v.controls = !clip;
      if (cloud) {
        media(x.video)
          .then((blob) => {
            if (alive) {
              fileURL = URL.createObjectURL(blob);
              v.src = fileURL;
            }
          })
          .catch(() => {
            if (!clip) {
              notify("Файл отсутствует в браузере плеера");
              fail();
            }
          });
      } else v.src = url(x);
      v.onloadedmetadata = () => start(v);
      v.onended = () => event("ended");
      v.onerror = () => fail();
      v.onpause = () => {
        if (!v.ended && !s.paused) event("pause");
      };
      v.onplay = () => {
        if (s.paused) event("play");
      };
    } else
      yt()
        .then((YT) => {
          if (!alive) return;
          const el = document.createElement("div");
          host.append(el);
          new YT.Player(el, {
            videoId: x.video,
            playerVars: {
              autoplay: 0,
              mute: 1,
              playsinline: 1,
              origin: location.origin,
            },
            events: {
              onReady: (e: any) => start(e.target),
              onError: (e: any) => fail(Number(e.data) || 0),
              onAutoplayBlocked: () => {
                event("pause");
                notify("Нажмите ▶ в плеере");
              },
              onStateChange: (e: any) => {
                if (!ready) return;
                if (e.data === 0) event("ended");
                if (e.data === 2 && !s.paused) event("pause");
                if (e.data === 1 && s.paused) event("play");
              },
            },
          });
        })
        .catch(() => fail());
    const timer = setInterval(() => {
      if (failed) return;
      if (s.paused || scrubbing) changed = Date.now();
      if (!ready) {
        if (Date.now() - changed > 45000) fail();
        return;
      }
      let now = local ? p.current.currentTime : p.current.getCurrentTime();
      if (now !== last) {
        last = now;
        changed = Date.now();
      }
      if (!s.paused && Date.now() - changed > 30000) fail();
      if (clip) {
        volume();
        if (Math.abs(now - s.pos) > 2) seek(s.pos);
      } else if (!scrubbing && !s.paused && Number.isFinite(now))
        api("tick", { id, video: x.video, value: now, seek: s.seek });
    }, 1000);
    return () => {
      alive = false;
      clearInterval(timer);
      if (!clip) engine = null;
      p.current?.destroy?.();
      p.current = null;
      host.replaceChildren();
      if (fileURL) URL.revokeObjectURL(fileURL);
    };
  }, [x.id, x.video]);
  useEffect(() => {
    if (clip && p.current) {
      let v = p.current;
      if (x.local) {
        if (paused) v.pause();
        else v.play().catch(() => {});
      } else if (paused) v.pauseVideo();
      else v.playVideo();
    } else if (engine?.id === x.id) {
      if (paused) engine.pause();
      else engine.play();
    }
  }, [paused]);
  useEffect(() => {
    if (
      !clip &&
      !scrubbing &&
      s.seekSource !== source &&
      p.current &&
      engine?.id === x.id
    )
      engine.seek(pos);
  }, [s.seek]);
  useEffect(() => {
    if (!clip && !scrubbing && p.current && paused && pos === 0)
      engine?.seek(0);
  }, [pos, paused]);
  return <div ref={ref} className="video" />;
}
const playbackLabels: Record<string, string> = {
  idle: "Очередь пуста",
  waiting: "Ожидание подключения или освобождения плеера",
  ready: "Готов к воспроизведению",
  loading: "Загрузка",
  playing: "Воспроизводится",
  buffering: "Буферизация",
  paused: "Пауза",
  hidden: "Поставлено на паузу, пока плеер вне поля зрения",
  blocked: "Браузер заблокировал автозапуск. Нажмите «Воспроизвести».",
  ended: "Трек завершён",
  error: "Ошибка плеера. Подробности в диагностике.",
};
function updatePlayback() {
  playback?.update(
    {
      track: t,
      playerKey: s.playerKey,
      paused: !!(s.paused || s.status?.outage),
      pos: s.pos ?? 0,
      seek: s.seek,
      seekSource: s.seekSource,
      sound: { volume: c.volume ?? 0, mute: c.mute || s.panic },
    },
    source,
  );
}
function CloudPlayer() {
  const host = useRef<HTMLDivElement>(null);
  const iframe = useRef<HTMLDivElement>(null);
  const [, render] = useState(0);
  useEffect(() => {
    const player = new Playback(host.current!, iframe.current!, {
      loadApi: yt,
      state: (data) => {
        if (connection?.readyState === WebSocket.OPEN)
          connection.send(JSON.stringify(data));
      },
      tick: (track, value, seek) =>
        void api("tick", { id: track.id, video: track.video, value, seek }),
      report: async (a, track, playerKey, code) =>
        publicView
          ? (() => {
              if (connection?.readyState !== 1) return false;
              if (a === "ended" || a === "failed")
                connection.send(
                  JSON.stringify({
                    type: "event",
                    a,
                    id: track.id,
                    video: track.video,
                    playerKey,
                    code,
                    seek: s.seek,
                  }),
                );
              return false;
            })()
          : !!(await api(a, {
              id: track.id,
              video: track.video,
              playerKey,
              code,
            })),
      changed: () => render((n) => n + 1),
      repeat: () => !!s.repeatTrack,
      scrubbing: () => scrubbing,
    });
    playback = player;
    engine = {
      volume: (sound: Sound) =>
        player.volume({ volume: sound.volume, mute: sound.mute || s.panic }),
      seek: (value: number) => player.seek(value),
      play: () => player.play(true),
      pause: () => player.pause(),
    };
    updatePlayback();
    return () => {
      playback = undefined;
      engine = null;
      player.dispose();
    };
  }, []);
  return (
    <div
      hidden={
        !s.master ||
        !t ||
        (publicView && t.local && (s.hidden || s.widget.mode !== "С клипом"))
      }
    >
      <div className="player-window-media" ref={host}>
        <div ref={iframe} />
      </div>
      {playback?.state === "blocked" && (
        <button onClick={() => playback?.play(true)}>Воспроизвести</button>
      )}
    </div>
  );
}
function Progress() {
  const track = t;
  const max = track?.seconds || 1;
  const slider = useSlider<number>(
    s.pos,
    (n) =>
      api("seek", {
        id: track?.id,
        video: track?.video,
        value: n,
        source: engine && (!cloud || s.master) ? source : "",
      }),
    (n) => {
      scrubbing = true;
      engine?.seek(n);
    },
  );
  useEffect(() => {
    scrubbing = slider.active;
  }, [slider.active]);
  useEffect(
    () => () => {
      scrubbing = false;
    },
    [],
  );
  return (
    <div className="row">
      <small>{time(slider.value)}</small>
      <input
        aria-label="Перемотка"
        type="range"
        disabled={!track}
        min="0"
        max={max}
        value={slider.value}
        {...slider.events}
        onMouseMove={(e) =>
          (e.currentTarget.title = time(
            (e.nativeEvent.offsetX / e.currentTarget.clientWidth) * max,
          ))
        }
        onChange={(e) => slider.change(+e.target.value)}
      />
      <small>{time(track?.seconds)}</small>
    </div>
  );
}
function SoundControls() {
  const slider = useSlider<Sound>(
    { volume: c.volume, mute: c.mute, lastVolume: c.lastVolume },
    (value) => api("cfg", { data: value }),
    (value) => {
      desired = value;
      engine?.volume(value);
    },
  );
  const { volume, mute, lastVolume } = slider.value;
  const [editing, edit] = useState(false);
  const wheel = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (
      desired?.volume === volume &&
      desired.mute === mute &&
      desired.lastVolume === lastVolume &&
      !s.panic
    )
      return;
    desired = { volume, mute, lastVolume };
    engine?.volume(desired);
  }, [volume, mute, lastVolume, s.panic]);
  useEffect(
    () => () => {
      desired = undefined;
    },
    [],
  );
  function change(raw: number, instant = false) {
    const n = Math.max(0, Math.min(100, Math.round(raw)));
    slider.change(
      {
        volume: n,
        mute,
        lastVolume: mute ? lastVolume : n || volume || lastVolume,
      },
      instant,
    );
  }
  function toggle() {
    if (s.panic) return;
    slider.change(
      mute || !volume
        ? { volume: lastVolume, mute: false, lastVolume }
        : { volume, mute: true, lastVolume: volume },
      true,
    );
  }
  useEffect(() => {
    const node = wheel.current!;
    const handle = (e: WheelEvent) => {
      e.preventDefault();
      if (e.deltaY)
        change((desired?.volume ?? volume) - Math.sign(e.deltaY) * 2);
    };
    node.addEventListener("wheel", handle, { passive: false });
    return () => node.removeEventListener("wheel", handle);
  });
  return (
    <>
      {button("Звук", mute || !volume ? VolumeX : Volume2, toggle)}
      <input
        aria-label="Громкость"
        type="range"
        min="0"
        max="100"
        ref={wheel}
        value={volume}
        {...slider.events}
        onChange={(e) => change(+e.target.value)}
      />
      {editing ? (
        <input
          aria-label="Процент громкости"
          type="number"
          min="0"
          max="100"
          autoFocus
          defaultValue={volume}
          style={{ width: 60, padding: 3 }}
          onFocus={(e) => e.target.select()}
          onBlur={(e) => {
            if (e.target.value !== "") change(+e.target.value, true);
            edit(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") {
              e.currentTarget.value = "";
              e.currentTarget.blur();
            }
          }}
        />
      ) : (
        <button
          title="Ввести громкость"
          style={{
            padding: 0,
            width: "3ch",
            fontVariantNumeric: "tabular-nums",
          }}
          onClick={() => edit(true)}
        >
          {volume}
        </button>
      )}
    </>
  );
}
function Controls() {
  function jump(n: number) {
    const value = Math.min(t.seconds, Math.max(0, n));
    engine?.seek(value);
    api("seek", {
      value,
      id: t.id,
      video: t.video,
      source: engine && (!cloud || s.master) ? source : "",
    });
  }
  return (
    <footer>
      <div className="row now">
        {cover(t)}
        <div className="grow">
          <b>{t?.title || "Нет воспроизведения"}</b>
          <small>{t?.user || "CAMCA Music"}</small>
        </div>
      </div>
      <div className="transport">
        <div className="row center">
          {button(
            "Повтор",
            Repeat1,
            () => {
              if (cloud) return void api("repeatTrack");
              repeat = !repeat;
              send({});
            },
            cloud ? !!s.repeatTrack : repeat,
          )}
          {button("−10 сек", RotateCcw, () => t && jump(s.pos - 10))}
          {button("Предыдущий", SkipBack, () => api("prev"))}
          <button
            className="round"
            onClick={() => {
              if (playerView && s.master && s.paused) return engine?.play();
              if (s.paused) engine?.play();
              api("toggle");
            }}
          >
            {s.paused || !t ? <Play /> : <Pause />}
          </button>
          {button("Следующий", SkipForward, () => api("next", { id: t?.id }))}
          {button("+10 сек", RotateCw, () => t && jump(s.pos + 10))}
          {button("Стоп", Square, () => {
            engine?.pause();
            engine?.seek(0);
            api("stop");
          })}
        </div>
        <Progress key={t?.id + ":" + t?.video} />
      </div>
      <div className="row sound">
        <SoundControls />
        {button("Виджет OBS", Monitor, () => api("widget"), !c.hidden)}
        <button
          className="danger"
          title="Экстренный стоп"
          onClick={() => {
            engine?.pause();
            api("panic");
          }}
        >
          <OctagonX />
        </button>
      </div>
    </footer>
  );
}
function block(x: any, kind: string) {
  const reason = prompt("Причина блокировки и возврата баллов", "Модерация");
  if (reason !== null)
    api("block", {
      kind,
      id: x.id,
      value: kind == "Видео" ? x.video : x.user,
      reason,
      minutes: 0,
    });
}
function Replacement({ track }: any) {
  const plan = track.replacement;
  if (!plan) return null;
  return (
    <details>
      <summary>
        Поиск замен · {plan.title} · найдено{" "}
        {plan.attempts.reduce((n: number, a: any) => n + a.found, 0)}
      </summary>
      {plan.attempts.map((a: any) => (
        <div key={a.query}>
          <small>
            «{a.query}» · найдено {a.found} · повторов {a.duplicates} {a.error}
          </small>
          {Object.entries(a.rejected).map(([v, r]) => (
            <small key={v}>
              {v} · {String(r)}
            </small>
          ))}
        </div>
      ))}
    </details>
  );
}
function row(x: any, i: number, mode: string, list = "") {
  const id = x.id,
    bill = s.billing[x.rid],
    waiting = mode == "pending",
    line = mode == "queue";
  return (
    <article
      key={id + i}
      draggable={line}
      onDragStart={(e) => e.dataTransfer.setData("text/plain", id)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        if (line)
          api("move", {
            id: e.dataTransfer.getData("text/plain"),
            index: i + 1,
          });
      }}
    >
      <div className="row">
        {line && (
          <>
            <GripVertical size={14} />
            {i + 1}
          </>
        )}
        {cover(x)}
        <div className="grow">
          <b title={x.title}>{x.title || x.query}</b>
          <small>
            {x.user} · {stamp(x.at)} · {x.cost} б.
          </small>
          {line && (
            <small>
              {x.views.toLocaleString("ru")} просмотров · Старт ~
              {new Date(
                Date.now() +
                  1000 *
                    (q.slice(0, i + 1).reduce((a, b) => a + b.seconds, 0) -
                      s.pos),
              ).toLocaleTimeString()}{" "}
              · {x.status}
            </small>
          )}
          {mode == "history" && <Replacement track={x} />}
          {mode == "history" && (
            <small>
              {x.status} {x.reason}{" "}
              {x.errors?.length > 1 && (
                <span>
                  {x.errors.map((e: any) => (
                    <span key={e.video}>
                      <br />
                      {e.video} · {e.reason}
                    </span>
                  ))}
                </span>
              )}{" "}
              ·{" "}
              {bill?.state == "CANCELED"
                ? "Баллы возвращены"
                : bill?.state == "FULFILLED"
                  ? "Подтверждён"
                  : bill?.state}
            </small>
          )}
        </div>
        <small>{time(x.seconds)}</small>
        {x.video && toggleFav(x)}
      </div>
      {waiting && (
        <div>
          Запрос «{x.query}»
          {[x, ...x.choices].map((v: any, n: number) => (
            <div className="row" key={n}>
              <a href={url(v)} target="_blank">
                {v.title}
              </a>
              <button onClick={() => api("approve", { id, index: n })}>
                Одобрить
              </button>
            </div>
          ))}
        </div>
      )}
      {["Ошибка", "Вручную"].includes(bill?.state) && (
        <button onClick={() => api("retry", { rid: x.rid })}>
          Повторить расчёт · {bill.target}
        </button>
      )}
      <div className="quick row">
        {x.video && (
          <>
            {!waiting && (
              <>
                {button("Сейчас", Play, () =>
                  line
                    ? api("move", { id, index: 0 })
                    : api("replay", { id, place: "now" }),
                )}
                {button("Следующим", ArrowUp, () =>
                  line
                    ? api("move", { id, index: 1 })
                    : api("replay", { id, place: "next" }),
                )}
                {button("В конец", line ? ArrowDown : Plus, () =>
                  line
                    ? api("move", { id, index: q.length })
                    : api("replay", { id }),
                )}
              </>
            )}
            {button("В плейлист", FolderPlus, () => {
              const name = prompt("Название плейлиста");
              if (name) api("list", { id, name });
            })}
            <a href={url(x)} target="_blank">
              <ExternalLink size={16} />
            </a>
            {button("Копировать", Copy, () =>
              copy(new URL(url(x), location.href).href),
            )}
          </>
        )}
        {(line || waiting) && (
          <>
            {button("Удалить с возвратом", Trash2, () =>
              api("remove", { id, refund: true }),
            )}
            {button(
              "Без возврата",
              X,
              () =>
                confirm("Удалить без возврата?") &&
                api("remove", { id, refund: false }),
            )}
            {button("Заблокировать видео", Ban, () => block(x, "Видео"))}
            {button("Заблокировать зрителя", UserX, () => block(x, "Зритель"))}
          </>
        )}
        {mode == "list" &&
          button("Убрать", Trash2, () => api("list", { name: list, index: i }))}
      </div>
    </article>
  );
}
function Queue() {
  const [pending, set] = useState(false),
    items = pending ? s.pending : q.slice(1);
  function clear(refund: boolean, user = false) {
    const who = user ? prompt("Ник зрителя") : null;
    if (user && !who) return;
    const arr = items.filter((x: any) => !who || x.user == who);
    if (
      arr.length &&
      confirm(
        "Удалить заказов: " +
          arr.length +
          ". Вернуть баллов: " +
          (refund ? arr.reduce((a: number, b: any) => a + b.cost, 0) : 0) +
          "?",
      )
    )
      api("clear", { refund, ids: arr.map((x: any) => x.id) });
  }
  return (
    <section>
      <div className="row">
        <h2 className="grow">
          Очередь <em>{q.slice(1).length}</em>
        </h2>
        {button("Перемешать", Shuffle, () => api("shuffle"))}
        {button("Сохранить очередь", FolderPlus, () => {
          let name = prompt("Плейлист");
          if (name) api("list", { name, all: true });
        })}
      </div>
      <div className="row wrap">
        <button className={!pending ? "active" : ""} onClick={() => set(false)}>
          Далее
        </button>
        <button className={pending ? "active" : ""} onClick={() => set(true)}>
          На проверке · {s.pending.length}
        </button>
        <label>
          <input
            type="checkbox"
            checked={c.auto}
            onChange={() => cfg({ auto: !c.auto })}
          />{" "}
          Автоплей
        </label>
      </div>
      {items.length ? (
        items.map((x: any, i: number) =>
          row(x, i, pending ? "pending" : "queue"),
        )
      ) : (
        <div className="empty">
          <ListMusic size={36} />
          <h3>{pending ? "Нет заявок" : "Очередь пуста"}</h3>
          <small>
            {pending
              ? "Здесь появятся спорные запросы"
              : "Добавьте трек или включите заказы Twitch"}
          </small>
        </div>
      )}
      {!pending && items.length > 0 && (
        <details>
          <summary>Очистить очередь</summary>
          <button onClick={() => clear(true)}>С возвратом</button>
          <button onClick={() => clear(false)}>Без возврата</button>
          <button onClick={() => clear(true, true)}>По зрителю</button>
        </details>
      )}
    </section>
  );
}
function Add() {
  const [busy, set] = useState(false);
  return (
    <form
      className="row add"
      onSubmit={async (e) => {
        e.preventDefault();
        let form = e.currentTarget;
        set(true);
        if (await api("add", Object.fromEntries(new FormData(form))))
          form.reset();
        set(false);
      }}
    >
      <Search size={20} />
      <input
        required
        className="grow"
        name="query"
        placeholder="Ссылка YouTube или название трека"
      />
      <select name="place">
        <option value="end">В конец</option>
        <option value="next">Следующим</option>
        <option value="now">Сейчас</option>
      </select>
      <button className="primary" disabled={busy}>
        {busy ? "…" : <Plus />}
      </button>
      <label title="Локальный файл">
        <FileAudio />
        <input
          hidden
          type="file"
          accept="audio/*,video/*"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const v = document.createElement("video");
            v.src = URL.createObjectURL(file);
            v.onerror = () => notify("Не удалось прочитать файл");
            v.onloadedmetadata = async () => {
              if (cloud) {
                const video = crypto.randomUUID();
                try {
                  await media(video, file);
                  await api("file", {
                    title: file.name,
                    video,
                    seconds: Math.ceil(v.duration),
                  });
                } catch {
                  notify("Недостаточно места в браузере");
                }
                URL.revokeObjectURL(v.src);
                return;
              }
              const body = new FormData();
              body.append("file", file);
              const r = await fetch(
                "/api/upload?seconds=" + Math.ceil(v.duration),
                { method: "POST", headers: auth, body },
              );
              if (!r.ok) notify("Ошибка загрузки");
              URL.revokeObjectURL(v.src);
            };
          }}
        />
      </label>
    </form>
  );
}

const labels: any = {
  cost: "Стоимость, баллы",
  cooldown: "Задержка награды, с",
  streamMax: "Лимит заказов за стрим",
  viewerMax: "Лимит на зрителя за стрим",
  reward: "Название награды",
  views: "Минимум просмотров",
  minimum: "Минимум секунд",
  maximum: "Максимум секунд",
  size: "Размер очереди",
  minutes: "Очередь, мин",
  active: "Активных на зрителя",
  repeat: "Повтор через, мин",
  delay: "Задержка зрителя, с",
  search: "Поиск по названию",
  shorts: "Разрешить Shorts",
  live: "Прямые эфиры",
  premiere: "Премьеры",
  adult: "18+",
  embed: "Разрешить запрет встраивания",
  alternativeQueries: "Запросов на замену (1–5)",
  alternatives: "Автоматически искать другие версии при ошибках 101 и 150",
  review: "Проверять",
  refund: "Автовозврат",
  skip: "При пропуске",
  chat: "Включить чат",
  region: "Код страны",
  background: "Фоновый плейлист",
  interrupt: "Переключение, с (−1 до конца)",
  accent: "Акцент",
  startup: "Запускать вместе с Windows",
  closeTab: "Закрывать приложение при закрытии вкладки",
  exitDelay: "Задержка перед завершением, с",
  stayBackground: "Продолжать работу в фоновом режиме",
  openBrowser: "Открывать браузер при запуске",
  restoreQueue: "Восстанавливать очередь при запуске",
  autoResume: "Автоматически продолжать воспроизведение",
  greeting: "Добавление",
  rejection: "Возврат",
  mode: "Режим",
  width: "Ширина",
  height: "Высота (0 авто)",
  scale: "Масштаб %",
  opacity: "Непрозрачность %",
  bg: "Фон",
  alpha: "Плотность фона %",
  radius: "Скругление",
  pad: "Отступ",
  shadow: "Тень",
  border: "Рамка",
  blur: "Размытие",
  vertical: "Вертикально",
  font: "Шрифт",
  weight: "Толщина",
  color: "Заголовок",
  userColor: "Зритель",
  timeColor: "Время",
  scroll: "Бегущая строка",
  speed: "Период, с",
  cover: "Обложка",
  title: "Название",
  artist: "Канал",
  user: "Ник",
  avatar: "Аватар",
  progress: "Прогресс",
  clock: "Время",
  left: "Осталось",
  next: "Далее",
  count: "Длина очереди",
  animation: "Появление",
  duration: "Анимация, мс",
  toggle: "Пауза",
  prev: "Назад",
  up: "Громче",
  down: "Тише",
  mute: "Звук",
  widget: "Виджет",
  panic: "Экстренный стоп",
};
function fields(
  obj: any,
  keys: string[],
  action: keyof typeof settingHelp = "cfg",
) {
  const options: any = {
    review: ["Нет", "Поиск", "Все"],
    skip: ["Спросить", "Вернуть", "Подтвердить"],
    background: ["", ...Object.keys(s.lists)],
    mode: [
      "Выключен",
      "Минимальный",
      "Стандартный",
      "Расширенный",
      "С клипом",
      "Уведомление",
    ],
    animation: ["Плавно", "Слева", "Справа", "Сверху", "Снизу"],
  };
  return (
    <div className="fields">
      {keys.map((k) => {
        const val = obj[k],
          help =
            cloud && action === "widgetStyle" && k === "mode"
              ? settingHelp.widgetStyle.mode.replace(
                  "«С клипом» показывает видео без звука.",
                  "В режиме OBS видео YouTube всегда видно.",
                )
              : settingHelp[action][k],
          helpId = help ? `help-${action}-${k}` : undefined,
          change = (v: any) => {
            if (
              k === "restoreQueue" &&
              !v &&
              !confirm(
                "При следующем запуске очередь и заявки на проверке будут отменены с возвратом баллов. Продолжить?",
              )
            )
              return;
            return api(action, { data: { [k]: v } });
          };
        return (
          <label key={k} title={help}>
            {action == "widgetStyle" && k == "size"
              ? "Кегль"
              : action == "widgetStyle" && k == "cost"
                ? "Стоимость заказа"
                : action == "keys" && k == "refund"
                  ? "Возврат"
                  : labels[k]}
            {help && (
              <span id={helpId} hidden>
                {help}
              </span>
            )}
            {options[k] ? (
              <select
                aria-describedby={helpId}
                value={val}
                onChange={(e) => change(e.target.value)}
              >
                {options[k].map((o: string) => (
                  <option key={o} value={o}>
                    {o || "Нет"}
                  </option>
                ))}
              </select>
            ) : typeof val == "boolean" ? (
              <input
                type="checkbox"
                aria-describedby={helpId}
                checked={val}
                onChange={() => change(!val)}
              />
            ) : (
              <input
                key={String(val)}
                aria-describedby={helpId}
                type={
                  typeof val == "number"
                    ? "number"
                    : /^#[0-9a-f]{6}$/i.test(val)
                      ? "color"
                      : "text"
                }
                defaultValue={val}
                onBlur={(e) => {
                  let v =
                    typeof val == "number" ? +e.target.value : e.target.value;
                  if (v !== val) change(v);
                }}
              />
            )}
          </label>
        );
      })}
    </div>
  );
}
function SettingsPage() {
  return (
    <>
      <section>
        <h2>Подключения</h2>
        {cloud ? (
          <>
            <p>
              Канал · {s.account.name} · {s.owner ? "Владелец" : "Модератор"}
            </p>
            {s.owner && (
              <>
                <p>Награда Twitch · {s.rewardId}</p>
                <button
                  className="primary"
                  title="Переключает существующую награду Twitch на облачную панель или приостанавливает облачный приём."
                  onClick={() => {
                    if (
                      confirm(
                        s.active
                          ? "Остановить облачный приём и приостановить награду?"
                          : "Закройте локальный EXE через трей. Подключить существующую награду к облаку?",
                      )
                    )
                      api(s.active ? "deactivate" : "activate");
                  }}
                >
                  {s.active
                    ? "Отключить облачный приём"
                    : "Подключить облачную награду"}
                </button>
                <p>Модераторы · {s.moderators.join(", ") || "нет"}</p>
                <button
                  title="Указывает, какие аккаунты Twitch могут войти в панель как модераторы. Укажите числовые ID аккаунтов."
                  onClick={() => {
                    const ids = prompt(
                      "Числовые Twitch ID доверенных модераторов через запятую",
                      s.moderators.join(", "),
                    );
                    if (ids !== null)
                      api("moderators", {
                        ids: ids.split(/[,\s]+/).filter(Boolean),
                      });
                  }}
                >
                  Изменить доступ
                </button>
              </>
            )}
            <p>
              Файлы хранятся в этом браузере. Горячие клавиши работают при
              фокусе панели.
            </p>
          </>
        ) : (
          <>
            <p>Адрес перенаправления Twitch · http://localhost:8765/callback</p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const f = e.currentTarget;
                if (
                  await api("credentials", Object.fromEntries(new FormData(f)))
                ) {
                  notify("Ключи сохранены");
                  f.reset();
                }
              }}
            >
              <div className="fields">
                <label title="Идентификатор приложения из Twitch Developer Console. Для сохранения существующей награды используйте прежний Client ID.">
                  Client ID
                  <input
                    name="client"
                    readOnly={!!s.account.id}
                    defaultValue={s.client}
                  />
                </label>
                <label title="Секрет приложения Twitch из Developer Console. Он нужен для входа и работы с наградой.">
                  Client Secret
                  <input
                    type="password"
                    name="secret"
                    placeholder={s.configured ? "Сохранён" : ""}
                  />
                </label>
                <label title="Ключ YouTube Data API для поиска видео и проверки их данных.">
                  YouTube API Key
                  <input
                    name="youtube"
                    type="password"
                    placeholder={s.status.youtube != "off" ? "Сохранён" : ""}
                  />
                </label>
              </div>
              <button
                className="primary"
                title="Сохраняет введённые данные подключения в локальном приложении."
              >
                Сохранить ключи
              </button>
            </form>
            {s.account.id ? (
              <button
                title="Отключает текущий канал Twitch от приложения."
                onClick={() => api("disconnect")}
              >
                Отключить Twitch
              </button>
            ) : (
              <button
                title="Открывает страницу Twitch, где можно разрешить приложению управлять наградой."
                disabled={!s.client || !s.configured}
                onClick={async () => {
                  let r = await api("auth");
                  if (r) location.href = r.url;
                }}
              >
                Войти через Twitch
              </button>
            )}
          </>
        )}
        <small>
          {cloud
            ? "Осталось поисков в облаке"
            : "Осталось поисков по локальному счётчику"}{" "}
          · {s.quota.left}
        </small>
        {cloud && (
          <small>
            Запросы метаданных YouTube за день · {s.quota.videoCalls || 0} /
            9500
          </small>
        )}
      </section>
      {[
        [
          "Награда и лимиты · 0 отключает лимит",
          "reward cost cooldown streamMax viewerMax views minimum maximum size minutes active repeat delay",
        ],
        [
          "Правила заказов",
          "search shorts live premiere adult embed alternatives alternativeQueries review refund skip region",
        ],
        ["Приложение", "accent background interrupt"],
        [
          "Система",
          "closeTab exitDelay stayBackground startup openBrowser restoreQueue autoResume",
        ],
        ["Чат Twitch", "chat greeting rejection"],
      ]
        .filter(([title]) => !cloud || title !== "Система")
        .map(([title, keys]) => (
          <section key={title}>
            <h2>{title}</h2>
            {fields(c, keys.split(" "))}
          </section>
        ))}
      <section>
        <details>
          <summary>Права команд и задержки в секундах</summary>
          {"song queue next mysong volume skip pause play setvolume refund sr"
            .split(" ")
            .map((k) => {
              const [level, delay] = s.commands[k] || [
                k == "sr"
                  ? 2
                  : +["skip", "pause", "play", "setvolume", "refund"].includes(
                      k,
                    ),
                5,
              ];
              const change = (l: number, d: number) =>
                api("commands", { data: { ...s.commands, [k]: [l, d] } });
              const command = `!${k === "setvolume" ? "volume N" : k}`;
              return (
                <div key={k} className="row">
                  <b className="grow" title={commandHelp[k]}>
                    {command}
                  </b>
                  <select
                    aria-label={`Доступ к команде ${command}`}
                    title="Минимальная роль для выполнения команды. «Модераторы» разрешает её модераторам и владельцу канала."
                    value={level}
                    onChange={(e) => change(+e.target.value, delay)}
                  >
                    {["Все", "Модераторы", "Стример"].map((n, i) => (
                      <option key={n} value={i}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    aria-label={`Задержка команды ${command}, секунды`}
                    title="Сколько секунд после выполнения нужно ждать до следующего вызова этой команды. 0 отключает задержку."
                    defaultValue={delay}
                    onBlur={(e) => change(level, +e.target.value)}
                  />
                </div>
              );
            })}
        </details>
      </section>
      <section>
        <h2>Глобальные клавиши</h2>
        <p>
          Одна клавиша означает Ctrl + Alt + клавиша. Можно указать сочетание
          целиком, например ctrl+shift+m.
        </p>
        {fields(s.keys, Object.keys(s.keys), "keys")}
      </section>
      <button
        title="Начинает новый период статистики CAMCA Music и снимает блокировки, установленные до конца эфира."
        onClick={() => api("session")}
      >
        Начать новую трансляцию
      </button>
    </>
  );
}
function Card({ data, preview = false }: any) {
  let w = data.widget,
    x = data.track,
    mini = w.mode == "Минимальный",
    ext = w.mode == "Расширенный";
  const [visible, set] = useState(true);
  useEffect(() => {
    set(true);
    let id = setTimeout(() => set(false), 9000);
    return () => clearTimeout(id);
  }, [x?.id, w.mode]);
  if (
    !x?.id ||
    data.hidden ||
    w.mode == "Выключен" ||
    (w.mode == "Уведомление" && !visible)
  )
    return null;
  return (
    <div
      key={x.id}
      className="card"
      style={{
        width: w.width,
        height: w.height || "auto",
        transform: "scale(" + w.scale / 100 + ")",
        opacity: w.opacity / 100,
        background:
          w.bg +
          Math.min(255, Math.max(0, Math.round(w.alpha * 2.55)))
            .toString(16)
            .padStart(2, "0"),
        borderRadius: w.radius,
        padding: w.pad,
        boxShadow: w.shadow ? "0 8px 26px #0005" : "none",
        border: w.border ? "1px solid #fff6" : "none",
        backdropFilter: "blur(" + w.blur + "px)",
        fontFamily: w.font == "Inter" ? "Inter Variable" : w.font,
        fontSize: w.size,
        fontWeight: w.weight,
        color: w.color,
        animationName:
          (
            {
              Слева: "west",
              Справа: "east",
              Сверху: "north",
              Снизу: "south",
            } as any
          )[w.animation] || "fade",
        animationDuration: w.duration + "ms",
      }}
    >
      {!cloud && w.mode == "С клипом" && x.video && <Player clip x={x} />}
      <div
        className="row"
        style={{ flexDirection: w.vertical ? "column" : "row" }}
      >
        {!mini && w.cover && cover(x)}
        <div className="grow">
          {w.title && (
            <b
              style={{
                fontWeight: w.weight,
                animation: w.scroll
                  ? "scroll " + w.speed + "s linear infinite"
                  : "",
              }}
            >
              {x.title}
            </b>
          )}
          {w.artist && <div>{x.channel}</div>}
          <div style={{ color: w.userColor, fontSize: ".8em" }}>
            {w.avatar && x.avatar && <img src={x.avatar} />} {w.user && x.user}{" "}
            {w.cost && x.cost + " б."}
          </div>
          {!mini && w.progress && (
            <progress value={data.pos} max={x.seconds || 1} />
          )}
          {ext && (
            <div style={{ color: w.timeColor, fontSize: ".75em" }}>
              {w.clock && time(data.pos)}{" "}
              {w.left && "−" + time(x.seconds - data.pos)} {w.next && data.next}{" "}
              {w.count && " · " + data.count}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
function Editor() {
  let [bg, set] = useState("#24242d"),
    [test, run] = useState(0);
  return (
    <>
      <section>
        {cloud && (
          <>
            <label>
              Источник воспроизведения{" "}
              <select
                disabled={!s.owner}
                value={s.output || "browser"}
                onChange={(e) =>
                  api("output", {
                    value: e.target.value,
                    id: t?.id,
                    pos: s.pos,
                    seek: s.seek,
                  })
                }
              >
                <option value="browser">Браузер</option>
                <option value="obs">OBS</option>
              </select>
            </label>
            <p>
              OBS · {s.obs ? "подключён" : "отключён"} ·{" "}
              {s.status.offline
                ? "Нет плеера"
                : playbackLabels[s.playback?.state] || "Ожидание трека"}{" "}
              · YouTube {s.playback?.yt ?? "—"}
            </p>
            <p>
              Скопируйте ссылку в один источник «Браузер» OBS (640 × 600).
              Отключите выгрузку невидимого источника и обновление при смене
              сцены. Включите управление звуком через OBS. В расширенных
              свойствах аудио выберите «Мониторинг и вывод». Исключите
              устройство мониторинга из захвата рабочего стола.
            </p>
            <p>
              YouTube требует видимого видео даже при выключенной карточке. Не
              обрезайте и не закрывайте плеер. Если автозапуск заблокирован,
              откройте «Взаимодействовать» в OBS и нажмите «Воспроизвести».
              Файлы из браузера сайта недоступны в OBS. Без подключения приём
              заказов остановится через 30 секунд.
            </p>
          </>
        )}
        <div className="row wrap">
          <button
            className="primary"
            title="Копирует адрес виджета. В OBS вставьте его в поле URL источника «Браузер»."
            disabled={cloud && !s.widgetKey}
            onClick={() =>
              copy(
                location.origin + "/widget" + (cloud ? "#" + s.widgetKey : ""),
              )
            }
          >
            <Copy />
            Ссылка OBS
          </button>
          {cloud && s.owner && (
            <button
              title="Отзывает старую ссылку. После замены скопируйте новый адрес в OBS."
              onClick={() => {
                if (
                  confirm(
                    "Заменить ссылку OBS? Старый адрес перестанет работать.",
                  )
                )
                  api("rotate");
              }}
            >
              Заменить ссылку OBS
            </button>
          )}
          <button
            title="Показывает виджет на светлом фоне в предпросмотре."
            onClick={() => set("#eee")}
          >
            Светлый
          </button>
          <button
            title="Показывает виджет на тёмном фоне в предпросмотре."
            onClick={() => set("#24242d")}
          >
            Тёмный
          </button>
          <input
            type="file"
            accept="image/*"
            aria-label="Изображение для фона предпросмотра OBS"
            title="Подставляет изображение в фон предпросмотра, чтобы проверить, как виджет выглядит на сцене."
            onChange={(e) =>
              e.target.files?.[0] &&
              set(
                "url(" +
                  URL.createObjectURL(e.target.files[0]) +
                  ") center/cover",
              )
            }
          />
          <button
            title="Заново показывает карточку и проигрывает анимацию её появления в предпросмотре."
            onClick={() => run(test + 1)}
          >
            Тест
          </button>
        </div>
        <div className="preview" style={{ background: bg }}>
          <Card
            key={test}
            preview
            data={{
              widget: s.widget,
              track: t || {
                id: "sample",
                title: "Тестовая композиция",
                channel: "CAMCA Music",
                user: "Зритель",
                seconds: 240,
                cost: 500,
              },
              pos: t ? s.pos : 72,
              next: q[1]?.title,
              count: q.length,
            }}
          />
        </div>
        <div className="row wrap">
          <button
            title="Сохраняет текущий вид карточки как именованный пресет."
            onClick={() => {
              let name = prompt("Имя пресета");
              if (name) api("preset", { name });
            }}
          >
            Сохранить пресет
          </button>
          {Object.keys(s.presets).map((name) => (
            <button
              key={name}
              title={`Применяет настройки виджета из пресета «${name}».`}
              onClick={() => api("widgetStyle", { data: s.presets[name] })}
            >
              {name}
            </button>
          ))}
          <button
            title="Возвращает стандартные настройки оформления и содержимого виджета."
            onClick={() => api("reset")}
          >
            Сброс
          </button>
          <button
            title="Скачивает текущие настройки виджета в файл widget.json."
            onClick={() => download("widget.json", JSON.stringify(s.widget))}
          >
            Экспорт JSON
          </button>
          <input
            type="file"
            accept=".json"
            aria-label="Импорт настроек виджета OBS из JSON"
            title="Загружает настройки виджета из ранее сохранённого файла JSON."
            onChange={async (e) => {
              try {
                api("widgetStyle", {
                  data: JSON.parse(await e.target.files![0].text()),
                });
              } catch {
                notify("Ошибка JSON");
              }
            }}
          />
        </div>
      </section>
      <section>
        {fields(s.widget, Object.keys(s.widget), "widgetStyle")}
      </section>
    </>
  );
}
function Library({ page }: any) {
  let [filter, set] = useState(""),
    [status, choose] = useState(""),
    [sort, order] = useState("Дата"),
    [period, range] = useState("Все"),
    [from, start] = useState(""),
    [to, end] = useState("");
  let fav = page == "favorites",
    stats = page == "statistics",
    all = fav ? s.favorites : s.history;
  let items = all.filter((x: any) => {
    let date = new Date(x.at * 1000).toLocaleDateString("sv-SE");
    return (
      (!stats || x.rid) &&
      (!status || x.status == status) &&
      [x.user, x.title, x.query]
        .join(" ")
        .toLowerCase()
        .includes(filter.toLowerCase()) &&
      (!from || date >= from) &&
      (!to || date <= to) &&
      (period == "Все" ||
        (period == "Эфир" && x.session == s.session) ||
        (period == "Сегодня" &&
          date == new Date().toLocaleDateString("sv-SE")) ||
        x.at > Date.now() / 1000 - Number(period) * 86400)
    );
  });
  items.sort((a: any, b: any) =>
    sort == "Дата"
      ? b.at - a.at
      : sort == "Название"
        ? String(a.title).localeCompare(b.title)
        : b.seconds - a.seconds,
  );
  function csv() {
    download(
      "history.csv",
      "\ufeffТрек;Зритель;Время;Баллы;Статус;Расчёт\r\n" +
        items
          .map((x: any) =>
            [
              x.title || x.query,
              x.user,
              stamp(x.at),
              x.cost,
              x.status,
              s.billing[x.rid]?.state || "",
            ]
              .map(
                (v) =>
                  '"' +
                  String(v)
                    .replace(/^[=+\-@]/, "'$&")
                    .replaceAll('"', '""') +
                  '"',
              )
              .join(";"),
          )
          .join("\r\n"),
    );
  }
  const sum = (k: string, arr = items) =>
    arr.reduce((a: number, b: any) => a + (b[k] || 0), 0);
  const played = items.filter((x: any) => x.status == "Воспроизведён"),
    started = items.filter((x: any) => x.started);
  return (
    <section>
      <div className="row wrap">
        <input
          placeholder="Трек или зритель"
          onChange={(e) => set(e.target.value)}
        />
        <select onChange={(e) => order(e.target.value)}>
          <option>Дата</option>
          <option>Название</option>
          <option>Длительность</option>
        </select>
        {!fav && (
          <>
            <select onChange={(e) => choose(e.target.value)}>
              <option value="">Все статусы</option>
              {Array.from(new Set<string>(all.map((x: any) => x.status))).map(
                (v) => (
                  <option key={v}>{v}</option>
                ),
              )}
            </select>
            <select onChange={(e) => range(e.target.value)}>
              <option>Все</option>
              <option>Эфир</option>
              <option>Сегодня</option>
              <option value="7">7 дней</option>
              <option value="30">30 дней</option>
            </select>
            <input type="date" onChange={(e) => start(e.target.value)} />
            <input type="date" onChange={(e) => end(e.target.value)} />
            <button onClick={csv}>CSV</button>
          </>
        )}
        {fav && (
          <>
            <button onClick={() => api("batch")}>Добавить все</button>
            <button onClick={() => api("batch", { random: true })}>
              Перемешать и добавить
            </button>
          </>
        )}
      </div>
      {stats ? (
        <>
          <div className="metrics">
            {Object.entries({
              Заказы: items.length,
              Зрители: new Set(items.map((x: any) => x.userId)).size,
              Проиграно: played.length,
              Прослушано: time(sum("seconds", played)),
              Потрачено: sum(
                "cost",
                items.filter(
                  (x: any) => s.billing[x.rid]?.state == "FULFILLED",
                ),
              ),
              Возвращено: sum(
                "cost",
                items.filter((x: any) => s.billing[x.rid]?.state == "CANCELED"),
              ),
              Отклонено: items.filter((x: any) => x.status == "Отклонён")
                .length,
              "Средний трек": time(sum("seconds") / (items.length || 1)),
              Ожидание: time(
                (sum("started", started) - sum("at", started)) /
                  (started.length || 1),
              ),
              "По ссылке": items.filter((x: any) => /youtu.*\//.test(x.query))
                .length,
              "По названию": items.filter(
                (x: any) => !/youtu.*\//.test(x.query),
              ).length,
            }).map(([k, v]) => (
              <article key={k}>
                <small>{k}</small>
                <h2>{v}</h2>
              </article>
            ))}
          </div>
          {["Зрители", "Треки", "Каналы", "Повторы", "Пропуски"].map(
            (title, i) => {
              let counts = new Map<string, number>();
              items.forEach((x: any) => {
                let v = x[["user", "title", "channel", "title", "title"][i]];
                if (v && (i != 4 || x.status == "Пропущен"))
                  counts.set(v, (counts.get(v) || 0) + 1);
              });
              return (
                <div key={title}>
                  <h2>{title}</h2>
                  {[...counts]
                    .sort((a, b) => b[1] - a[1])
                    .filter((x) => i != 3 || x[1] > 1)
                    .slice(0, 8)
                    .map(([v, n]) => (
                      <div className="row" key={v}>
                        <span className="grow">{v}</span>
                        <progress
                          max={Math.max(...counts.values())}
                          value={n}
                        />
                        {n}
                      </div>
                    ))}
                </div>
              );
            },
          )}
        </>
      ) : (
        items.map((x: any, i: number) => row(x, i, page))
      )}
      {!items.length && <div className="empty">Пока нет записей</div>}
    </section>
  );
}
function Lists() {
  return (
    <>
      <button
        className="primary"
        onClick={() => {
          let name = prompt("Название");
          if (name) api("list", { name });
        }}
      >
        Создать плейлист
      </button>
      {Object.entries(s.lists).map(([name, arr]: any) => (
        <section key={name}>
          <div className="row wrap">
            <h2 className="grow">{name}</h2>
            <button onClick={() => api("batch", { name })}>В очередь</button>
            <button onClick={() => cfg({ background: name })}>Для фона</button>
            {button(
              "Удалить",
              Trash2,
              () =>
                confirm("Удалить подборку?") &&
                api("list", { name, delete: true }),
            )}
          </div>
          {arr.map((x: any, i: number) => row(x, i, "list", name))}
        </section>
      ))}
    </>
  );
}
function Moderation() {
  return (
    <section>
      <form
        className="row wrap"
        onSubmit={(e) => {
          e.preventDefault();
          const data = Object.fromEntries(new FormData(e.currentTarget));
          api("block", { ...data, minutes: Number(data.minutes) });
        }}
      >
        <select name="kind">
          {["Зритель", "Видео", "Канал", "Слово", "Фраза", "Исполнитель"].map(
            (v) => (
              <option key={v}>{v}</option>
            ),
          )}
        </select>
        <input required name="value" placeholder="Ник, ID или текст" />
        <input name="reason" placeholder="Причина" />
        <select name="minutes">
          {[0, 10, 30, 60, 1440, -1].map((n, i) => (
            <option key={n} value={n}>
              {
                [
                  "Навсегда",
                  "10 мин",
                  "30 мин",
                  "Час",
                  "Сутки",
                  "До конца эфира",
                ][i]
              }
            </option>
          ))}
        </select>
        <button className="primary">Заблокировать</button>
      </form>
      {s.blocks.map((b: any) => (
        <article className="row" key={b.id}>
          <div className="grow">
            {b.kind} · {b.value}
            <small>
              {b.reason} · {stamp(b.at)} —{" "}
              {b.session
                ? "До конца эфира"
                : b.until
                  ? stamp(b.until)
                  : "Навсегда"}
            </small>
          </div>
          <button onClick={() => api("unblock", { id: b.id })}>Снять</button>
        </article>
      ))}
    </section>
  );
}

const nav: any[] = [
  ["", "Главная", House],
  ["history", "История", History],
  ["favorites", "Избранное", Heart],
  ["playlists", "Плейлисты", ListMusic],
  ["moderation", "Модерация", Shield],
  ["obs", "Виджет OBS", Monitor],
  ["statistics", "Статистика", ChartColumn],
  ["settings", "Настройки", Settings],
];
function SkipDialog() {
  if (!s.prompt || s.prompt !== t?.id) return null;
  return (
    <div className="modal">
      <section>
        <h2>Пропустить трек?</h2>
        {[
          ["refund", "Вернуть баллы"],
          ["skip", "Без возврата"],
          ["cancel", "Отмена"],
        ].map(([a, label]) => (
          <button key={a} onClick={() => api(a, { id: t.id })}>
            {label}
          </button>
        ))}
      </section>
    </div>
  );
}
function App() {
  const [login, setLogin] = useState(false);
  const [page, set] = useState(location.pathname.slice(1)),
    [collapsed, fold] = useState(false),
    [toast, msg] = useState(""),
    [exitDialog, askExit] = useState(false),
    [exited, setExited] = useState(false),
    [offline, off] = useState(true);
  const quitting = useRef(false);
  const [, render] = useState({});
  send = render;
  const timer = useRef<any>(null);
  notify = (v: string) => {
    msg(v);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => msg(""), 5000);
  };
  useEffect(() => {
    if (!cloud && !publicView && !sessionStorage.keyToken) return;
    if (cloud && publicView && !sessionStorage.keyToken) return;
    let retry = 1200;
    async function connect() {
      if (cloud && !publicView) {
        try {
          const r = await fetch("/session", { cache: "no-store" });
          if (r.status === 401 || r.status === 403) {
            setLogin(true);
            return;
          }
          if (!r.ok) throw Error();
        } catch {
          setTimeout(connect, 5000);
          return;
        }
      }
      const ws = new WebSocket(
        (cloud ? "wss://" : "ws://") +
          location.host +
          "/ws" +
          (publicView
            ? "?widget=1"
            : playerView
              ? "?player=1"
              : compact
                ? "?compact=1"
                : ""),
        cloud && publicView ? [sessionStorage.keyToken] : [],
      );
      connection = ws;
      ws.onopen = () => {
        if (!cloud && !publicView) ws.send(sessionStorage.keyToken);
        if (playerView) playback?.note("WebSocket подключён");
      };
      ws.onmessage = (e) => {
        const data = JSON.parse(e.data);
        if (cloud) {
          retry = 1200;
          if (
            s.master &&
            data.master &&
            s.queue?.[0]?.id === data.queue?.[0]?.id &&
            s.queue?.[0]?.video === data.queue?.[0]?.video &&
            s.seek === data.seek &&
            data.pos !== 0
          )
            data.pos = s.pos;
          if (
            data.queue &&
            (s.queue?.[0]?.id !== data.queue[0]?.id ||
              s.queue?.[0]?.video !== data.queue[0]?.video ||
              s.seek !== data.seek)
          )
            lastTick = 0;
          lastPosition = data.pos;
          runningSince = performance.now();
        }
        s = { ...s, ...data };
        c = s.cfg || s.sound || {};
        q = s.queue || [];
        t = q[0];
        if (data.queue) updatePlayback();
        off(false);
        render({});
      };
      ws.onerror = () => playback?.note("Ошибка WebSocket");
      ws.onclose = (event) => {
        if (playerView) {
          s.master = false;
          s.playerKey = null;
          lastTick = 0;
          playback?.note("WebSocket закрыт · " + event.code);
          playback?.disconnected();
        }
        off(true);
        if (!quitting.current)
          setTimeout(
            connect,
            cloud ? (retry = Math.min(30000, retry * 2)) : 1600,
          );
      };
    }
    connect();
    if (cloud) {
      if (playerView) {
        window.addEventListener("offline", () => {
          playback?.note("Сеть отключена");
          playback?.disconnected();
          connection?.close();
        });
        window.addEventListener("pagehide", () => {
          quitting.current = true;
          playback?.disconnected();
          connection?.close();
        });
        window.addEventListener("pageshow", (event) => {
          if (!event.persisted) return;
          quitting.current = false;
          if (connection?.readyState !== WebSocket.OPEN) void connect();
        });
      }
      window.setInterval(() => {
        if (
          !s.master &&
          s.playing &&
          runningSince &&
          connection?.readyState === 1
        ) {
          const x = publicView ? s.track : t;
          if (x?.seconds) {
            s.pos = Math.min(
              x.seconds,
              lastPosition +
                Math.floor((performance.now() - runningSince) / 1000),
            );
            render({});
          }
        }
      }, 1000);
      if (!publicView)
        window.addEventListener("keydown", (event) => {
          if (
            !s.keys ||
            event.repeat ||
            /INPUT|TEXTAREA|SELECT/.test((event.target as HTMLElement).tagName)
          )
            return;
          const code =
            event.key === " "
              ? "space"
              : event.key.toLowerCase().replace(/^arrow/, "");
          const combo = [
            event.ctrlKey && "ctrl",
            event.altKey && "alt",
            event.shiftKey && "shift",
            code,
          ]
            .filter(Boolean)
            .join("+");
          for (const [a, v] of Object.entries(s.keys) as [string, string][]) {
            if (
              v &&
              combo === (v.includes("+") ? v : "ctrl+alt+" + v).toLowerCase()
            ) {
              event.preventDefault();
              api(a);
              break;
            }
          }
        });
    }
    window.onpopstate = () => set(location.pathname.slice(1));
  }, []);
  function go(v: string) {
    history.pushState(null, "", "/" + v);
    set(v);
    window.scrollTo(0, 0);
  }
  if (publicView)
    return (
      <>
        {cloud && <CloudPlayer />}
        {!offline && <Card data={s} />}
      </>
    );
  if (exited)
    return (
      <div className="empty">
        Работа CAMCA Music завершена. Вкладку можно закрыть.
      </div>
    );
  if (cloud && login) {
    const why = new URLSearchParams(location.search).get("login");
    return (
      <div className="empty">
        <AudioLines size={42} />
        <h2>CAMCA Music</h2>
        <p>
          {why === "denied"
            ? "Нет доступа к этому каналу"
            : why === "failed"
              ? "Проверьте доступ Twitch и существующую награду"
              : why === "cancelled"
                ? "Вход отменён"
                : "Управление музыкой канала"}
        </p>
        <a
          className="primary"
          style={{ padding: 14, borderRadius: 12 }}
          href="/login"
        >
          Войти через Twitch
        </a>
        <a style={{ marginTop: 18 }} href="/login?moderator=1">
          Войти как модератор
        </a>
      </div>
    );
  }

  if (offline && !(playerView && s.cfg))
    return (
      <div className="empty">
        <AudioLines />
        <h2>CAMCA Music</h2>
        {cloud || sessionStorage.keyToken
          ? "Подключение…"
          : "Откройте панель через значок CAMCA Music в трее"}
      </div>
    );
  let home = !page || compact;
  return (
    <div
      className={(collapsed ? "fold " : "") + (compact ? "compact" : "")}
      style={{ "--accent": c.accent } as any}
    >
      {!compact && (
        <aside>
          <div className="brand">
            <AudioLines size={32} />
            <span>
              CAMCA <strong>Music</strong>
            </span>
          </div>
          {nav.map(([key, title, I]) => (
            <button
              key={key}
              title={title}
              className={page == key ? "active" : ""}
              onClick={() => go(key)}
            >
              <I size={19} />
              <span>{title}</span>
            </button>
          ))}
          <div className="grow" />
          <button
            onClick={() =>
              window.open(
                cloud ? "/compact" : "/compact#" + sessionStorage.keyToken,
                "_blank",
                "width=480,height=820",
              )
            }
          >
            <Maximize2 size={18} />
            <span>Компактный режим</span>
          </button>
          <button
            title="Выйти из приложения"
            onClick={() =>
              cloud
                ? fetch("/logout", { method: "POST" }).then(() =>
                    location.replace("/"),
                  )
                : askExit(true)
            }
          >
            <Power size={18} />
            <span>Выйти из приложения</span>
          </button>
          <button onClick={() => fold(!collapsed)}>
            <PanelLeft size={18} />
            <span>Свернуть меню</span>
          </button>
        </aside>
      )}
      <main>
        <header className="row wrap">
          {!compact && (
            <>
              {[
                ["Twitch", s.status.twitch],
                ["YouTube", s.status.youtube],
                ["OBS", s.obs ? "on" : "off"],
              ].map(([name, state]) => (
                <small key={name}>
                  <i className={state} />
                  {name}
                </small>
              ))}
              <small>
                {q.slice(1).length} тр. ·{" "}
                {time(q.slice(1).reduce((a, b) => a + b.seconds, 0))}
              </small>
            </>
          )}
          <div className="grow" />
          <button
            className={c.accepting ? "active" : ""}
            onClick={() => cfg({ accepting: !c.accepting })}
          >
            <Radio size={16} />{" "}
            {s.full
              ? "Очередь заполнена"
              : c.accepting
                ? "Приём включён"
                : "Заказы выключены"}
          </button>
          {!compact && (
            <>
              {button("Настройки", Settings, () => go("settings"))}
              {s.account.id ? (
                <div className="row">
                  <img src={s.account.avatar} />
                  {s.account.name}
                </div>
              ) : (
                <button onClick={() => go("settings")}>
                  Подключить Twitch
                </button>
              )}
            </>
          )}
        </header>
        {s.status.offline && (
          <p role="alert">
            {cloud
              ? "Подключите выбранный источник воспроизведения."
              : "Основной плеер отключён"}
          </p>
        )}
        {cloud && s.playback && !s.playing && (
          <p role="status">{playbackLabels[s.playback.state]}</p>
        )}
        {s.status.outage && (
          <p role="alert">
            YouTube недоступен. Приём приостановлен.{" "}
            <button onClick={() => api("retryYoutube")}>
              Повторить подключение
            </button>
          </p>
        )}
        {s.status.oauthError && <p role="alert">{s.status.oauthError}</p>}
        {s.status.error && <p>{s.status.error}</p>}
        {s.panic && (
          <button className="danger" onClick={() => api("resume")}>
            Экстренная остановка · Возобновить
          </button>
        )}
        {!compact && <h1>{nav.find((v) => v[0] == page)?.[1]}</h1>}
        <div className={home ? "grid" : "secondary"}>
          <div className="mainplayer">
            <section className="playing">
              {playerView && <CloudPlayer />}
              {t && s.master && !cloud ? (
                s.status.outage && !t.local ? (
                  <p>Плеер приостановлен</p>
                ) : (
                  <Player x={t} />
                )
              ) : (
                home &&
                !(cloud && s.master && t) &&
                !compact && (
                  <div className="art">
                    <div className="disc">
                      <AudioLines size={46} />
                    </div>
                  </div>
                )
              )}
              {home && (
                <>
                  <div className="row">
                    <div className="grow">
                      <small className="eyebrow">
                        {t ? "СЕЙЧАС ИГРАЕТ" : "ПЛЕЕР"}
                      </small>
                      <h2>{t?.title || "Выберите первый трек"}</h2>
                      {t ? (
                        <>
                          <small>
                            {t.channel} · {t.views.toLocaleString("ru")}{" "}
                            просмотров
                          </small>
                          <p>
                            {t.avatar && <img src={t.avatar} />} {t.user} ·{" "}
                            {stamp(t.at)} · {t.cost} б.
                          </p>
                          <Replacement track={t} />
                          <small>
                            {t.reason && (
                              <span role="status">
                                {t.reason}
                                {s.finding && " · Ищем другую версию…"}
                                <br />
                              </span>
                            )}
                            {t.query} · {time(s.pos)} / {time(t.seconds)} ·
                            осталось {time(t.seconds - s.pos)}
                          </small>
                        </>
                      ) : (
                        <p>Вставьте ссылку, найдите трек или выберите файл</p>
                      )}
                    </div>
                    {t && toggleFav(t)}
                  </div>
                  {t && (
                    <div className="row wrap">
                      <a href={url(t)} target="_blank">
                        Оригинал ↗
                      </a>
                      <button onClick={() => api("refund", { id: t.id })}>
                        Пропустить с возвратом
                      </button>
                      {button("Блокировать", Ban, () => block(t, "Видео"))}
                    </div>
                  )}
                  {!compact && <Add />}
                </>
              )}
            </section>
          </div>
          {home ? (
            <Queue />
          ) : (
            <div key={page}>
              {page == "settings" ? (
                <SettingsPage />
              ) : page == "obs" ? (
                <Editor />
              ) : page == "moderation" ? (
                <Moderation />
              ) : page == "playlists" ? (
                <Lists />
              ) : (
                <Library page={page} />
              )}
            </div>
          )}
        </div>
      </main>
      <Controls />
      {exitDialog && (
        <div className="modal">
          <section role="dialog" aria-modal="true">
            <h2>Завершить работу CAMCA Music?</h2>
            <p>
              Воспроизведение будет остановлено, приём заказов приостановлен.
              Очередь и настройки сохранятся.
            </p>
            <button onClick={() => askExit(false)}>Отмена</button>
            <button
              className="danger"
              onClick={async () => {
                if (await api("shutdown")) {
                  quitting.current = true;
                  engine?.pause();
                  setExited(true);
                }
              }}
            >
              Завершить работу
            </button>
          </section>
        </div>
      )}
      {!exitDialog && <SkipDialog />}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
if (!publicView) document.body.className = "dashboard";
createRoot(document.getElementById("root")!).render(<App />);
