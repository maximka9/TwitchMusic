import { media } from "./browser";

type Track = { id: string; video: string; local?: boolean };
type Sound = { volume: number; mute: boolean };
type Snapshot = {
  track?: Track;
  playerKey?: string;
  paused: boolean;
  pos: number;
  seek?: string;
  seekSource?: string;
  sound: Sound;
};
type Terminal = { action: "ended" | "failed"; track: Track; code?: number };
type Callbacks = {
  loadApi: () => Promise<any>;
  state: (message: object) => void;
  tick: (track: Track, pos: number, seek?: string) => void;
  report: (
    action: string,
    track: Track,
    key: string,
    code?: number,
  ) => Promise<boolean>;
  changed: () => void;
  repeat: () => boolean;
  scrubbing: () => boolean;
};
const same = (a?: Track, b?: Track) => a?.id === b?.id && a?.video === b?.video;

export class Playback {
  private snapshot?: Snapshot;
  private loaded?: Track;
  private youtube: any;
  private youtubeReady = false;
  private youtubeLoading = false;
  private local: HTMLVideoElement;
  private fileUrl?: string;
  private observer: IntersectionObserver;
  private timer: number;
  private visible = false;
  private started = false;
  private blocked = false;
  private intended = false;
  private disposed = false;
  private pending?: Terminal;
  private reporting = false;
  private manualPending = false;
  private retry?: number;
  private sentState = "";
  state = "idle";
  ytState: number | null = null;
  log: string[] = [];

  constructor(
    private host: HTMLElement,
    private iframeHost: HTMLElement,
    private events: Callbacks,
  ) {
    this.local = document.createElement("video");
    this.local.controls = true;
    this.local.playsInline = true;
    this.local.hidden = true;
    this.host.append(this.local);
    this.local.onloadedmetadata = () => {
      if (!this.loaded?.local || !this.snapshot) return;
      this.seek(this.snapshot.pos);
      this.volume(this.snapshot.sound);
      this.sync();
    };
    this.local.onplay = () => {
      if (this.loaded?.local) this.onPlaying();
    };
    this.local.onpause = () => {
      if (this.loaded?.local && !this.local.ended) this.onPaused();
    };
    this.local.onwaiting = () => {
      if (this.loaded?.local && this.intended) this.emit("buffering");
    };
    this.local.onplaying = () => {
      if (this.loaded?.local) this.onPlaying();
    };
    this.local.onended = () => {
      if (this.loaded?.local) this.finish("ended");
    };
    this.local.onerror = () => {
      if (this.loaded?.local) this.error("Ошибка чтения аудиофайла");
    };
    this.observer = new IntersectionObserver(
      ([entry]) => {
        this.visible = entry.isIntersecting && entry.intersectionRatio > 0.5;
        this.sync();
      },
      { threshold: [0, 0.5, 0.51, 1] },
    );
    this.observer.observe(this.host);
    document.addEventListener("visibilitychange", this.visibilityChange);
    this.timer = window.setInterval(() => {
      const snap = this.snapshot;
      if (
        snap?.playerKey &&
        this.loaded &&
        this.state === "playing" &&
        !this.events.scrubbing()
      ) {
        const pos = this.loaded.local
          ? this.local.currentTime
          : this.youtube?.getCurrentTime();
        if (Number.isFinite(pos)) this.events.tick(this.loaded, pos, snap.seek);
      }
    }, 1000);
  }

  note(text: string) {
    this.log = [
      new Date().toLocaleTimeString() + " · " + text,
      ...this.log,
    ].slice(0, 16);
    this.events.changed();
  }

  private visibilityChange = () => {
    this.note("visibilityState: " + document.visibilityState);
    this.sync();
  };
  private canPlay() {
    return (
      (!!this.snapshot?.track?.local ||
        (this.visible && document.visibilityState === "visible")) &&
      !!this.snapshot?.playerKey
    );
  }
  private emit(state: string) {
    this.state = state;
    const track = this.snapshot?.track;
    const message = {
      type: "playback",
      state,
      yt: this.ytState,
      visibility: document.visibilityState,
      id: track?.id ?? null,
      video: track?.video ?? null,
    };
    const serialized = JSON.stringify(message);
    if (this.snapshot?.playerKey && serialized !== this.sentState) {
      this.sentState = serialized;
      this.events.state(message);
    }
    this.events.changed();
  }
  update(snapshot: Snapshot, source: string) {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    if (previous?.playerKey !== snapshot.playerKey) this.sentState = "";
    if (this.pending && !same(this.pending.track, snapshot.track))
      this.pending = undefined;
    if (!snapshot.playerKey) {
      if (previous?.playerKey) this.pause(true);
      if (this.youtubeReady) this.youtube.mute();
      this.emit("waiting");
      return;
    }
    if (!same(this.loaded, snapshot.track)) {
      this.pause();
      this.loaded = undefined;
      this.started = false;
      this.blocked = false;
      this.ytState = null;
      this.loadTrack();
    } else {
      if (
        previous &&
        (!previous.playerKey ||
          (snapshot.seek !== previous.seek && snapshot.seekSource !== source))
      )
        this.seek(snapshot.pos);
      this.volume(snapshot.sound);
      this.sync();
    }
    if (snapshot.playerKey !== previous?.playerKey) this.reportPending();
  }
  disconnected() {
    if (this.snapshot) this.snapshot.playerKey = undefined;
    this.sentState = "";
    this.pause();
    this.local.muted = true;
    if (this.youtubeReady) this.youtube.mute();
    this.emit("waiting");
  }

  private loadTrack() {
    const track = this.snapshot?.track;
    if (!track) {
      if (this.youtubeReady) this.youtube.stopVideo();
      this.releaseFile();
      this.emit("idle");
      return;
    }
    this.emit("loading");
    if (track.local) {
      if (this.youtubeReady) this.youtube.stopVideo();
      this.iframeHost.hidden = true;
      this.releaseFile();
      this.local.hidden = false;
      this.loaded = track;
      media(track.video)
        .then((blob) => {
          if (this.disposed || this.loaded !== track) return;
          this.fileUrl = URL.createObjectURL(blob);
          this.local.src = this.fileUrl;
        })
        .catch(() => {
          if (this.loaded === track)
            this.error("Файл отсутствует в браузере окна плеера");
        });
      return;
    }
    this.releaseFile();
    this.iframeHost.hidden = false;
    if (!this.youtubeReady) {
      if (!this.youtubeLoading) this.createYouTube();
      return;
    }
    this.loaded = track;
    this.volume(this.snapshot!.sound);
    this.intended = this.canPlay() && !this.snapshot!.paused;
    const video = {
      videoId: track.video,
      startSeconds: this.snapshot!.pos || 0,
    };
    if (this.intended) this.youtube.loadVideoById(video);
    else this.youtube.cueVideoById(video);
  }

  private createYouTube() {
    this.youtubeLoading = true;
    this.events
      .loadApi()
      .then((YT) => {
        if (this.disposed) return;
        const mount = document.createElement("div");
        this.iframeHost.append(mount);
        this.youtube = new YT.Player(mount, {
          width: "100%",
          height: "100%",
          playerVars: { autoplay: 0, playsinline: 1, origin: location.origin },
          events: {
            onReady: ({ target }: any) => {
              if (this.disposed) return;
              this.youtube = target;
              this.youtubeReady = true;
              this.note("YouTube onReady");
              if (this.snapshot?.playerKey && !this.snapshot.track?.local)
                this.loadTrack();
            },
            onStateChange: ({ data }: { data: number }) =>
              this.onYouTubeState(data),
            onAutoplayBlocked: () => {
              if (this.isYouTubeTrack() && this.intended)
                this.autoplayBlocked();
            },
            onError: ({ data }: { data: number }) => {
              if (
                !this.isYouTubeTrack() ||
                !this.matchesYouTubeVideo() ||
                this.pending
              )
                return;
              this.error("YouTube onError " + data);
              if ([2, 100, 101, 150].includes(data))
                this.finish("failed", data);
            },
          },
        });
      })
      .catch(() => {
        this.youtubeLoading = false;
        this.error("Не удалось загрузить YouTube IFrame API");
      });
  }
  private isYouTubeTrack() {
    return (
      !this.disposed &&
      !!this.snapshot?.playerKey &&
      !!this.loaded &&
      !this.loaded.local &&
      same(this.loaded, this.snapshot.track)
    );
  }
  private matchesYouTubeVideo() {
    const url = this.youtube.getVideoUrl?.();
    return (
      !url ||
      new URL(url, location.origin).searchParams.get("v") === this.loaded?.video
    );
  }
  private onYouTubeState(state: number) {
    if (!this.isYouTubeTrack()) return;
    if (!this.matchesYouTubeVideo()) return;
    if (this.youtube.getPlayerState?.() !== state) return;
    this.ytState = state;
    if (state === 1) this.onPlaying();
    else if (state === 0 && this.started) this.finish("ended");
    else if (state === 2) this.onPaused();
    else if (this.blocked) this.emit("blocked");
    else if (state === 3 && this.intended) this.emit("buffering");
    else if (state === 5 || state === -1)
      this.emit(this.canPlay() ? "ready" : "hidden");
  }
  private onPlaying() {
    if (!this.canPlay() || this.pending) {
      this.pause(true);
      return;
    }
    this.started = true;
    this.blocked = false;
    this.intended = true;
    if (this.snapshot?.paused) this.reportControl("play");
    this.emit("playing");
  }
  private onPaused() {
    const manual =
      this.intended && !this.blocked && this.started && this.canPlay();
    if (manual) {
      this.intended = false;
      this.reportControl("pause");
      this.emit("paused");
    }
  }
  private reportControl(action: string) {
    const key = this.snapshot?.playerKey;
    if (!key || !this.loaded || this.manualPending) return;
    this.manualPending = true;
    void this.events.report(action, this.loaded, key).finally(() => {
      this.manualPending = false;
      this.sync();
    });
  }
  private autoplayBlocked() {
    this.intended = false;
    this.blocked = true;
    this.note("Autoplay blocked · нажмите «Воспроизвести» в этом окне");
    this.emit("blocked");
  }
  private error(text: string) {
    this.pause(true);
    this.note(text);
    this.emit("error");
  }

  private finish(action: Terminal["action"], code?: number) {
    if (!this.loaded || this.pending) return;
    this.note(
      action === "ended"
        ? "Ended · " + this.loaded.id
        : "Ошибка трека · " + code,
    );
    if (action === "ended" && this.events.repeat()) {
      this.intended = false;
      this.seek(0);
      this.sync();
      return;
    }
    this.intended = false;
    this.pending = { action, track: this.loaded, code };
    this.emit(action === "ended" ? "ended" : "error");
    this.reportPending();
  }
  private reportPending() {
    const pending = this.pending;
    const key = this.snapshot?.playerKey;
    if (this.reporting || !pending || !key || this.disposed) return;
    this.reporting = true;
    this.events
      .report(pending.action, pending.track, key, pending.code)
      .then((ok) => {
        this.reporting = false;
        if (this.pending !== pending) {
          this.reportPending();
        } else if (!ok) {
          clearTimeout(this.retry);
          this.retry = window.setTimeout(() => this.reportPending(), 1800);
        }
      });
  }
  private sync() {
    if (!this.snapshot?.playerKey || this.pending || !this.loaded) return;
    if (!this.canPlay()) {
      this.pause(true);
      this.emit("hidden");
    } else if (this.manualPending) return;
    else if (this.snapshot.paused) {
      this.pause();
      this.emit("paused");
    } else if (this.blocked) {
      this.emit("blocked");
    } else if (!this.intended && this.state !== "error") this.play();
  }
  play(manual = false) {
    if (!this.canPlay() || this.pending) return;
    if (!this.loaded && manual && !this.youtubeLoading) {
      this.loadTrack();
      return;
    }
    if (
      !this.loaded ||
      (this.blocked && !manual) ||
      (this.loaded.local && !this.local.src)
    )
      return;
    this.blocked = false;
    this.intended = true;
    this.emit("loading");
    if (this.loaded.local) {
      this.local.play().catch((e) => {
        if (!this.intended) return;
        if (e.name === "NotAllowedError") this.autoplayBlocked();
        else if (e.name !== "AbortError")
          this.error("Ошибка воспроизведения файла");
      });
    } else this.youtube.playVideo();
  }
  pause(force = false) {
    if (!this.intended && !force) return;
    this.intended = false;
    if (this.loaded?.local) this.local.pause();
    else if (this.youtubeReady) this.youtube.pauseVideo();
  }
  seek(pos: number) {
    if (this.loaded?.local) this.local.currentTime = pos;
    else if (this.loaded && this.youtubeReady) this.youtube.seekTo(pos, true);
  }
  volume(sound: Sound) {
    if (this.loaded?.local) {
      this.local.volume = sound.volume / 100;
      this.local.muted = sound.mute || !sound.volume;
    } else if (this.youtubeReady && this.loaded) {
      if (sound.mute || !sound.volume) this.youtube.mute();
      this.youtube.setVolume(sound.volume);
      if (!sound.mute && sound.volume) this.youtube.unMute();
    }
  }
  private releaseFile() {
    this.local.pause();
    this.local.hidden = true;
    if (this.fileUrl) {
      URL.revokeObjectURL(this.fileUrl);
      this.fileUrl = undefined;
      this.local.removeAttribute("src");
      this.local.load();
    }
  }
  dispose() {
    this.disposed = true;
    this.disconnected();
    clearInterval(this.timer);
    clearTimeout(this.retry);
    this.observer.disconnect();
    document.removeEventListener("visibilitychange", this.visibilityChange);
    this.youtube?.destroy?.();
    this.releaseFile();
    this.local.remove();
  }
}
