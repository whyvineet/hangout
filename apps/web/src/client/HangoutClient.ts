import {
  PROTOCOL_VERSION,
  type ClientControlMessage,
  type RoomView,
  type ServerControlMessage,
} from "@hangout/protocol";
import type { CanvasEngine } from "../engine/CanvasEngine.js";
import type { YouTubeController } from "../engine/YouTubeController.js";

export type ConnectionPhase = "IDLE" | "CONNECTING" | "PENDING" | "ADMITTED" | "KICKED" | "ERROR";

export interface ChatEntry {
  readonly id: string;
  readonly channel: "public" | "guessed" | "system" | "whisper";
  readonly userId?: string | undefined;
  readonly nickname?: string | undefined;
  readonly text: string;
  readonly ts: number;
}

export interface ActiveSticker {
  readonly id: string;
  readonly userId: string;
  readonly nickname: string;
  readonly stickerId: string;
  readonly x: number;
  readonly y: number;
}

export interface SlowUiState {
  phase: ConnectionPhase;
  roomId: string;
  inviteCode: string;
  userId: string;
  statusMessage: string;
  notice: string;
  view: RoomView | null;
  publicChat: ChatEntry[];
  guessedChat: ChatEntry[];
  stickers: ActiveSticker[];
  mutedFallback: boolean;
  enteredRoom: boolean;
}

const MAX_CHAT_HISTORY = 150;
const MAX_ACTIVE_STICKERS = 12;
const NOTICE_TTL_MS = 5000;

export class HangoutClient {
  private ws: WebSocket | null = null;
  private canvasEngine: CanvasEngine | null = null;
  private ytController: YouTubeController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private nickname = "";
  private avatar = 0;
  private roomId = "";
  private inviteCode = "";
  private userId = "";
  private wasAdmitted = false;
  private manualClose = false;
  private readonly stickerTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly onStateChange: (state: SlowUiState) => void;
  private state: SlowUiState = {
    phase: "IDLE",
    roomId: "",
    inviteCode: "",
    userId: "",
    statusMessage: "",
    notice: "",
    view: null,
    publicChat: [],
    guessedChat: [],
    stickers: [],
    mutedFallback: false,
    enteredRoom: false,
  };

  constructor(onStateChange: (state: SlowUiState) => void) {
    this.onStateChange = onStateChange;
  }

  attachEngines(canvasEngine: CanvasEngine | null, ytController: YouTubeController | null): void {
    this.canvasEngine = canvasEngine;
    this.ytController = ytController;
  }

  setMutedFallback(muted: boolean): void {
    this.patch({ mutedFallback: muted });
  }

  enterRoomWithGesture(): void {
    this.patch({ enteredRoom: true });
    this.ytController?.unlockAudio();
  }

  private patch(partial: Partial<SlowUiState>): void {
    this.state = { ...this.state, ...partial };
    this.onStateChange(this.state);
  }

  /** Returns null if the server is unreachable or the user cancelled while waiting. */
  private async post(url: string, body: unknown): Promise<Response | null> {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return this.manualClose ? null : resp;
    } catch {
      if (!this.manualClose) {
        this.patch({
          phase: "ERROR",
          statusMessage: "Couldn't reach the server. Check your connection and try again.",
        });
      }
      return null;
    }
  }

  async createRoom(nickname: string, avatar: number): Promise<void> {
    this.manualClose = false;
    this.avatar = avatar;
    this.nickname = nickname.trim() || "Host";
    this.patch({ phase: "CONNECTING", statusMessage: "Creating room..." });

    const resp = await this.post("/api/rooms", { nickname: this.nickname, avatar });
    if (!resp) return;
    if (!resp.ok) {
      this.patch({ phase: "ERROR", statusMessage: "Failed to create room." });
      return;
    }
    const data = (await resp.json()) as {
      roomId: string;
      inviteCode: string;
      userId: string;
    };
    this.roomId = data.roomId;
    this.inviteCode = data.inviteCode;
    this.userId = data.userId;
    this.wasAdmitted = true;
    this.patch({
      roomId: data.roomId,
      inviteCode: data.inviteCode,
      userId: data.userId,
      enteredRoom: true,
    });
    this.openSocket(false);
  }

  async joinRoom(
    roomId: string,
    inviteCode: string,
    nickname: string,
    avatar: number,
  ): Promise<void> {
    this.manualClose = false;
    this.avatar = avatar;
    this.roomId = roomId.trim();
    this.inviteCode = inviteCode.trim();
    this.nickname = nickname.trim() || "Guest";
    this.patch({
      phase: "CONNECTING",
      roomId: this.roomId,
      inviteCode: this.inviteCode,
      statusMessage: "Joining room session...",
    });

    const resp = await this.post(`/api/rooms/${encodeURIComponent(this.roomId)}/session`, {
      inviteCode: this.inviteCode,
    });
    if (!resp) return;
    if (!resp.ok) {
      const err = (await resp.json().catch(() => ({}))) as { error?: string };
      this.patch({
        phase: "ERROR",
        statusMessage: err.error ?? `Could not join room (${resp.status}).`,
      });
      return;
    }
    const data = (await resp.json()) as {
      roomId: string;
      userId: string;
      admitted?: boolean;
      inviteCode?: string;
    };
    this.userId = data.userId;
    this.wasAdmitted = Boolean(data.admitted);
    if (data.inviteCode) this.inviteCode = data.inviteCode;
    this.patch({
      roomId: data.roomId,
      userId: data.userId,
      inviteCode: this.inviteCode,
      enteredRoom: Boolean(data.admitted),
    });
    this.openSocket(Boolean(data.admitted));
  }

  private openSocket(isResume: boolean, forceFullHydrate = false): void {
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/ws/${encodeURIComponent(this.roomId)}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      if (isResume) {
        const lastSeq = forceFullHydrate ? 0 : (this.canvasEngine?.lastSeq ?? 0);
        this.sendControl({
          t: "resume",
          protocol: PROTOCOL_VERSION,
          lastSeq,
        });
      } else {
        this.sendControl({
          t: "knock",
          protocol: PROTOCOL_VERSION,
          avatar: this.avatar,
          nickname: this.nickname,
          inviteCode: this.inviteCode,
        });
      }
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        // Binary frames go straight to the TS CanvasEngine, never through Svelte stores (CLAUDE.md 3B)
        this.canvasEngine?.handleBinaryMessage(new Uint8Array(ev.data));
        return;
      }
      if (typeof ev.data === "string") {
        const msg = JSON.parse(ev.data) as ServerControlMessage;
        this.handleControlMessage(msg);
      }
    };

    ws.onclose = (ev) => {
      this.ws = null;
      if (this.manualClose || this.state.phase === "KICKED") return;
      if (ev.code === 4400 || ev.code === 4403) {
        this.patch({
          phase: "ERROR",
          statusMessage: ev.reason || "Connection rejected by server.",
        });
        return;
      }
      if (ev.code === 4002) {
        this.openSocket(true, true);
        return;
      }
      const delay = Math.min(8000, 400 * 2 ** this.reconnectAttempt);
      this.reconnectAttempt++;
      this.patch({
        statusMessage: `Disconnected. Reconnecting in ${Math.round(delay / 1000)}s...`,
      });
      this.reconnectTimer = setTimeout(() => {
        this.openSocket(this.wasAdmitted);
      }, delay);
    };
  }

  handleHydrateFailure(code: number, reason: string): void {
    this.patch({ statusMessage: `${reason} Resyncing...` });
    this.ws?.close(code, reason);
  }

  handleFatalHydrateError(message: string): void {
    this.manualClose = true;
    this.ws?.close(4002, message);
    this.patch({ phase: "ERROR", statusMessage: message });
  }

  sendBinary(bytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(bytes);
    }
  }

  sendControl(msg: ClientControlMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private handleControlMessage(msg: ServerControlMessage): void {
    switch (msg.t) {
      case "unsupported":
        this.manualClose = true;
        this.patch({
          phase: "ERROR",
          statusMessage: `Protocol mismatch (server supports ${msg.supported.join(", ")}).`,
        });
        return;
      case "knock_ack":
        this.patch({
          phase: "PENDING",
          userId: msg.userId,
          statusMessage: "Waiting for host to approve your entry...",
        });
        return;
      case "admitted":
      case "resume_ok":
        this.wasAdmitted = true;
        this.clearNoticeTimer();
        this.canvasEngine?.setIdentity(msg.slot, msg.nextCounter);
        if (msg.t === "resume_ok") {
          this.canvasEngine?.beginResume(msg.mode, msg.toSeq);
        }
        this.syncEnginePermissions(msg.snapshot, msg.userId);
        this.ytController?.updateServerState(msg.snapshot.youtube);
        this.patch({
          phase: "ADMITTED",
          userId: msg.userId,
          view: msg.snapshot,
          statusMessage: "",
          notice: "",
        });
        return;
      case "slot":
        this.canvasEngine?.setIdentity(msg.slot, msg.nextCounter);
        return;
      case "pong":
        this.ytController?.recordPong(msg.clientTimeMs, msg.serverTimeMs);
        return;
      case "room_state":
        this.syncEnginePermissions(msg.view, this.state.userId);
        this.ytController?.updateServerState(msg.view.youtube);
        this.patch({ view: msg.view });
        return;
      case "chat_msg": {
        const entry: ChatEntry = {
          id: msg.id,
          channel: msg.channel,
          userId: msg.userId,
          nickname: msg.nickname,
          text: msg.text,
          ts: msg.ts,
        };
        if (msg.channel === "guessed") {
          this.patch({
            guessedChat: [...this.state.guessedChat.slice(-(MAX_CHAT_HISTORY - 1)), entry],
          });
        } else {
          this.patch({
            publicChat: [...this.state.publicChat.slice(-(MAX_CHAT_HISTORY - 1)), entry],
          });
        }
        return;
      }
      case "whisper": {
        const entry: ChatEntry = {
          id: `whisper-${Date.now()}-${Math.random()}`,
          channel: "whisper",
          text: msg.text,
          ts: Date.now(),
        };
        this.patch({
          publicChat: [...this.state.publicChat.slice(-(MAX_CHAT_HISTORY - 1)), entry],
        });
        return;
      }
      case "sticker_pop":
        this.pushSticker({
          id: msg.id,
          userId: msg.userId,
          nickname: msg.nickname,
          stickerId: msg.stickerId,
          x: msg.x,
          y: msg.y,
        });
        return;
      case "kicked":
        this.manualClose = true;
        this.patch({ phase: "KICKED", statusMessage: msg.reason });
        return;
      case "error_notice":
        this.pushNotice(msg.message);
        return;
    }
  }

  private syncEnginePermissions(view: RoomView, userId: string): void {
    if (!this.canvasEngine) return;
    this.canvasEngine.setPermissions(
      view.mode === "SCRIBBLE_DRAWING" && (view.scribble?.artistUserIds.includes(userId) ?? false),
    );
  }

  private pushSticker(sticker: ActiveSticker): void {
    const next = [...this.state.stickers, sticker].slice(-MAX_ACTIVE_STICKERS);
    this.patch({ stickers: next });
    const timer = setTimeout(() => {
      this.stickerTimers.delete(sticker.id);
      this.patch({ stickers: this.state.stickers.filter((s) => s.id !== sticker.id) });
    }, 3500);
    this.stickerTimers.set(sticker.id, timer);
  }

  private clearNoticeTimer(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
  }

  pushNotice(text: string): void {
    this.clearNoticeTimer();
    this.patch({ notice: text });
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.patch({ notice: "" });
    }, NOTICE_TTL_MS);
  }

  dismissNotice(): void {
    this.clearNoticeTimer();
    if (this.state.notice) {
      this.patch({ notice: "" });
    }
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearNoticeTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const timer of this.stickerTimers.values()) {
      clearTimeout(timer);
    }
    this.stickerTimers.clear();
    this.ws?.close(1000, "Leave room");
    this.ws = null;
    this.wasAdmitted = false;
    this.patch({
      phase: "IDLE",
      view: null,
      publicChat: [],
      guessedChat: [],
      stickers: [],
      statusMessage: "",
      notice: "",
      enteredRoom: false,
    });
  }
}
