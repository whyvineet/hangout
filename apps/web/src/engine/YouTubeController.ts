import type { YoutubeStateView } from "@hangout/protocol";

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          videoId?: string;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: () => void;
            onStateChange?: (e: { data: number }) => void;
            onError?: (e: { data: number }) => void;
            onApiChange?: () => void;
          };
        },
      ) => YTPlayer;
      PlayerState: {
        ENDED: number;
        PLAYING: number;
        PAUSED: number;
        BUFFERING: number;
      };
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

interface YTPlayer {
  loadVideoById(videoId: string, startSeconds?: number): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlaybackRate(): number;
  getAvailablePlaybackRates(): number[];
  setPlaybackRate(rate: number): void;
  mute(): void;
  unMute(): void;
  isMuted(): boolean;
  unloadModule?(moduleName: string): void;
  getOptions?(moduleName?: string): unknown;
  getOption?(moduleName: string, option: string): unknown;
  setOption?(moduleName: string, option: string, value: unknown): void;
  destroy(): void;
}

export interface YouTubeControllerCallbacks {
  sendPing(clientTimeMs: number): void;
  reportEvent(
    event: "ready" | "buffering" | "ended" | "error",
    videoId: string,
    errorCode?: number,
  ): void;
  onMutedFallbackChanged(muted: boolean): void;
  /** Local playback position and video length in seconds; duration is 0 until metadata loads. */
  onProgress(positionSec: number, durationSec: number): void;
}

interface RttSample {
  rttMs: number;
  offsetMs: number;
}

export class YouTubeController {
  private readonly hostEl: HTMLElement;
  private readonly callbacks: YouTubeControllerCallbacks;
  private player: YTPlayer | null = null;
  private playerReady = false;
  private audioUnlocked = false;
  private captionsCleared = false;

  private latestState: YoutubeStateView | null = null;
  private currentVideoId: string | null = null;

  // Clock offset: estimatedServerTimeMs = Date.now() + offsetMs (using performance.now() for RTT)
  private readonly samples: RttSample[] = [];
  private bestOffsetMs = 0;

  // Tiered drift correction state (CLAUDE.md 3D)
  private seekCooldownUntilPerfMs = 0;
  private ignoreStateEventsUntilPerfMs = 0;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  private readonly onVisibilityBound: () => void;

  constructor(hostEl: HTMLElement, callbacks: YouTubeControllerCallbacks) {
    this.hostEl = hostEl;
    this.callbacks = callbacks;
    this.onVisibilityBound = () => {
      if (document.visibilityState === "visible") {
        this.applySync(true);
      }
    };
    document.addEventListener("visibilitychange", this.onVisibilityBound);
    void this.initIframeApi();
  }

  unlockAudio(): void {
    this.audioUnlocked = true;
    if (this.player && this.playerReady) {
      this.player.unMute();
      this.callbacks.onMutedFallbackChanged(false);
    }
    this.applySync(true);
  }

  recordPong(clientTimeMs: number, serverTimeMs: number): void {
    const nowPerf = performance.now();
    const rttMs = Math.max(0, nowPerf - clientTimeMs);
    const midpointPerf = clientTimeMs + rttMs / 2;
    // Map serverTimeMs relative to current performance.now()
    const offsetAtPerf = serverTimeMs - midpointPerf;
    this.samples.push({ rttMs, offsetMs: offsetAtPerf });
    if (this.samples.length > 8) this.samples.shift();

    let best = this.samples[0]!;
    for (const s of this.samples) {
      if (s.rttMs < best.rttMs) best = s;
    }
    this.bestOffsetMs = best.offsetMs;
  }

  updateServerState(state: YoutubeStateView): void {
    const prev = this.latestState;
    this.latestState = state;
    if (!this.playerReady || !this.player) return;

    if (state.videoId !== this.currentVideoId) {
      this.currentVideoId = state.videoId;
      this.captionsCleared = false;
      if (state.videoId) {
        const targetPos = this.computeExpectedOffsetSec(state);
        this.ignoreStateEventsUntilPerfMs = performance.now() + 1200;
        this.player.loadVideoById(state.videoId, targetPos);
        if (!this.audioUnlocked) {
          this.player.mute();
          this.callbacks.onMutedFallbackChanged(true);
        }
        if (!state.isPlaying) {
          this.player.pauseVideo();
        }
      } else {
        this.ignoreStateEventsUntilPerfMs = performance.now() + 500;
        this.player.pauseVideo();
        this.callbacks.onProgress(0, 0);
      }
      return;
    }

    // A changed clock anchor on the same video means the host seeked (or resumed). Snap to it now
    // instead of waiting for the drift correction and its seek cooldown.
    const jumped =
      prev !== null &&
      prev.videoId === state.videoId &&
      (prev.startedAtServerMs !== state.startedAtServerMs ||
        prev.pausedOffset !== state.pausedOffset);
    this.applySync(jumped);
  }

  private estimatedServerNowMs(): number {
    if (this.samples.length === 0) return Date.now();
    return performance.now() + this.bestOffsetMs;
  }

  private computeExpectedOffsetSec(state: YoutubeStateView): number {
    if (!state.isPlaying) return Math.max(0, state.pausedOffset);
    return Math.max(0, (this.estimatedServerNowMs() - state.startedAtServerMs) / 1000);
  }

  private applySync(forceSeek: boolean): void {
    const state = this.latestState;
    if (!state || !state.videoId || !this.player || !this.playerReady) return;

    const target = this.computeExpectedOffsetSec(state);
    if (!state.isPlaying) {
      this.ignoreStateEventsUntilPerfMs = performance.now() + 400;
      this.player.pauseVideo();
      if (Math.abs(this.player.getCurrentTime() - target) > 0.5) {
        this.player.seekTo(target, true);
      }
      return;
    }

    this.player.playVideo();
    const actual = this.player.getCurrentTime();
    const driftSec = target - actual; // positive => behind server
    const absDriftMs = Math.abs(driftSec) * 1000;
    const nowPerf = performance.now();

    if (absDriftMs < 300) {
      if (this.player.getPlaybackRate() !== 1) {
        this.player.setPlaybackRate(1);
      }
      return;
    }

    if (absDriftMs <= 2000 && !forceSeek) {
      const available = this.player.getAvailablePlaybackRates();
      const desired = driftSec > 0 ? 1.05 : 0.95;
      if (available.includes(desired)) {
        this.player.setPlaybackRate(desired);
      } else {
        const fallback = driftSec > 0 ? 1.25 : 0.75;
        if (available.includes(fallback) && absDriftMs > 800) {
          this.player.setPlaybackRate(fallback);
        }
      }
      return;
    }

    if (forceSeek || nowPerf >= this.seekCooldownUntilPerfMs) {
      this.seekCooldownUntilPerfMs = nowPerf + 5000;
      this.ignoreStateEventsUntilPerfMs = nowPerf + 1200;
      if (this.player.getPlaybackRate() !== 1) {
        this.player.setPlaybackRate(1);
      }
      this.player.seekTo(target, true);
    }
  }

  private async initIframeApi(): Promise<void> {
    if (typeof window === "undefined") return;
    if (!window.YT?.Player) {
      await new Promise<void>((resolve) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => {
          prev?.();
          resolve();
        };
        if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
          const script = document.createElement("script");
          script.src = "https://www.youtube.com/iframe_api";
          script.async = true;
          document.head.appendChild(script);
        }
      });
    }
    if (this.destroyed || !window.YT?.Player) return;

    this.player = new window.YT.Player(this.hostEl, {
      // YouTube's own UI is off: the room's controller is the only way to drive playback.
      playerVars: {
        controls: 0,
        disablekb: 1,
        fs: 0,
        iv_load_policy: 3,
        cc_load_policy: 0,
        playsinline: 1,
        rel: 0,
        modestbranding: 1,
      },
      events: {
        onReady: () => {
          if (this.destroyed) return;
          this.playerReady = true;
          if (!this.audioUnlocked) {
            this.player?.mute();
            this.callbacks.onMutedFallbackChanged(true);
          }
          if (this.currentVideoId) {
            this.callbacks.reportEvent("ready", this.currentVideoId);
          }
          if (this.latestState) {
            this.updateServerState(this.latestState);
          }
          this.disableCaptions();
        },
        onStateChange: (ev) => {
          if (this.destroyed || !this.currentVideoId) return;
          const PS = window.YT?.PlayerState;
          if (!PS) return;
          if (ev.data === PS.ENDED) {
            this.callbacks.reportEvent("ended", this.currentVideoId);
            return;
          }
          if (ev.data === PS.PLAYING) {
            this.disableCaptions();
          }
          if (performance.now() < this.ignoreStateEventsUntilPerfMs) return;
          if (ev.data === PS.BUFFERING) {
            this.callbacks.reportEvent("buffering", this.currentVideoId);
          }
        },
        onApiChange: () => {
          if (!this.destroyed) this.disableCaptions();
        },
        onError: (ev) => {
          if (this.destroyed || !this.currentVideoId) return;
          this.callbacks.reportEvent("error", this.currentVideoId, ev.data);
        },
      },
    });

    this.syncTimer = setInterval(() => {
      if (!this.destroyed) this.applySync(false);
    }, 1000);

    this.progressTimer = setInterval(() => {
      if (this.destroyed || !this.player || !this.playerReady || !this.currentVideoId) return;
      const rawPos = this.player.getCurrentTime();
      const rawDur = this.player.getDuration();
      const pos = Number.isFinite(rawPos) && rawPos > 0 ? rawPos : 0;
      const dur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
      this.callbacks.onProgress(pos, dur);
    }, 250);

    // Send 5 initial clock-offset pings, then refresh periodically
    let burst = 0;
    const sendBurst = () => {
      if (this.destroyed) return;
      this.callbacks.sendPing(performance.now());
      burst++;
      if (burst < 5) {
        setTimeout(sendBurst, 200);
      }
    };
    sendBurst();
    this.pingTimer = setInterval(() => {
      if (!this.destroyed) this.callbacks.sendPing(performance.now());
    }, 15_000);
  }

  private disableCaptions(): void {
    if (!this.player || !this.playerReady || !this.currentVideoId || this.captionsCleared) return;
    try {
      const modules = this.player.getOptions?.();
      if (!Array.isArray(modules) || !modules.includes("captions")) return;
      this.captionsCleared = true;
      const current = this.player.getOption?.("captions", "track") as
        { languageCode?: string } | undefined;
      if (current?.languageCode) {
        this.player.setOption?.("captions", "track", {});
      }
      this.player.unloadModule?.("captions");
    } catch {
      /* YouTube module APIs can throw transiently before metadata or modules load. */
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    document.removeEventListener("visibilitychange", this.onVisibilityBound);
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
    this.player?.destroy();
    this.player = null;
  }
}
