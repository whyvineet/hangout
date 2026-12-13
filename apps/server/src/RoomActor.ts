import {
  type ClientControlMessage,
  containsSpoiler,
  DecodeError,
  decodeClientFrame,
  encodeServerFrame,
  FrameType,
  IDLE_STROKE_TIMEOUT_MS,
  isCloseGuess,
  MAX_EPOCH_LOG_BYTES,
  MAX_EPOCH_LOG_FRAMES,
  MAX_EPOCH_SLOTS,
  MAX_PAYLOAD_BYTES,
  MAX_STROKE_TOTAL_POINTS,
  MAX_TOMBSTONES_PER_USER,
  opIdCounter,
  opIdSlot,
  OpRejectCode,
  type OpRejectCodeValue,
  packHydrateBundles,
  type PlayerSummary,
  promoteClientFrameToServer,
  PROTOCOL_VERSION,
  recoverOpIdFromMalformedClientFrame,
  type RoomMode,
  type RoomView,
  type ServerControlMessage,
  solveGuess,
} from "@hangout/protocol";
import { TokenBucketLimiter } from "./rateLimiter.js";
import { buildMaskedWord, pickWordChoices } from "./words.js";
import { extractYouTubeVideoId, type VideoVerifier } from "./youtubeVerifier.js";

export interface RoomSocket {
  readonly id: string;
  readonly bufferedAmount: number;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface RoomActorOptions {
  readonly roomId: string;
  readonly inviteCode: string;
  readonly hostUserId: string;
  readonly hostNickname: string;
  readonly videoVerifier: VideoVerifier;
  readonly hostGraceMs?: number;
  readonly idleStrokeTimeoutMs?: number;
  readonly scribbleChooseMs?: number;
  readonly scribbleRoundEndMs?: number;
  readonly onEmpty?: (roomId: string) => void;
}

interface MemberRecord {
  readonly userId: string;
  nickname: string;
  score: number;
  solved: boolean;
  connected: boolean;
  desynced: boolean;
  socket: RoomSocket | null;
}

interface PendingRecord {
  readonly userId: string;
  nickname: string;
  readonly requestedAtMs: number;
  socket: RoomSocket;
}

interface OpenStrokeRecord {
  readonly opId: number;
  readonly startSeq: number;
  pointCount: number;
  idleTimer: NodeJS.Timeout;
}

interface LoggedOpRecord {
  readonly opId: number;
  readonly startSeq: number;
  readonly userId: string;
  readonly kind: "stroke" | "fill";
  completed: boolean;
  undone: boolean;
}

interface LoggedFrameEntry {
  readonly seq: number;
  readonly bytes: Uint8Array;
}

interface QueueItem {
  readonly id: string;
  readonly videoId: string;
  readonly title: string;
  readonly addedByUserId: string;
  readonly addedByNickname: string;
}

interface ScribbleInternalState {
  round: number;
  maxRounds: number;
  drawSeconds: number;
  turnOrder: string[];
  turnCursor: number;
  drawerUserId: string | null;
  endsAtServerMs: number;
  wordChoices: string[] | null;
  secretWord: string | null;
  revealedIndices: Set<number>;
  closing: boolean;
  solveOrder: number;
  roundDeltas: Map<string, number>;
  usedWords: Set<string>;
  phaseTimer: NodeJS.Timeout | null;
  hintTimers: NodeJS.Timeout[];
}

const MAX_PENDING_KNOCKS = 20;
const MAX_QUEUE_LENGTH = 50;
const HOST_GRACE_DEFAULT_MS = 90_000;
const SCRIBBLE_CHOOSE_DEFAULT_MS = 10_000;
const SCRIBBLE_ROUND_END_DEFAULT_MS = 5_000;

export class RoomActor {
  readonly roomId: string;
  readonly inviteCode: string;
  private hostUserId: string;
  private readonly videoVerifier: VideoVerifier;
  private readonly hostGraceMs: number;
  private readonly idleStrokeTimeoutMs: number;
  private readonly scribbleChooseMs: number;
  private readonly scribbleRoundEndMs: number;
  private readonly onEmpty: ((roomId: string) => void) | undefined;

  private readonly ac = new AbortController();
  private destroyed = false;

  private mode: RoomMode = "HANGOUT_FREE";
  private readonly members = new Map<string, MemberRecord>();
  private readonly pendingKnocks = new Map<string, PendingRecord>();
  private readonly denySet = new Set<string>();
  private readonly sessionTokens = new Map<string, string>(); // tokenHash -> userId

  // Binary log & epoch state
  private seq = 0;
  private epochClearSeq = 0;
  private epochFrames: LoggedFrameEntry[] = [];
  private epochLogBytes = 0;
  private epochOps: LoggedOpRecord[] = [];
  private epochSlots = new Map<string, number>();
  private slotLastCounter = new Map<number, number>();
  private nextSlot = 0;
  private readonly openStrokes = new Map<string, OpenStrokeRecord>();
  private readonly tombstones = new Map<string, Set<number>>();

  // Rate limiters keyed by userId (LOCKED)
  private readonly chatLimiter = new TokenBucketLimiter(5, 1.5);
  private readonly binaryLimiter = new TokenBucketLimiter(80, 60);
  private readonly fillLimiter = new TokenBucketLimiter(4, 1);
  private readonly controlLimiter = new TokenBucketLimiter(15, 5);

  // YouTube state
  private ytVideoId: string | null = null;
  private ytTitle: string | null = null;
  private ytStartedAtServerMs = 0;
  private ytPausedOffset = 0;
  private ytIsPlaying = false;
  private ytQueue: QueueItem[] = [];
  private ytErrorReporters = new Set<string>();

  // Scribble state
  private scribble: ScribbleInternalState | null = null;

  // Room-scoped timers
  private hostGraceTimer: NodeJS.Timeout | null = null;
  private backpressureTimer: NodeJS.Timeout | null = null;
  private msgCounter = 0;

  constructor(opts: RoomActorOptions) {
    this.roomId = opts.roomId;
    this.inviteCode = opts.inviteCode;
    this.hostUserId = opts.hostUserId;
    this.videoVerifier = opts.videoVerifier;
    this.hostGraceMs = opts.hostGraceMs ?? HOST_GRACE_DEFAULT_MS;
    this.idleStrokeTimeoutMs = opts.idleStrokeTimeoutMs ?? IDLE_STROKE_TIMEOUT_MS;
    this.scribbleChooseMs = opts.scribbleChooseMs ?? SCRIBBLE_CHOOSE_DEFAULT_MS;
    this.scribbleRoundEndMs = opts.scribbleRoundEndMs ?? SCRIBBLE_ROUND_END_DEFAULT_MS;
    this.onEmpty = opts.onEmpty;

    this.members.set(opts.hostUserId, {
      userId: opts.hostUserId,
      nickname: opts.hostNickname,
      score: 0,
      solved: false,
      connected: false,
      desynced: false,
      socket: null,
    });
    this.allocateSlot(opts.hostUserId);
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  get currentSeq(): number {
    return this.seq;
  }

  get memberCount(): number {
    return this.members.size;
  }

  registerSession(tokenHash: string, userId: string): void {
    this.sessionTokens.set(tokenHash, userId);
  }

  resolveUserId(tokenHash: string): string | null {
    return this.sessionTokens.get(tokenHash) ?? null;
  }

  isDenied(userId: string): boolean {
    return this.denySet.has(userId);
  }

  isMember(userId: string): boolean {
    return this.members.has(userId);
  }

  isPending(userId: string): boolean {
    return this.pendingKnocks.has(userId);
  }

  getSocketState(userId: string, socket: RoomSocket): "UNAUTH" | "PENDING" | "ADMITTED" | "KICKED" {
    if (this.denySet.has(userId) || this.destroyed) return "KICKED";
    const member = this.members.get(userId);
    if (member && member.socket === socket) return "ADMITTED";
    const pending = this.pendingKnocks.get(userId);
    if (pending && pending.socket === socket) return "PENDING";
    return "UNAUTH";
  }

  getHostUserId(): string {
    return this.hostUserId;
  }

  private setManagedTimeout(fn: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      if (!this.destroyed) fn();
    }, ms);
    this.ac.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    return timer;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.ac.abort();
    for (const stroke of this.openStrokes.values()) {
      clearTimeout(stroke.idleTimer);
    }
    this.openStrokes.clear();
    if (this.hostGraceTimer) {
      clearTimeout(this.hostGraceTimer);
      this.hostGraceTimer = null;
    }
    if (this.backpressureTimer) {
      clearInterval(this.backpressureTimer);
      this.backpressureTimer = null;
    }
    this.clearScribbleTimers();
    for (const pending of this.pendingKnocks.values()) {
      pending.socket.close(1001, "Room closed");
    }
    this.pendingKnocks.clear();
    for (const member of this.members.values()) {
      member.socket?.close(1001, "Room closed");
      member.socket = null;
      member.connected = false;
    }
    this.members.clear();
    this.chatLimiter.clear();
    this.binaryLimiter.clear();
    this.fillLimiter.clear();
    this.controlLimiter.clear();
  }

  // ---------------------------------------------------------------------------
  // Socket lifecycle: knock, resume, disconnect
  // ---------------------------------------------------------------------------

  handleKnock(
    userId: string,
    socket: RoomSocket,
    protocol: number,
    nickname: string,
    inviteCode: string,
  ): "PENDING" | "ADMITTED" | "REJECTED" {
    if (this.destroyed) {
      socket.close(1001, "Room closed");
      return "REJECTED";
    }
    if (protocol !== PROTOCOL_VERSION) {
      this.sendJson(socket, { t: "unsupported", supported: [PROTOCOL_VERSION] });
      socket.close(4400, "Unsupported protocol");
      return "REJECTED";
    }
    if (this.denySet.has(userId)) {
      this.sendJson(socket, {
        t: "kicked",
        reason: "You are banned from this room.",
        banned: true,
      });
      socket.close(4403, "Banned");
      return "REJECTED";
    }

    // Already an admitted member (host or reconnecting member)
    const existing = this.members.get(userId);
    if (existing) {
      existing.nickname = nickname;
      this.attachMemberSocket(existing, socket, true, 0);
      return "ADMITTED";
    }

    if (inviteCode !== this.inviteCode) {
      this.sendJson(socket, {
        t: "error_notice",
        code: "BAD_INVITE",
        message: "Invalid invite code.",
      });
      socket.close(4403, "Invalid invite code");
      return "REJECTED";
    }

    const prevPending = this.pendingKnocks.get(userId);
    if (!prevPending && this.pendingKnocks.size >= MAX_PENDING_KNOCKS) {
      this.sendJson(socket, {
        t: "error_notice",
        code: "QUEUE_FULL",
        message: "Waiting room is full.",
      });
      socket.close(4408, "Knock queue full");
      return "REJECTED";
    }

    if (prevPending && prevPending.socket !== socket) {
      prevPending.socket.close(4000, "Replaced by newer knock");
    }

    this.pendingKnocks.set(userId, {
      userId,
      nickname,
      requestedAtMs: Date.now(),
      socket,
    });
    this.sendJson(socket, {
      t: "knock_ack",
      protocol: PROTOCOL_VERSION,
      roomId: this.roomId,
      userId,
    });
    this.sendRoomStateToHost();
    return "PENDING";
  }

  handleResume(
    userId: string,
    socket: RoomSocket,
    protocol: number,
    lastSeq: number,
  ): "ADMITTED" | "REJECTED" {
    if (this.destroyed) {
      socket.close(1001, "Room closed");
      return "REJECTED";
    }
    if (protocol !== PROTOCOL_VERSION) {
      this.sendJson(socket, { t: "unsupported", supported: [PROTOCOL_VERSION] });
      socket.close(4400, "Unsupported protocol");
      return "REJECTED";
    }
    if (this.denySet.has(userId)) {
      this.sendJson(socket, {
        t: "kicked",
        reason: "You are banned from this room.",
        banned: true,
      });
      socket.close(4403, "Banned");
      return "REJECTED";
    }

    const member = this.members.get(userId);
    if (!member) {
      this.sendJson(socket, {
        t: "error_notice",
        code: "NOT_ADMITTED",
        message: "Cannot resume without being admitted.",
      });
      socket.close(4403, "Not admitted");
      return "REJECTED";
    }

    this.attachMemberSocket(member, socket, false, lastSeq);
    return "ADMITTED";
  }

  handleDisconnect(userId: string, socket: RoomSocket): void {
    if (this.destroyed) return;
    const pending = this.pendingKnocks.get(userId);
    if (pending && pending.socket === socket) {
      this.pendingKnocks.delete(userId);
      this.sendRoomStateToHost();
      return;
    }

    const member = this.members.get(userId);
    if (!member || member.socket !== socket) {
      return;
    }

    member.socket = null;
    member.connected = false;
    member.desynced = false;

    // Close any open stroke immediately on disconnect (PROTOCOL s7)
    this.closeOpenStrokeForUser(userId);

    if (userId === this.hostUserId) {
      this.startHostGraceTimer();
    }

    this.broadcastRoomState();
  }

  private attachMemberSocket(
    member: MemberRecord,
    socket: RoomSocket,
    isAdmit: boolean,
    lastSeq: number,
  ): void {
    const staleSocket = member.socket;
    if (staleSocket && staleSocket !== socket) {
      // Close stale socket and close any open stroke from that stale session
      member.socket = null;
      this.closeOpenStrokeForUser(member.userId);
      staleSocket.close(4000, "Replaced by new connection");
    }

    member.socket = socket;
    member.connected = true;
    member.desynced = false;

    if (member.userId === this.hostUserId && this.hostGraceTimer) {
      clearTimeout(this.hostGraceTimer);
      this.hostGraceTimer = null;
    }

    const slot = this.allocateSlot(member.userId);
    const nextCounter = slot === null ? 1 : (this.slotLastCounter.get(slot) ?? 0) + 1;

    // Atomic admit/resume + snapshot + hydrate/ops replay in one synchronous tick (CLAUDE.md 3B)
    const snapshot = this.viewFor(member.userId);
    if (isAdmit) {
      this.sendJson(socket, {
        t: "admitted",
        protocol: PROTOCOL_VERSION,
        roomId: this.roomId,
        userId: member.userId,
        slot,
        nextCounter,
        snapshot,
      });
      this.sendHydrateBundle(socket);
    } else {
      const canReplayOps =
        lastSeq > 0 &&
        lastSeq <= this.seq &&
        (this.epochClearSeq === 0
          ? this.epochFrames.length === 0 || lastSeq >= this.epochFrames[0]!.seq - 1
          : lastSeq >= this.epochClearSeq - 1);

      if (canReplayOps) {
        this.sendJson(socket, {
          t: "resume_ok",
          protocol: PROTOCOL_VERSION,
          roomId: this.roomId,
          userId: member.userId,
          slot,
          nextCounter,
          mode: "ops",
          toSeq: this.seq,
          snapshot,
        });
        for (const entry of this.epochFrames) {
          if (entry.seq > lastSeq) {
            socket.sendBinary(entry.bytes);
          }
        }
      } else {
        this.sendJson(socket, {
          t: "resume_ok",
          protocol: PROTOCOL_VERSION,
          roomId: this.roomId,
          userId: member.userId,
          slot,
          nextCounter,
          mode: "bundle",
          toSeq: this.seq,
          snapshot,
        });
        this.sendHydrateBundle(socket);
      }
    }

    this.broadcastRoomState();
  }

  private sendHydrateBundle(socket: RoomSocket): void {
    const chunks = packHydrateBundles(
      this.epochFrames.map((f) => f.bytes),
      this.seq,
    );
    for (const chunk of chunks) {
      socket.sendBinary(chunk);
    }
  }

  private startHostGraceTimer(): void {
    if (this.hostGraceTimer) clearTimeout(this.hostGraceTimer);
    this.hostGraceTimer = this.setManagedTimeout(() => {
      this.hostGraceTimer = null;
      const host = this.members.get(this.hostUserId);
      if (host?.connected) return;

      for (const candidate of this.members.values()) {
        if (candidate.userId !== this.hostUserId && candidate.connected) {
          const oldHostName = host?.nickname ?? "Host";
          this.hostUserId = candidate.userId;
          this.broadcastSystemChat(`${oldHostName} timed out; ${candidate.nickname} is now host.`);
          this.broadcastRoomState();
          return;
        }
      }

      // No connected members left at all
      this.destroy();
      this.onEmpty?.(this.roomId);
    }, this.hostGraceMs);
  }

  // ---------------------------------------------------------------------------
  // Control JSON handling (ADMITTED / PENDING)
  // ---------------------------------------------------------------------------

  handlePendingControl(userId: string, socket: RoomSocket, msg: ClientControlMessage): void {
    if (this.destroyed) return;
    if (!this.controlLimiter.consume(userId)) {
      return;
    }
    if (msg.t === "ping") {
      this.sendJson(socket, {
        t: "pong",
        clientTimeMs: msg.clientTimeMs,
        serverTimeMs: Date.now(),
      });
    }
  }

  handleAdmittedControl(userId: string, msg: ClientControlMessage): void {
    if (this.destroyed) return;
    const member = this.members.get(userId);
    if (!member || !member.socket) return;

    if (msg.t === "ping") {
      this.sendJson(member.socket, {
        t: "pong",
        clientTimeMs: msg.clientTimeMs,
        serverTimeMs: Date.now(),
      });
      return;
    }

    if (!this.controlLimiter.consume(userId)) {
      this.sendJson(member.socket, {
        t: "error_notice",
        code: "RATE_LIMITED",
        message: "Too many requests; slow down.",
      });
      return;
    }

    switch (msg.t) {
      case "chat":
        this.handleChat(member, msg.text);
        return;
      case "guessed_chat":
        this.handleGuessedChat(member, msg.text);
        return;
      case "sticker":
        this.handleSticker(member, msg.stickerId, msg.x, msg.y);
        return;
      case "nickname":
        this.handleNickname(member, msg.nickname);
        return;
      case "yt_add":
        void this.handleYtAdd(member, msg.videoIdOrUrl);
        return;
      case "yt_remove":
        this.handleYtRemove(member, msg.queueItemId);
        return;
      case "yt_control":
        this.handleYtControl(member, msg.action, msg.offsetSec);
        return;
      case "yt_report":
        this.handleYtReport(member, msg.event, msg.videoId, msg.errorCode);
        return;
      case "host_approve":
        this.handleHostApprove(member, msg.userId);
        return;
      case "host_reject":
        this.handleHostReject(member, msg.userId, msg.deny ?? false);
        return;
      case "host_kick":
        this.handleHostKick(member, msg.userId, msg.ban ?? false);
        return;
      case "host_mode":
        this.handleHostMode(member, msg.mode);
        return;
      case "host_scribble_start":
        this.handleHostScribbleStart(member, msg.rounds, msg.drawSeconds);
        return;
      case "host_scribble_skip":
        this.handleHostScribbleSkip(member);
        return;
      case "scribble_choose_word":
        this.handleScribbleChooseWord(member, msg.index);
        return;
      case "knock":
      case "resume":
        return;
    }
  }

  private isMuzzledInActiveRound(userId: string): boolean {
    if (!this.scribble) return false;
    if (this.mode !== "SCRIBBLE_CHOOSING" && this.mode !== "SCRIBBLE_DRAWING") {
      return false;
    }
    if (this.scribble.drawerUserId === userId) return true;
    const member = this.members.get(userId);
    return member?.solved ?? false;
  }

  private handleChat(member: MemberRecord, text: string): void {
    if (!this.chatLimiter.consume(member.userId)) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "whisper",
          text: "You are chatting too fast.",
        });
      }
      return;
    }

    const activeScribble = this.scribble;
    if (activeScribble && (this.mode === "SCRIBBLE_DRAWING" || this.mode === "SCRIBBLE_CHOOSING")) {
      if (activeScribble.drawerUserId === member.userId) {
        if (member.socket) {
          this.sendJson(member.socket, {
            t: "whisper",
            text: "The drawer cannot send public chat during a round.",
          });
        }
        return;
      }
      if (member.solved) {
        if (member.socket) {
          this.sendJson(member.socket, {
            t: "whisper",
            text: "Use Guessed Chat after solving the word.",
          });
        }
        return;
      }

      if (this.mode === "SCRIBBLE_DRAWING" && activeScribble.secretWord) {
        const secret = activeScribble.secretWord;
        if (solveGuess(text, secret)) {
          // Correct guess! NEVER echo raw text (CLAUDE.md 3C).
          member.solved = true;
          activeScribble.solveOrder++;
          const remainingRatio = Math.max(
            0.1,
            (activeScribble.endsAtServerMs - Date.now()) / (activeScribble.drawSeconds * 1000),
          );
          const guesserPoints = Math.round(
            100 + 200 * remainingRatio + Math.max(0, 50 - activeScribble.solveOrder * 10),
          );
          member.score += guesserPoints;
          activeScribble.roundDeltas.set(
            member.userId,
            (activeScribble.roundDeltas.get(member.userId) ?? 0) + guesserPoints,
          );

          if (activeScribble.drawerUserId) {
            const drawer = this.members.get(activeScribble.drawerUserId);
            if (drawer) {
              const drawerPoints = 40;
              drawer.score += drawerPoints;
              activeScribble.roundDeltas.set(
                drawer.userId,
                (activeScribble.roundDeltas.get(drawer.userId) ?? 0) + drawerPoints,
              );
            }
          }

          this.broadcastSystemChat(`${member.nickname} guessed the word!`);
          this.broadcastRoomState();

          if (!activeScribble.closing && this.allGuessersSolved()) {
            activeScribble.closing = true;
            setImmediate(() => {
              if (!this.destroyed) this.finalizeRound("all_solved");
            });
          }
          return;
        }

        if (isCloseGuess(text, secret)) {
          if (member.socket) {
            this.sendJson(member.socket, {
              t: "whisper",
              text: `"${text}" is close!`,
            });
          }
          return;
        }

        if (containsSpoiler(text, secret)) {
          if (member.socket) {
            this.sendJson(member.socket, {
              t: "whisper",
              text: "Message hidden: contains the secret word.",
            });
          }
          return;
        }
      }
    }

    this.broadcastToAdmitted({
      t: "chat_msg",
      id: this.nextMsgId(),
      channel: "public",
      userId: member.userId,
      nickname: member.nickname,
      text,
      ts: Date.now(),
    });
  }

  private handleGuessedChat(member: MemberRecord, text: string): void {
    if (!this.chatLimiter.consume(member.userId)) return;
    const isAllowed =
      this.scribble &&
      (this.mode === "SCRIBBLE_DRAWING" || this.mode === "SCRIBBLE_ROUND_END") &&
      (this.scribble.drawerUserId === member.userId || member.solved);
    if (!isAllowed) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "whisper",
          text: "Guessed Chat is only for the drawer and solved players.",
        });
      }
      return;
    }

    const msg: ServerControlMessage = {
      t: "chat_msg",
      id: this.nextMsgId(),
      channel: "guessed",
      userId: member.userId,
      nickname: member.nickname,
      text,
      ts: Date.now(),
    };
    for (const recipient of this.members.values()) {
      if (
        recipient.socket &&
        (recipient.userId === this.scribble?.drawerUserId || recipient.solved)
      ) {
        this.sendJson(recipient.socket, msg);
      }
    }
  }

  private handleSticker(member: MemberRecord, stickerId: string, x: number, y: number): void {
    if (this.isMuzzledInActiveRound(member.userId)) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "whisper",
          text: "Stickers are disabled for the drawer and solved players during a round.",
        });
      }
      return;
    }
    this.broadcastToAdmitted({
      t: "sticker_pop",
      id: this.nextMsgId(),
      userId: member.userId,
      nickname: member.nickname,
      stickerId,
      x,
      y,
      ts: Date.now(),
    });
  }

  private handleNickname(member: MemberRecord, nickname: string): void {
    if (this.isMuzzledInActiveRound(member.userId)) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "whisper",
          text: "Nickname changes are blocked during an active round after solving/drawing.",
        });
      }
      return;
    }
    member.nickname = nickname;
    this.broadcastRoomState();
  }

  // ---------------------------------------------------------------------------
  // YouTube queue & sync
  // ---------------------------------------------------------------------------

  private async handleYtAdd(member: MemberRecord, videoIdOrUrl: string): Promise<void> {
    if (this.isMuzzledInActiveRound(member.userId)) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "whisper",
          text: "Queue adds are disabled for the drawer and solved players during a round.",
        });
      }
      return;
    }
    const videoId = extractYouTubeVideoId(videoIdOrUrl);
    if (!videoId) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "error_notice",
          code: "INVALID_YOUTUBE_URL",
          message: "Could not parse a valid YouTube video ID.",
        });
      }
      return;
    }
    if (this.ytQueue.length >= MAX_QUEUE_LENGTH) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "error_notice",
          code: "QUEUE_FULL",
          message: "The YouTube queue is full.",
        });
      }
      return;
    }

    const result = await this.videoVerifier.verify(videoId);
    if (this.destroyed || !this.members.has(member.userId)) return;

    if (!result.ok) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "error_notice",
          code: "VIDEO_REJECTED",
          message: result.reason,
        });
      }
      return;
    }

    const item: QueueItem = {
      id: this.nextMsgId(),
      videoId: result.videoId,
      title: result.title,
      addedByUserId: member.userId,
      addedByNickname: member.nickname,
    };

    if (!this.ytVideoId) {
      this.playVideo(item);
    } else {
      this.ytQueue.push(item);
    }
    this.broadcastRoomState();
  }

  private handleYtRemove(member: MemberRecord, queueItemId: string): void {
    const idx = this.ytQueue.findIndex((q) => q.id === queueItemId);
    if (idx === -1) return;
    const item = this.ytQueue[idx]!;
    if (member.userId !== this.hostUserId && item.addedByUserId !== member.userId) {
      return;
    }
    this.ytQueue.splice(idx, 1);
    this.broadcastRoomState();
  }

  private handleYtControl(
    member: MemberRecord,
    action: "play" | "pause" | "seek" | "next",
    offsetSec?: number,
  ): void {
    if (member.userId !== this.hostUserId) return;
    const now = Date.now();
    if (action === "play") {
      if (!this.ytVideoId) {
        this.advanceQueue();
        return;
      }
      if (!this.ytIsPlaying) {
        this.ytStartedAtServerMs = now - this.ytPausedOffset * 1000;
        this.ytIsPlaying = true;
      }
    } else if (action === "pause") {
      if (this.ytIsPlaying) {
        this.ytPausedOffset = Math.max(0, (now - this.ytStartedAtServerMs) / 1000);
        this.ytIsPlaying = false;
      }
    } else if (action === "seek") {
      const target = Math.max(0, offsetSec ?? 0);
      this.ytPausedOffset = target;
      this.ytStartedAtServerMs = now - target * 1000;
    } else if (action === "next") {
      this.advanceQueue();
      return;
    }
    this.broadcastRoomState();
  }

  private handleYtReport(
    member: MemberRecord,
    event: "ready" | "buffering" | "ended" | "error",
    videoId: string,
    errorCode?: number,
  ): void {
    if (!this.ytVideoId || this.ytVideoId !== videoId) return;
    if (event === "error" && (errorCode === 101 || errorCode === 150)) {
      this.ytErrorReporters.add(member.userId);
      if (member.userId === this.hostUserId || this.ytErrorReporters.size >= 1) {
        this.broadcastSystemChat(
          `Skipped unembeddable YouTube video (${videoId}, error ${errorCode}).`,
        );
        this.advanceQueue();
        this.broadcastRoomState();
      }
      return;
    }
    if (event === "ended" && member.userId === this.hostUserId && this.ytIsPlaying) {
      this.advanceQueue();
      this.broadcastRoomState();
    }
  }

  private playVideo(item: QueueItem): void {
    this.ytVideoId = item.videoId;
    this.ytTitle = item.title;
    this.ytStartedAtServerMs = Date.now();
    this.ytPausedOffset = 0;
    this.ytIsPlaying = true;
    this.ytErrorReporters.clear();
  }

  private advanceQueue(): void {
    const next = this.ytQueue.shift();
    if (next) {
      this.playVideo(next);
    } else {
      this.ytVideoId = null;
      this.ytTitle = null;
      this.ytStartedAtServerMs = 0;
      this.ytPausedOffset = 0;
      this.ytIsPlaying = false;
      this.ytErrorReporters.clear();
    }
  }

  // ---------------------------------------------------------------------------
  // Host moderation & mode / Scribble controls
  // ---------------------------------------------------------------------------

  private handleHostApprove(actor: MemberRecord, targetUserId: string): void {
    if (actor.userId !== this.hostUserId) return;
    const pending = this.pendingKnocks.get(targetUserId);
    if (!pending) return;
    this.pendingKnocks.delete(targetUserId);

    const member: MemberRecord = {
      userId: pending.userId,
      nickname: pending.nickname,
      score: 0,
      solved: false,
      connected: false,
      desynced: false,
      socket: null,
    };
    this.members.set(pending.userId, member);
    this.attachMemberSocket(member, pending.socket, true, 0);
    this.broadcastSystemChat(`${member.nickname} joined the room.`);
  }

  private handleHostReject(actor: MemberRecord, targetUserId: string, deny: boolean): void {
    if (actor.userId !== this.hostUserId) return;
    const pending = this.pendingKnocks.get(targetUserId);
    if (!pending) return;
    this.pendingKnocks.delete(targetUserId);
    if (deny) this.denySet.add(targetUserId);
    this.sendJson(pending.socket, {
      t: "kicked",
      reason: deny ? "Request denied and blocked by host." : "Request declined by host.",
      banned: deny,
    });
    pending.socket.close(4403, "Rejected");
    this.sendRoomStateToHost();
  }

  private handleHostKick(actor: MemberRecord, targetUserId: string, ban: boolean): void {
    if (actor.userId !== this.hostUserId) return;
    if (targetUserId === this.hostUserId) return;
    const target = this.members.get(targetUserId);
    if (!target) return;

    this.closeOpenStrokeForUser(targetUserId);
    if (ban) this.denySet.add(targetUserId);

    // Purge queued tracks on kick/ban (CLAUDE.md 3D)
    this.ytQueue = this.ytQueue.filter((item) => item.addedByUserId !== targetUserId);

    const sock = target.socket;
    target.socket = null;
    target.connected = false;
    this.members.delete(targetUserId);

    if (sock) {
      this.sendJson(sock, {
        t: "kicked",
        reason: ban ? "Banned by host." : "Kicked by host.",
        banned: ban,
      });
      sock.close(4403, ban ? "Banned" : "Kicked");
    }

    this.broadcastSystemChat(`${target.nickname} was ${ban ? "banned" : "kicked"}.`);

    if (this.scribble?.drawerUserId === targetUserId && this.mode === "SCRIBBLE_DRAWING") {
      this.finalizeRound("drawer_left");
    } else {
      this.broadcastRoomState();
    }
  }

  private handleHostMode(actor: MemberRecord, mode: "HANGOUT_FREE" | "SCRIBBLE"): void {
    if (actor.userId !== this.hostUserId) return;
    this.clearScribbleTimers();
    this.serverOriginatedClear();

    if (mode === "HANGOUT_FREE") {
      this.mode = "HANGOUT_FREE";
      this.scribble = null;
      for (const m of this.members.values()) {
        m.solved = false;
      }
      this.broadcastSystemChat("Switched to Free Hangout mode.");
    } else {
      this.mode = "SCRIBBLE_LOBBY";
      for (const m of this.members.values()) {
        m.solved = false;
        m.score = 0;
      }
      this.scribble = {
        round: 0,
        maxRounds: 3,
        drawSeconds: 80,
        turnOrder: [],
        turnCursor: 0,
        drawerUserId: null,
        endsAtServerMs: 0,
        wordChoices: null,
        secretWord: null,
        revealedIndices: new Set(),
        closing: false,
        solveOrder: 0,
        roundDeltas: new Map(),
        usedWords: new Set(),
        phaseTimer: null,
        hintTimers: [],
      };
      this.broadcastSystemChat("Switched to Scribble mode.");
    }
    this.broadcastRoomState();
  }

  private handleHostScribbleStart(
    actor: MemberRecord,
    rounds?: number,
    drawSeconds?: number,
  ): void {
    if (actor.userId !== this.hostUserId) return;
    if (this.members.size < 2) {
      if (actor.socket) {
        this.sendJson(actor.socket, {
          t: "error_notice",
          code: "NEED_PLAYERS",
          message: "Need at least 2 admitted players to start Scribble.",
        });
      }
      return;
    }

    if (!this.scribble) {
      this.handleHostMode(actor, "SCRIBBLE");
    }
    const sc = this.scribble!;
    sc.maxRounds = rounds ?? 3;
    sc.drawSeconds = drawSeconds ?? 80;
    sc.round = 1;
    sc.turnOrder = Array.from(this.members.keys());
    sc.turnCursor = 0;
    for (const m of this.members.values()) {
      m.score = 0;
      m.solved = false;
    }
    this.startNextScribbleTurn();
  }

  private handleHostScribbleSkip(actor: MemberRecord): void {
    if (actor.userId !== this.hostUserId || !this.scribble) return;
    if (this.mode === "SCRIBBLE_CHOOSING" || this.mode === "SCRIBBLE_DRAWING") {
      this.finalizeRound("skipped");
    }
  }

  private handleScribbleChooseWord(actor: MemberRecord, index: number): void {
    const sc = this.scribble;
    if (!sc || this.mode !== "SCRIBBLE_CHOOSING") return;
    if (sc.drawerUserId !== actor.userId || !sc.wordChoices) return;
    const chosen = sc.wordChoices[index];
    if (!chosen) return;
    this.beginDrawingPhase(chosen);
  }

  private startNextScribbleTurn(): void {
    const sc = this.scribble;
    if (!sc) return;
    this.clearScribbleTimers();
    this.serverOriginatedClear();

    for (const m of this.members.values()) {
      m.solved = false;
    }

    // Advance cursor to next valid member
    while (sc.turnCursor < sc.turnOrder.length && !this.members.has(sc.turnOrder[sc.turnCursor]!)) {
      sc.turnCursor++;
    }
    if (sc.turnCursor >= sc.turnOrder.length) {
      if (sc.round >= sc.maxRounds) {
        this.mode = "SCRIBBLE_LOBBY";
        sc.drawerUserId = null;
        sc.secretWord = null;
        sc.wordChoices = null;
        this.broadcastSystemChat("Scribble game finished!");
        this.broadcastRoomState();
        return;
      }
      sc.round++;
      sc.turnOrder = Array.from(this.members.keys());
      sc.turnCursor = 0;
    }

    const drawerId = sc.turnOrder[sc.turnCursor] ?? null;
    sc.turnCursor++;
    if (!drawerId || !this.members.has(drawerId)) {
      this.mode = "SCRIBBLE_LOBBY";
      this.broadcastRoomState();
      return;
    }

    sc.drawerUserId = drawerId;
    sc.secretWord = null;
    sc.wordChoices = pickWordChoices(3, sc.usedWords);
    sc.revealedIndices.clear();
    sc.closing = false;
    sc.solveOrder = 0;
    sc.roundDeltas.clear();
    this.mode = "SCRIBBLE_CHOOSING";
    sc.endsAtServerMs = Date.now() + this.scribbleChooseMs;

    const drawer = this.members.get(drawerId)!;
    this.broadcastSystemChat(`${drawer.nickname} is choosing a word...`);
    this.broadcastRoomState();

    sc.phaseTimer = this.setManagedTimeout(() => {
      if (this.mode === "SCRIBBLE_CHOOSING" && this.scribble?.wordChoices?.[0]) {
        this.beginDrawingPhase(this.scribble.wordChoices[0]);
      }
    }, this.scribbleChooseMs);
  }

  private beginDrawingPhase(word: string): void {
    const sc = this.scribble;
    if (!sc) return;
    this.clearScribbleTimers();
    sc.usedWords.add(word);
    sc.secretWord = word;
    sc.wordChoices = null;
    sc.revealedIndices.clear();
    sc.closing = false;
    sc.solveOrder = 0;
    sc.roundDeltas.clear();
    this.mode = "SCRIBBLE_DRAWING";
    const drawMs = sc.drawSeconds * 1000;
    sc.endsAtServerMs = Date.now() + drawMs;

    const chars = Array.from(word);
    const letterPositions = chars
      .map((ch, idx) => (ch === " " ? -1 : idx))
      .filter((idx) => idx >= 0);
    const maxHints = Math.min(2, Math.floor(letterPositions.length * 0.35));

    for (let h = 1; h <= maxHints; h++) {
      const delay = Math.round(drawMs * (h === 1 ? 0.45 : 0.75));
      const timer = this.setManagedTimeout(() => {
        if (this.mode !== "SCRIBBLE_DRAWING" || !this.scribble) return;
        const candidates = letterPositions.filter((i) => !this.scribble!.revealedIndices.has(i));
        if (candidates.length > 0) {
          const pick = candidates[Math.floor(Math.random() * candidates.length)]!;
          this.scribble.revealedIndices.add(pick);
          this.broadcastRoomState();
        }
      }, delay);
      sc.hintTimers.push(timer);
    }

    sc.phaseTimer = this.setManagedTimeout(() => {
      if (!this.scribble || this.mode !== "SCRIBBLE_DRAWING") return;
      this.scribble.closing = true;
      setImmediate(() => {
        if (!this.destroyed && this.mode === "SCRIBBLE_DRAWING") {
          this.finalizeRound("time_up");
        }
      });
    }, drawMs);

    this.broadcastRoomState();
  }

  private finalizeRound(reason: "time_up" | "all_solved" | "skipped" | "drawer_left"): void {
    const sc = this.scribble;
    if (!sc) return;
    if (this.mode !== "SCRIBBLE_DRAWING" && this.mode !== "SCRIBBLE_CHOOSING") return;

    this.clearScribbleTimers();
    sc.closing = false;
    const revealedWord = sc.secretWord ?? "(no word)";
    this.mode = "SCRIBBLE_ROUND_END";
    sc.endsAtServerMs = Date.now() + this.scribbleRoundEndMs;

    const reasonText =
      reason === "all_solved"
        ? "Everyone guessed the word!"
        : reason === "skipped"
          ? "Turn skipped."
          : reason === "drawer_left"
            ? "Drawer left."
            : "Time's up!";
    this.broadcastSystemChat(`${reasonText} The word was "${revealedWord}".`);
    this.broadcastRoomState();

    sc.phaseTimer = this.setManagedTimeout(() => {
      if (this.mode === "SCRIBBLE_ROUND_END") {
        this.startNextScribbleTurn();
      }
    }, this.scribbleRoundEndMs);
  }

  private allGuessersSolved(): boolean {
    if (!this.scribble) return false;
    let guessers = 0;
    for (const m of this.members.values()) {
      if (m.userId === this.scribble.drawerUserId) continue;
      if (!m.connected) continue;
      guessers++;
      if (!m.solved) return false;
    }
    return guessers > 0;
  }

  private clearScribbleTimers(): void {
    if (!this.scribble) return;
    if (this.scribble.phaseTimer) {
      clearTimeout(this.scribble.phaseTimer);
      this.scribble.phaseTimer = null;
    }
    for (const t of this.scribble.hintTimers) {
      clearTimeout(t);
    }
    this.scribble.hintTimers = [];
  }

  // ---------------------------------------------------------------------------
  // Binary drawing pipeline (PROTOCOL s5, s7, s8, E2, P-8, P-9, P-10)
  // ---------------------------------------------------------------------------

  handleAdmittedBinary(userId: string, bytes: Uint8Array): boolean {
    if (this.destroyed) return true;
    const member = this.members.get(userId);
    if (!member || !member.socket) return true;

    let frame;
    try {
      frame = decodeClientFrame(bytes);
    } catch (err) {
      const recoveredOpId = recoverOpIdFromMalformedClientFrame(bytes);
      if (recoveredOpId !== null && !this.isTombstoned(userId, recoveredOpId)) {
        const code: OpRejectCodeValue =
          err instanceof DecodeError && err.code === "OUT_OF_RANGE"
            ? OpRejectCode.OUT_OF_BOUNDS
            : err instanceof DecodeError && err.code === "FRAME_TOO_LARGE"
              ? OpRejectCode.LIMIT_EXCEEDED
              : OpRejectCode.MALFORMED;
        const open = this.openStrokes.get(userId);
        if (open && open.opId === recoveredOpId) {
          this.abortOpenStroke(userId, open, code);
        } else {
          this.tombstoneOp(userId, recoveredOpId);
          this.sendReject(member.socket, recoveredOpId, code);
        }
      }
      return false; // Strike counted by gateway
    }

    // Check tombstone first for op-carrying frames (PROTOCOL s5)
    if (
      frame.type === FrameType.STROKE_START ||
      frame.type === FrameType.STROKE_BATCH ||
      frame.type === FrameType.STROKE_END ||
      frame.type === FrameType.FLOOD_FILL_SPANS
    ) {
      if (this.isTombstoned(userId, frame.opId)) {
        return true; // Silently drop, no second OP_REJECT, no strike
      }
    }

    // Rate limiters keyed on userId
    if (!this.binaryLimiter.consume(userId)) {
      this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.RATE_LIMITED);
      return true;
    }
    if (frame.type === FrameType.FLOOD_FILL_SPANS && !this.fillLimiter.consume(userId)) {
      this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.RATE_LIMITED);
      return true;
    }

    // Mode & permission checks (PROTOCOL s7)
    if (this.mode !== "HANGOUT_FREE" && this.mode !== "SCRIBBLE_DRAWING") {
      this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.BAD_STATE);
      return true;
    }
    if (this.mode === "SCRIBBLE_DRAWING" && this.scribble) {
      const isDrawer = userId === this.scribble.drawerUserId;
      const isHost = userId === this.hostUserId;
      if (frame.type === FrameType.CLEAR_CANVAS) {
        if (!isDrawer && !isHost) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.NOT_PERMITTED);
          return true;
        }
      } else if (!isDrawer) {
        this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.NOT_PERMITTED);
        return true;
      }
    } else if (this.mode === "HANGOUT_FREE") {
      if (frame.type === FrameType.CLEAR_CANVAS && userId !== this.hostUserId) {
        this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.NOT_PERMITTED);
        return true;
      }
    }

    // Dispatch by frame type
    switch (frame.type) {
      case FrameType.STROKE_START:
      case FrameType.FLOOD_FILL_SPANS: {
        const currentSlot = this.epochSlots.get(userId);
        if (currentSlot === undefined) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.COUNTER_EXHAUSTED);
          return true;
        }
        const frameSlot = opIdSlot(frame.opId);
        if (frameSlot !== currentSlot) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.SLOT_MISMATCH);
          return true;
        }
        const counter = opIdCounter(frame.opId);
        const lastCounter = this.slotLastCounter.get(currentSlot) ?? 0;
        if (counter <= lastCounter) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.COUNTER_NOT_INCREASING);
          return true;
        }
        if (this.openStrokes.has(userId)) {
          const code =
            frame.type === FrameType.STROKE_START
              ? OpRejectCode.STROKE_OPEN
              : OpRejectCode.BAD_STATE;
          this.rejectValidFrame(userId, member.socket, frame, code);
          return true;
        }
        if (!this.canAppendToEpochLog(bytes.byteLength + 4)) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.LIMIT_EXCEEDED);
          return true;
        }

        // Advance counter (and handle exhaustion for subsequent ops)
        this.slotLastCounter.set(currentSlot, counter);
        const loggedSeq = this.commitLoggedClientFrame(bytes);

        if (frame.type === FrameType.STROKE_START) {
          const idleTimer = this.setManagedTimeout(() => {
            this.closeOpenStrokeForUser(userId);
          }, this.idleStrokeTimeoutMs);
          this.openStrokes.set(userId, {
            opId: frame.opId,
            startSeq: loggedSeq,
            pointCount: 1,
            idleTimer,
          });
          this.epochOps.push({
            opId: frame.opId,
            startSeq: loggedSeq,
            userId,
            kind: "stroke",
            completed: false,
            undone: false,
          });
        } else {
          this.epochOps.push({
            opId: frame.opId,
            startSeq: loggedSeq,
            userId,
            kind: "fill",
            completed: true,
            undone: false,
          });
        }

        if (counter === 0xffffff) {
          this.handleCounterExhaustion(member);
        }
        return true;
      }

      case FrameType.STROKE_BATCH: {
        const open = this.openStrokes.get(userId);
        const currentSlot = this.epochSlots.get(userId);
        if (currentSlot !== undefined && opIdSlot(frame.opId) !== currentSlot) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.SLOT_MISMATCH);
          return true;
        }
        if (!open || open.opId !== frame.opId) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.UNKNOWN_OP);
          return true;
        }
        if (open.pointCount + frame.points.length > MAX_STROKE_TOTAL_POINTS) {
          this.abortOpenStroke(userId, open, OpRejectCode.LIMIT_EXCEEDED);
          return true;
        }
        if (!this.canAppendToEpochLog(bytes.byteLength + 4)) {
          this.abortOpenStroke(userId, open, OpRejectCode.LIMIT_EXCEEDED);
          return true;
        }
        clearTimeout(open.idleTimer);
        open.idleTimer = this.setManagedTimeout(() => {
          this.closeOpenStrokeForUser(userId);
        }, this.idleStrokeTimeoutMs);
        open.pointCount += frame.points.length;
        this.commitLoggedClientFrame(bytes);
        return true;
      }

      case FrameType.STROKE_END: {
        const open = this.openStrokes.get(userId);
        const currentSlot = this.epochSlots.get(userId);
        if (currentSlot !== undefined && opIdSlot(frame.opId) !== currentSlot) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.SLOT_MISMATCH);
          return true;
        }
        if (!open || open.opId !== frame.opId) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.UNKNOWN_OP);
          return true;
        }
        if (!this.canAppendToEpochLog(bytes.byteLength + 4)) {
          this.abortOpenStroke(userId, open, OpRejectCode.LIMIT_EXCEEDED);
          return true;
        }
        clearTimeout(open.idleTimer);
        this.openStrokes.delete(userId);
        const opRec = this.epochOps.find(
          (o) => o.opId === open.opId && o.startSeq === open.startSeq,
        );
        if (opRec) opRec.completed = true;
        this.commitLoggedClientFrame(bytes);
        return true;
      }

      case FrameType.UNDO_OP: {
        const tail = this.findUndoTail();
        const opById = this.epochOps.find((o) => o.opId === frame.targetOpId && !o.undone);
        if (!opById) {
          this.sendReject(member.socket, frame.targetOpId, OpRejectCode.UNKNOWN_OP);
          return true;
        }
        if (!tail || tail.opId !== frame.targetOpId) {
          this.sendReject(member.socket, frame.targetOpId, OpRejectCode.NOT_TAIL);
          return true;
        }
        if (!tail.completed) {
          this.sendReject(member.socket, frame.targetOpId, OpRejectCode.BAD_STATE);
          return true;
        }
        if (!this.canAppendToEpochLog(bytes.byteLength + 4)) {
          this.sendReject(member.socket, frame.targetOpId, OpRejectCode.LIMIT_EXCEEDED);
          return true;
        }
        tail.undone = true;
        this.commitLoggedClientFrame(bytes);
        return true;
      }

      case FrameType.CLEAR_CANVAS: {
        this.performClearEpoch();
        return true;
      }
    }
  }

  private findUndoTail(): LoggedOpRecord | null {
    const scribbleDrawer = this.mode === "SCRIBBLE_DRAWING" ? this.scribble?.drawerUserId : null;
    for (let i = this.epochOps.length - 1; i >= 0; i--) {
      const op = this.epochOps[i]!;
      if (op.undone) continue;
      if (scribbleDrawer && op.userId !== scribbleDrawer) continue;
      return op;
    }
    return null;
  }

  private serverOriginatedClear(): void {
    this.performClearEpoch();
  }

  private performClearEpoch(): void {
    // 1. Log synthetic STROKE_END for every open stroke in the room (PROTOCOL s7)
    for (const userId of Array.from(this.openStrokes.keys())) {
      this.closeOpenStrokeForUser(userId);
    }

    // 2. Log CLEAR_CANVAS
    const clearSeq = this.nextSeq();
    const clearBytes = encodeServerFrame({ type: FrameType.CLEAR_CANVAS, seq: clearSeq });

    // 3. Discard earlier replay log, keep CLEAR_CANVAS as start of new epoch
    this.epochClearSeq = clearSeq;
    this.epochFrames = [{ seq: clearSeq, bytes: clearBytes }];
    this.epochLogBytes = clearBytes.byteLength;
    this.epochOps = [];
    this.tombstones.clear();

    // 4. Reset counters & release departed slots (P-8)
    this.resetEpochSlots();

    this.broadcastBinary(clearBytes);
  }

  private closeOpenStrokeForUser(userId: string): void {
    const open = this.openStrokes.get(userId);
    if (!open) return;
    clearTimeout(open.idleTimer);
    this.openStrokes.delete(userId);

    const opRec = this.epochOps.find((o) => o.opId === open.opId && o.startSeq === open.startSeq);
    if (opRec) opRec.completed = true;

    const seq = this.nextSeq();
    const bytes = encodeServerFrame({
      type: FrameType.STROKE_END,
      seq,
      opId: open.opId,
    });
    this.appendEpochFrame(seq, bytes);
    this.broadcastBinary(bytes);
  }

  private abortOpenStroke(userId: string, open: OpenStrokeRecord, code: OpRejectCodeValue): void {
    this.closeOpenStrokeForUser(userId);
    this.tombstoneOp(userId, open.opId);
    const member = this.members.get(userId);
    if (member?.socket) {
      this.sendReject(member.socket, open.opId, code);
    }
  }

  private rejectValidFrame(
    userId: string,
    socket: RoomSocket,
    frame: ReturnType<typeof decodeClientFrame>,
    code: OpRejectCodeValue,
  ): void {
    if (frame.type === FrameType.STROKE_BATCH || frame.type === FrameType.STROKE_END) {
      const open = this.openStrokes.get(userId);
      if (open && open.opId === frame.opId) {
        this.abortOpenStroke(userId, open, code);
        return;
      }
      this.tombstoneOp(userId, frame.opId);
      this.sendReject(socket, frame.opId, code);
      return;
    }
    if (frame.type === FrameType.STROKE_START || frame.type === FrameType.FLOOD_FILL_SPANS) {
      this.tombstoneOp(userId, frame.opId);
      this.sendReject(socket, frame.opId, code);
      return;
    }
    if (frame.type === FrameType.UNDO_OP) {
      this.sendReject(socket, frame.targetOpId, code);
      return;
    }
    this.sendReject(socket, 0, code);
  }

  private sendReject(socket: RoomSocket, opId: number, code: OpRejectCodeValue): void {
    socket.sendBinary(encodeServerFrame({ type: FrameType.OP_REJECT, opId, code }));
  }

  private tombstoneOp(userId: string, opId: number): void {
    let set = this.tombstones.get(userId);
    if (!set) {
      set = new Set<number>();
      this.tombstones.set(userId, set);
    }
    if (set.size >= MAX_TOMBSTONES_PER_USER) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(opId);
  }

  private isTombstoned(userId: string, opId: number): boolean {
    return this.tombstones.get(userId)?.has(opId) ?? false;
  }

  private allocateSlot(userId: string): number | null {
    const existing = this.epochSlots.get(userId);
    if (existing !== undefined) return existing;
    if (this.nextSlot >= MAX_EPOCH_SLOTS) return null;
    const slot = this.nextSlot++;
    this.epochSlots.set(userId, slot);
    this.slotLastCounter.set(slot, 0);
    return slot;
  }

  private resetEpochSlots(): void {
    const prevSlots = new Map(this.epochSlots);
    this.epochSlots.clear();
    this.slotLastCounter.clear();
    this.nextSlot = 0;
    for (const member of this.members.values()) {
      const slot = this.allocateSlot(member.userId);
      if (member.socket && prevSlots.get(member.userId) !== slot) {
        this.sendJson(member.socket, { t: "slot", slot, nextCounter: 1 });
      }
    }
  }

  private handleCounterExhaustion(member: MemberRecord): void {
    if (this.nextSlot < MAX_EPOCH_SLOTS) {
      const newSlot = this.nextSlot++;
      this.epochSlots.set(member.userId, newSlot);
      this.slotLastCounter.set(newSlot, 0);
      if (member.socket) {
        this.sendJson(member.socket, { t: "slot", slot: newSlot, nextCounter: 1 });
      }
    } else {
      this.epochSlots.delete(member.userId);
      if (member.socket) {
        this.sendJson(member.socket, { t: "slot", slot: null, nextCounter: 1 });
      }
    }
  }

  private canAppendToEpochLog(nextFrameBytes: number): boolean {
    return (
      this.epochFrames.length < MAX_EPOCH_LOG_FRAMES &&
      this.epochLogBytes + nextFrameBytes <= MAX_EPOCH_LOG_BYTES
    );
  }

  private nextSeq(): number {
    if (this.seq >= 0xffffffff) {
      this.destroy();
      throw new Error("Room seq exhausted");
    }
    this.seq++;
    return this.seq;
  }

  private commitLoggedClientFrame(clientBytes: Uint8Array): number {
    const seq = this.nextSeq();
    const serverBytes = promoteClientFrameToServer(clientBytes, seq);
    this.appendEpochFrame(seq, serverBytes);
    this.broadcastBinary(serverBytes);
    return seq;
  }

  private appendEpochFrame(seq: number, bytes: Uint8Array): void {
    this.epochFrames.push({ seq, bytes });
    this.epochLogBytes += bytes.byteLength;
  }

  private broadcastBinary(bytes: Uint8Array): void {
    for (const member of this.members.values()) {
      const sock = member.socket;
      if (!sock) continue;
      if (member.desynced) continue;
      if (sock.bufferedAmount > MAX_PAYLOAD_BYTES) {
        member.desynced = true;
        this.ensureBackpressureWatcher();
        continue;
      }
      sock.sendBinary(bytes);
    }
  }

  private ensureBackpressureWatcher(): void {
    if (this.backpressureTimer) return;
    const timer = setInterval(() => {
      if (this.destroyed) return;
      let anyDesynced = false;
      for (const member of this.members.values()) {
        if (!member.desynced || !member.socket) continue;
        if (member.socket.bufferedAmount <= 16 * 1024) {
          member.desynced = false;
          this.sendHydrateBundle(member.socket);
        } else {
          anyDesynced = true;
        }
      }
      if (!anyDesynced && this.backpressureTimer) {
        clearInterval(this.backpressureTimer);
        this.backpressureTimer = null;
      }
    }, 100);
    this.ac.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    this.backpressureTimer = timer;
  }

  // ---------------------------------------------------------------------------
  // Spoiler-safe viewFor(player) & broadcasts (CLAUDE.md 3A, 3C)
  // ---------------------------------------------------------------------------

  viewFor(recipientUserId: string): RoomView {
    const isHost = recipientUserId === this.hostUserId;
    const hostMember = this.members.get(this.hostUserId);
    const members: PlayerSummary[] = Array.from(this.members.values()).map((m) => ({
      userId: m.userId,
      nickname: m.nickname,
      slot: this.epochSlots.get(m.userId) ?? null,
      score: m.score,
      solved: m.solved,
      isDrawer: this.scribble?.drawerUserId === m.userId,
      connected: m.connected,
    }));

    const pendingKnocks = isHost
      ? Array.from(this.pendingKnocks.values()).map((p) => ({
          userId: p.userId,
          nickname: p.nickname,
          requestedAtMs: p.requestedAtMs,
        }))
      : [];

    const sc = this.scribble;
    const isDrawer = sc !== null && sc.drawerUserId === recipientUserId;
    const canSeeSecretWord =
      sc !== null && sc.secretWord !== null && (isDrawer || this.mode === "SCRIBBLE_ROUND_END");

    return {
      roomId: this.roomId,
      mode: this.mode,
      hostUserId: this.hostUserId,
      hostDisconnected: !(hostMember?.connected ?? false),
      members,
      pendingKnocks,
      youtube: {
        videoId: this.ytVideoId,
        title: this.ytTitle,
        startedAtServerMs: this.ytStartedAtServerMs,
        pausedOffset: this.ytPausedOffset,
        isPlaying: this.ytIsPlaying,
        queue: this.ytQueue.map((q) => ({ ...q })),
      },
      scribble: sc
        ? {
            round: sc.round,
            maxRounds: sc.maxRounds,
            drawerUserId: sc.drawerUserId,
            endsAtServerMs: sc.endsAtServerMs,
            maskedWord: sc.secretWord ? buildMaskedWord(sc.secretWord, sc.revealedIndices) : "",
            wordLength: sc.secretWord ? Array.from(sc.secretWord).length : 0,
            secretWord: canSeeSecretWord ? sc.secretWord : null,
            wordChoices: this.mode === "SCRIBBLE_CHOOSING" && isDrawer ? sc.wordChoices : null,
            roundResults:
              this.mode === "SCRIBBLE_ROUND_END"
                ? Array.from(this.members.values()).map((m) => ({
                    userId: m.userId,
                    nickname: m.nickname,
                    delta: sc.roundDeltas.get(m.userId) ?? 0,
                    total: m.score,
                  }))
                : [],
          }
        : null,
    };
  }

  private broadcastRoomState(): void {
    for (const member of this.members.values()) {
      if (member.socket) {
        this.sendJson(member.socket, {
          t: "room_state",
          view: this.viewFor(member.userId),
        });
      }
    }
  }

  private sendRoomStateToHost(): void {
    const host = this.members.get(this.hostUserId);
    if (host?.socket) {
      this.sendJson(host.socket, {
        t: "room_state",
        view: this.viewFor(host.userId),
      });
    }
  }

  private broadcastSystemChat(text: string): void {
    this.broadcastToAdmitted({
      t: "chat_msg",
      id: this.nextMsgId(),
      channel: "system",
      text,
      ts: Date.now(),
    });
  }

  private broadcastToAdmitted(msg: ServerControlMessage): void {
    const json = JSON.stringify(msg);
    for (const member of this.members.values()) {
      member.socket?.sendText(json);
    }
  }

  private sendJson(socket: RoomSocket, msg: ServerControlMessage): void {
    socket.sendText(JSON.stringify(msg));
  }

  private nextMsgId(): string {
    this.msgCounter++;
    return `${this.roomId}-${this.msgCounter}`;
  }
}
