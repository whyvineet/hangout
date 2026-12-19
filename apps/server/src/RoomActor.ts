import {
  type ClientControlMessage,
  containsSpoiler,
  type GameMode,
  type TeamId,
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
  readonly hostAvatar?: number;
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
  avatar: number;
  team: TeamId;
  boardGen: number;
  score: number;
  solved: boolean;
  connected: boolean;
  desynced: boolean;
  socket: RoomSocket | null;
}

interface PendingRecord {
  readonly userId: string;
  nickname: string;
  readonly avatar: number;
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

class Board {
  seq = 0;
  epochClearSeq = 0;
  epochFrames: LoggedFrameEntry[] = [];
  epochLogBytes = 0;
  epochOps: LoggedOpRecord[] = [];
  epochSlots = new Map<string, number>();
  slotLastCounter = new Map<number, number>();
  nextSlot = 0;
  readonly openStrokes = new Map<string, OpenStrokeRecord>();
  readonly tombstones = new Map<string, Set<number>>();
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
  /** Each entry is the artists for one turn; the first one picks the word. */
  turnOrder: string[][];
  artists: string[];
  stage: "guess" | "steal";
  teamScores: [number, number];
  coopScore: number;
  coopGoal: number;
  result: string | null;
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

const TEAM_NAMES = ["Team Mint", "Team Pink"] as const;
const STEAL_GUESS_SECONDS = 45;
const STEAL_WINDOW_SECONDS = 15;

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
  private gameMode: GameMode = "individual";
  private readonly members = new Map<string, MemberRecord>();
  private readonly pendingKnocks = new Map<string, PendingRecord>();
  private readonly denySet = new Set<string>();
  private readonly sessionTokens = new Map<string, string>(); // tokenHash -> userId

  // Binary log & epoch state. There is one shared board, plus one private board per team
  // during a Drawing Race turn. `b` is the board the current synchronous operation targets.
  private readonly mainBoard = new Board();
  private raceBoards: readonly [Board, Board] | null = null;
  private b: Board = this.mainBoard;
  private boardGen = 0;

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
      avatar: opts.hostAvatar ?? 0,
      team: 0,
      boardGen: 0,
      score: 0,
      solved: false,
      connected: false,
      desynced: false,
      socket: null,
    });
    this.allocateSlot(opts.hostUserId);
  }

  private boardFor(member: MemberRecord): Board {
    return this.raceBoards ? this.raceBoards[member.team] : this.mainBoard;
  }

  private withBoard<T>(board: Board, fn: () => T): T {
    const prev = this.b;
    this.b = board;
    try {
      return fn();
    } finally {
      this.b = prev;
    }
  }

  /** Point every connected member at their current board and replace what they see. */
  private rehydrateAllMembers(): void {
    this.boardGen++;
    for (const member of this.members.values()) {
      const socket = member.socket;
      if (!socket) continue;
      member.desynced = false;
      member.boardGen = this.boardGen;
      this.withBoard(this.boardFor(member), () => {
        const slot = this.allocateSlot(member.userId);
        const nextCounter = slot === null ? 1 : (this.b.slotLastCounter.get(slot) ?? 0) + 1;
        this.sendJson(socket, { t: "slot", slot, nextCounter });
        this.sendHydrateBundle(socket);
      });
    }
  }

  private leaveRaceBoards(): void {
    if (!this.raceBoards) return;
    for (const board of this.raceBoards) {
      for (const stroke of board.openStrokes.values()) clearTimeout(stroke.idleTimer);
      board.openStrokes.clear();
    }
    this.raceBoards = null;
    this.performClearEpoch();
    this.rehydrateAllMembers();
  }

  private isArtist(userId: string): boolean {
    return this.scribble?.artists.includes(userId) ?? false;
  }

  private smallerTeam(): TeamId {
    let n = 0;
    for (const m of this.members.values()) n += m.team === 0 ? 1 : -1;
    return n > 0 ? 1 : 0;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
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
    for (const board of [this.mainBoard, ...(this.raceBoards ?? [])]) {
      for (const stroke of board.openStrokes.values()) {
        clearTimeout(stroke.idleTimer);
      }
      board.openStrokes.clear();
    }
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

  private canEnterRoom(userId: string, socket: RoomSocket, protocol: number): boolean {
    if (this.destroyed) {
      socket.close(1001, "Room closed");
      return false;
    }
    if (protocol !== PROTOCOL_VERSION) {
      this.sendJson(socket, { t: "unsupported", supported: [PROTOCOL_VERSION] });
      socket.close(4400, "Unsupported protocol");
      return false;
    }
    if (this.denySet.has(userId)) {
      this.sendJson(socket, {
        t: "kicked",
        reason: "You are banned from this room.",
        banned: true,
      });
      socket.close(4403, "Banned");
      return false;
    }
    return true;
  }

  handleKnock(
    userId: string,
    socket: RoomSocket,
    protocol: number,
    nickname: string,
    inviteCode: string,
    avatar = 0,
  ): "PENDING" | "ADMITTED" | "REJECTED" {
    if (!this.canEnterRoom(userId, socket, protocol)) {
      return "REJECTED";
    }

    // Already an admitted member (host or reconnecting member)
    const existing = this.members.get(userId);
    if (existing) {
      existing.nickname = nickname;
      existing.avatar = avatar;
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
      avatar,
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
    if (!this.canEnterRoom(userId, socket, protocol)) {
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
    this.withBoard(this.boardFor(member), () => this.closeOpenStrokeForUser(userId));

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
      this.withBoard(this.boardFor(member), () => this.closeOpenStrokeForUser(member.userId));
      staleSocket.close(4000, "Replaced by new connection");
    }

    member.socket = socket;
    member.connected = true;
    member.desynced = false;

    if (member.userId === this.hostUserId && this.hostGraceTimer) {
      clearTimeout(this.hostGraceTimer);
      this.hostGraceTimer = null;
    }

    const sameBoard = member.boardGen === this.boardGen;
    member.boardGen = this.boardGen;
    this.withBoard(this.boardFor(member), () =>
      this.sendAdmission(member, socket, isAdmit, sameBoard ? lastSeq : 0),
    );
    this.broadcastRoomState();
  }

  private sendAdmission(
    member: MemberRecord,
    socket: RoomSocket,
    isAdmit: boolean,
    lastSeq: number,
  ): void {
    const slot = this.allocateSlot(member.userId);
    const nextCounter = slot === null ? 1 : (this.b.slotLastCounter.get(slot) ?? 0) + 1;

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
        lastSeq <= this.b.seq &&
        (this.b.epochClearSeq === 0
          ? this.b.epochFrames.length === 0 || lastSeq >= this.b.epochFrames[0]!.seq - 1
          : lastSeq >= this.b.epochClearSeq - 1);

      if (canReplayOps) {
        this.sendJson(socket, {
          t: "resume_ok",
          protocol: PROTOCOL_VERSION,
          roomId: this.roomId,
          userId: member.userId,
          slot,
          nextCounter,
          mode: "ops",
          toSeq: this.b.seq,
          snapshot,
        });
        for (const entry of this.b.epochFrames) {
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
          toSeq: this.b.seq,
          snapshot,
        });
        this.sendHydrateBundle(socket);
      }
    }
  }

  private sendHydrateBundle(socket: RoomSocket): void {
    const chunks = packHydrateBundles(
      this.b.epochFrames.map((f) => f.bytes),
      this.b.seq,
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
      case "host_game_settings":
        this.handleHostGameSettings(member, msg.gameMode);
        return;
      case "set_team":
        this.handleSetTeam(member, msg.team);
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
    if (this.isArtist(userId)) return true;
    const member = this.members.get(userId);
    return member?.solved ?? false;
  }

  private handleChat(member: MemberRecord, text: string): void {
    if (!this.chatLimiter.consume(member.userId)) {
      this.whisper(member, "You are chatting too fast.");
      return;
    }

    const sc = this.scribble;
    if (sc && (this.mode === "SCRIBBLE_DRAWING" || this.mode === "SCRIBBLE_CHOOSING")) {
      if (this.isArtist(member.userId)) {
        this.whisper(member, "Artists can't send public chat during a turn.");
        return;
      }
      if (member.solved) {
        this.whisper(member, "Use Solvers chat after guessing the word.");
        return;
      }

      if (this.mode === "SCRIBBLE_DRAWING" && sc.secretWord) {
        if (this.gameMode === "steal") {
          // Blocked before the word is checked, so the reply can't be used to test a guess.
          const onArtistTeam = member.team === this.artistTeam();
          if (sc.stage === "guess" && !onArtistTeam) {
            this.whisper(member, "The other team is guessing. You can steal if they miss.");
            return;
          }
          if (sc.stage === "steal" && onArtistTeam) {
            this.whisper(member, "Your team's time is up. The other team is trying to steal.");
            return;
          }
        }

        const secret = sc.secretWord;
        if (solveGuess(text, secret)) {
          // Correct guess! NEVER echo raw text (CLAUDE.md 3C).
          this.handleCorrectGuess(member, sc);
          return;
        }
        if (isCloseGuess(text, secret)) {
          this.whisper(member, `"${text}" is close!`);
          return;
        }
        if (containsSpoiler(text, secret)) {
          this.whisper(member, "Message hidden: contains the secret word.");
          return;
        }
      }
    }

    const msg: ServerControlMessage = {
      t: "chat_msg",
      id: this.nextMsgId(),
      channel: "public",
      userId: member.userId,
      nickname: member.nickname,
      text,
      ts: Date.now(),
    };
    this.broadcastPlayEvent(member.team, msg);
  }

  private whisper(member: MemberRecord, text: string): void {
    if (member.socket) this.sendJson(member.socket, { t: "whisper", text });
  }

  private sendError(member: MemberRecord, code: string, message: string): void {
    if (member.socket) this.sendJson(member.socket, { t: "error_notice", code, message });
  }

  private broadcastPlayEvent(team: TeamId, msg: ServerControlMessage): void {
    if (this.gameMode === "race" && this.mode === "SCRIBBLE_DRAWING") {
      this.broadcastToTeam(team, msg);
    } else {
      this.broadcastToAdmitted(msg);
    }
  }

  private broadcastToTeam(team: TeamId, msg: ServerControlMessage): void {
    for (const m of this.members.values()) {
      if (m.socket && m.team === team) this.sendJson(m.socket, msg);
    }
  }

  private artistTeam(): TeamId | null {
    const id = this.scribble?.drawerUserId;
    return (id ? this.members.get(id)?.team : undefined) ?? null;
  }

  private handleCorrectGuess(member: MemberRecord, sc: ScribbleInternalState): void {
    if (sc.closing) return;
    member.solved = true;
    sc.solveOrder++;

    const award = (m: MemberRecord, points: number) => {
      m.score += points;
      sc.roundDeltas.set(m.userId, (sc.roundDeltas.get(m.userId) ?? 0) + points);
    };
    const remainingRatio = Math.min(
      1,
      Math.max(0.1, (sc.endsAtServerMs - Date.now()) / (this.turnSeconds(sc) * 1000)),
    );
    const speedPoints = Math.round(
      100 + 200 * remainingRatio + Math.max(0, 50 - sc.solveOrder * 10),
    );

    let endsTurn = false;
    switch (this.gameMode) {
      case "individual":
      case "coop": {
        award(member, speedPoints);
        const drawer = sc.drawerUserId ? this.members.get(sc.drawerUserId) : undefined;
        if (drawer) award(drawer, 40);
        if (this.gameMode === "coop") sc.coopScore += speedPoints + (drawer ? 40 : 0);
        break;
      }
      case "team":
        // Team averages and the drawing bonus are settled when the turn ends.
        award(member, speedPoints);
        break;
      case "steal": {
        const points = sc.stage === "steal" ? 150 : speedPoints;
        award(member, points);
        sc.teamScores[member.team] += points;
        const drawer = sc.drawerUserId ? this.members.get(sc.drawerUserId) : undefined;
        if (drawer && sc.stage === "guess") {
          award(drawer, 40);
          sc.teamScores[drawer.team] += 40;
        }
        endsTurn = true;
        break;
      }
      case "race": {
        award(member, 300);
        sc.teamScores[member.team] += 300;
        for (const id of sc.artists) {
          const artist = this.members.get(id);
          if (artist && artist.team === member.team) {
            award(artist, 100);
            sc.teamScores[member.team] += 100;
          }
        }
        endsTurn = true;
        break;
      }
    }

    this.broadcastSystemChat(`${member.nickname} guessed the word!`);
    this.broadcastRoomState();

    if (endsTurn || this.allGuessersSolved()) {
      sc.closing = true;
      setImmediate(() => {
        if (!this.destroyed) this.finalizeRound("all_solved");
      });
    }
  }

  private turnSeconds(sc: ScribbleInternalState): number {
    if (this.gameMode !== "steal") return sc.drawSeconds;
    return sc.stage === "steal" ? STEAL_WINDOW_SECONDS : STEAL_GUESS_SECONDS;
  }

  private handleGuessedChat(member: MemberRecord, text: string): void {
    if (!this.chatLimiter.consume(member.userId)) return;
    const isAllowed =
      this.scribble &&
      (this.mode === "SCRIBBLE_DRAWING" || this.mode === "SCRIBBLE_ROUND_END") &&
      (this.isArtist(member.userId) || member.solved);
    if (!isAllowed) {
      this.whisper(member, "Guessed Chat is only for the drawer and solved players.");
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
      if (recipient.socket && (this.isArtist(recipient.userId) || recipient.solved)) {
        this.sendJson(recipient.socket, msg);
      }
    }
  }

  private handleSticker(member: MemberRecord, stickerId: string, x: number, y: number): void {
    if (this.isMuzzledInActiveRound(member.userId)) {
      this.whisper(
        member,
        "Stickers are disabled for the drawer and solved players during a round.",
      );
      return;
    }
    const msg: ServerControlMessage = {
      t: "sticker_pop",
      id: this.nextMsgId(),
      userId: member.userId,
      nickname: member.nickname,
      stickerId,
      x,
      y,
      ts: Date.now(),
    };
    this.broadcastPlayEvent(member.team, msg);
  }

  private handleNickname(member: MemberRecord, nickname: string): void {
    if (this.isMuzzledInActiveRound(member.userId)) {
      this.whisper(
        member,
        "Nickname changes are blocked during an active round after solving/drawing.",
      );
      return;
    }
    member.nickname = nickname;
    this.broadcastRoomState();
  }

  // ---------------------------------------------------------------------------
  // YouTube queue & sync
  // ---------------------------------------------------------------------------

  private async handleYtAdd(member: MemberRecord, videoIdOrUrl: string): Promise<void> {
    // The player only exists in the hangout zone, so there is nothing to queue for in games.
    if (this.mode !== "HANGOUT_FREE") {
      this.whisper(member, "Videos are only available in Hangout mode.");
      return;
    }
    if (this.isMuzzledInActiveRound(member.userId)) {
      this.whisper(
        member,
        "Queue adds are disabled for the drawer and solved players during a round.",
      );
      return;
    }
    const videoId = extractYouTubeVideoId(videoIdOrUrl);
    if (!videoId) {
      this.sendError(member, "INVALID_YOUTUBE_URL", "Could not parse a valid YouTube video ID.");
      return;
    }
    if (this.ytQueue.length >= MAX_QUEUE_LENGTH) {
      this.sendError(member, "QUEUE_FULL", "The YouTube queue is full.");
      return;
    }

    const result = await this.videoVerifier.verify(videoId);
    if (this.destroyed || !this.members.has(member.userId)) return;
    // The host may have started a game while the video was being verified.
    if (this.mode !== "HANGOUT_FREE") return;

    if (!result.ok) {
      this.sendError(member, "VIDEO_REJECTED", result.reason);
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
    if (this.mode !== "HANGOUT_FREE") return;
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
    if (this.mode !== "HANGOUT_FREE") return;
    const now = Date.now();
    if (action === "play") {
      if (!this.ytVideoId) {
        this.advanceQueue();
      } else if (!this.ytIsPlaying) {
        this.ytStartedAtServerMs = now - this.ytPausedOffset * 1000;
        this.ytIsPlaying = true;
      }
    } else if (action === "pause") {
      this.pauseYoutube();
    } else if (action === "seek") {
      const target = Math.max(0, offsetSec ?? 0);
      this.ytPausedOffset = target;
      this.ytStartedAtServerMs = now - target * 1000;
    } else if (action === "next") {
      this.advanceQueue();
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

  /** Freezes the shared video clock at its current position. No-op when already paused. */
  private pauseYoutube(): void {
    if (!this.ytIsPlaying) return;
    this.ytPausedOffset = Math.max(0, (Date.now() - this.ytStartedAtServerMs) / 1000);
    this.ytIsPlaying = false;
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
      avatar: pending.avatar,
      team: this.smallerTeam(),
      boardGen: this.boardGen,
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

    this.withBoard(this.boardFor(target), () => this.closeOpenStrokeForUser(targetUserId));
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

    if (this.isArtist(targetUserId) && this.mode === "SCRIBBLE_DRAWING") {
      this.finalizeRound("drawer_left");
    } else {
      this.broadcastRoomState();
    }
  }

  private initScribbleState(): ScribbleInternalState {
    for (const m of this.members.values()) {
      m.solved = false;
      m.score = 0;
    }
    const sc: ScribbleInternalState = {
      round: 0,
      maxRounds: 3,
      drawSeconds: 80,
      turnOrder: [],
      artists: [],
      stage: "guess",
      teamScores: [0, 0],
      coopScore: 0,
      coopGoal: 0,
      result: null,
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
    this.scribble = sc;
    return sc;
  }

  private handleHostMode(actor: MemberRecord, mode: "HANGOUT_FREE" | "SCRIBBLE"): void {
    if (actor.userId !== this.hostUserId) return;
    this.clearScribbleTimers();
    if (this.raceBoards) this.leaveRaceBoards();
    else this.performClearEpoch();

    if (mode === "HANGOUT_FREE") {
      this.mode = "HANGOUT_FREE";
      this.scribble = null;
      for (const m of this.members.values()) {
        m.solved = false;
      }
      this.broadcastSystemChat("Switched to Hangout mode.");
    } else {
      // Nobody has a player in games, so stop the shared clock; the host resumes it in Hangout mode.
      this.pauseYoutube();
      this.mode = "SCRIBBLE_LOBBY";
      this.initScribbleState();
      this.broadcastSystemChat("Switched to game mode.");
    }
    this.broadcastRoomState();
  }

  private handleHostGameSettings(actor: MemberRecord, gameMode: GameMode): void {
    if (actor.userId !== this.hostUserId) return;
    if (this.mode !== "HANGOUT_FREE" && this.mode !== "SCRIBBLE_LOBBY") return;
    this.gameMode = gameMode;
    if (this.scribble) this.scribble.result = null;
    this.broadcastRoomState();
  }

  private handleSetTeam(member: MemberRecord, team: TeamId): void {
    // Teams are locked once a game is running: scoring and private boards depend on them.
    if (this.mode !== "HANGOUT_FREE" && this.mode !== "SCRIBBLE_LOBBY") return;
    member.team = team;
    this.broadcastRoomState();
  }

  private buildTurnOrder(): string[][] {
    const ids = Array.from(this.members.values());
    if (this.gameMode === "individual" || this.gameMode === "coop") {
      return ids.map((m) => [m.userId]);
    }
    const teams = [0, 1].map((t) => ids.filter((m) => m.team === t).map((m) => m.userId));
    const [mint = [], pink = []] = teams;
    const order: string[][] = [];
    const longest = Math.max(mint.length, pink.length);
    for (let k = 0; k < longest; k++) {
      if (this.gameMode === "race") {
        const pair = [mint[k % mint.length], pink[k % pink.length]].filter(
          (id): id is string => id !== undefined,
        );
        order.push(k % 2 === 0 ? pair : pair.reverse());
      } else {
        for (const id of [mint[k], pink[k]]) if (id !== undefined) order.push([id]);
      }
    }
    return order;
  }

  private handleHostScribbleStart(
    actor: MemberRecord,
    rounds?: number,
    drawSeconds?: number,
  ): void {
    if (actor.userId !== this.hostUserId) return;
    const usesTeams =
      this.gameMode === "team" || this.gameMode === "steal" || this.gameMode === "race";
    if (usesTeams) {
      const mint = Array.from(this.members.values()).filter((m) => m.team === 0).length;
      if (mint < 2 || this.members.size - mint < 2) {
        this.sendError(actor, "NEED_PLAYERS", "Team modes need at least 2 players on each team.");
        return;
      }
    }
    if (this.members.size < 2) {
      this.sendError(actor, "NEED_PLAYERS", "Need at least 2 admitted players to start Scribble.");
      return;
    }

    const sc = this.scribble ?? this.initScribbleState();
    sc.maxRounds = rounds ?? 3;
    sc.drawSeconds = drawSeconds ?? 80;
    sc.round = 1;
    sc.turnOrder = this.buildTurnOrder();
    sc.turnCursor = 0;
    sc.teamScores = [0, 0];
    sc.coopScore = 0;
    sc.coopGoal = this.members.size * sc.maxRounds * 250;
    sc.result = null;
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
    if (this.raceBoards) this.leaveRaceBoards();
    else this.performClearEpoch();

    for (const m of this.members.values()) {
      m.solved = false;
    }

    // Advance cursor to the next turn whose artists are all still here
    const playable = (turn: string[] | undefined) =>
      turn !== undefined && turn.every((id) => this.members.has(id));
    while (sc.turnCursor < sc.turnOrder.length && !playable(sc.turnOrder[sc.turnCursor])) {
      sc.turnCursor++;
    }
    if (sc.turnCursor >= sc.turnOrder.length) {
      if (sc.round >= sc.maxRounds) {
        this.mode = "SCRIBBLE_LOBBY";
        sc.drawerUserId = null;
        sc.artists = [];
        sc.secretWord = null;
        sc.wordChoices = null;
        sc.endsAtServerMs = 0;
        sc.result = this.describeResult(sc);
        this.broadcastSystemChat(`Game finished! ${sc.result}`);
        this.broadcastRoomState();
        return;
      }
      sc.round++;
      sc.turnOrder = this.buildTurnOrder();
      sc.turnCursor = 0;
    }

    const artists = sc.turnOrder[sc.turnCursor] ?? [];
    const drawerId = artists[0] ?? null;
    sc.turnCursor++;
    if (!drawerId || !this.members.has(drawerId)) {
      this.mode = "SCRIBBLE_LOBBY";
      this.broadcastRoomState();
      return;
    }

    sc.drawerUserId = drawerId;
    sc.artists = [...artists];
    sc.stage = "guess";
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

  private describeResult(sc: ScribbleInternalState): string {
    if (this.gameMode === "coop") {
      return sc.coopScore >= sc.coopGoal
        ? `You reached the goal with ${sc.coopScore} points.`
        : `You scored ${sc.coopScore} of the ${sc.coopGoal} point goal.`;
    }
    if (this.gameMode === "individual") {
      const members = Array.from(this.members.values());
      const best = Math.max(0, ...members.map((m) => m.score));
      if (best === 0) return "Nobody scored this time.";
      const winners = members.filter((m) => m.score === best).map((m) => m.nickname);
      return winners.length === 1
        ? `${winners[0]} wins with ${best} points.`
        : `${winners.join(" and ")} tie at ${best} points.`;
    }
    const [mint, pink] = sc.teamScores;
    if (mint === pink) return `It's a tie at ${mint} points.`;
    const winner = mint > pink ? 0 : 1;
    return `${TEAM_NAMES[winner]} wins, ${Math.max(mint, pink)} to ${Math.min(mint, pink)}.`;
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
    sc.stage = "guess";
    const drawMs =
      (this.gameMode === "steal" ? STEAL_GUESS_SECONDS + STEAL_WINDOW_SECONDS : sc.drawSeconds) *
      1000;
    sc.endsAtServerMs = Date.now() + this.turnSeconds(sc) * 1000;
    if (this.gameMode === "race") {
      this.raceBoards = [new Board(), new Board()];
      this.rehydrateAllMembers();
    }
    if (this.gameMode === "steal") {
      sc.hintTimers.push(
        this.setManagedTimeout(() => {
          if (this.mode !== "SCRIBBLE_DRAWING" || !this.scribble || this.scribble.closing) return;
          this.scribble.stage = "steal";
          this.scribble.endsAtServerMs = Date.now() + STEAL_WINDOW_SECONDS * 1000;
          this.broadcastSystemChat("Time to steal! The other team has 15 seconds.");
          this.broadcastRoomState();
        }, STEAL_GUESS_SECONDS * 1000),
      );
    }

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
    if (this.gameMode === "team" && this.mode === "SCRIBBLE_DRAWING") this.settleTeamTurn(sc);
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

  private settleTeamTurn(sc: ScribbleInternalState): void {
    const guessers = Array.from(this.members.values()).filter(
      (m) => !this.isArtist(m.userId) && (m.connected || m.solved),
    );
    for (const team of [0, 1] as const) {
      const mine = guessers.filter((m) => m.team === team);
      if (mine.length === 0) continue;
      const total = mine.reduce((sum, m) => sum + (sc.roundDeltas.get(m.userId) ?? 0), 0);
      sc.teamScores[team] += Math.round(total / mine.length);
    }
    const artist = sc.drawerUserId ? this.members.get(sc.drawerUserId) : undefined;
    if (artist && guessers.length > 0) {
      const solved = guessers.filter((m) => m.solved).length;
      const bonus = Math.round((100 * solved) / guessers.length);
      artist.score += bonus;
      sc.roundDeltas.set(artist.userId, bonus);
      sc.teamScores[artist.team] += bonus;
    }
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
    return this.withBoard(this.boardFor(member), () => this.processBinary(member, bytes));
  }

  private processBinary(member: MemberRecord, bytes: Uint8Array): boolean {
    const userId = member.userId;
    if (!member.socket) return true;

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
        const open = this.b.openStrokes.get(userId);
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
      const isDrawer = this.isArtist(userId);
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
        const currentSlot = this.b.epochSlots.get(userId);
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
        const lastCounter = this.b.slotLastCounter.get(currentSlot) ?? 0;
        if (counter <= lastCounter) {
          this.rejectValidFrame(userId, member.socket, frame, OpRejectCode.COUNTER_NOT_INCREASING);
          return true;
        }
        if (this.b.openStrokes.has(userId)) {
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
        this.b.slotLastCounter.set(currentSlot, counter);
        const loggedSeq = this.commitLoggedClientFrame(bytes);

        if (frame.type === FrameType.STROKE_START) {
          this.b.openStrokes.set(userId, {
            opId: frame.opId,
            startSeq: loggedSeq,
            pointCount: 1,
            idleTimer: this.scheduleIdleStrokeClose(userId),
          });
          this.b.epochOps.push({
            opId: frame.opId,
            startSeq: loggedSeq,
            userId,
            kind: "stroke",
            completed: false,
            undone: false,
          });
        } else {
          this.b.epochOps.push({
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
        const open = this.validateOpenStrokeFrame(member, frame, bytes.byteLength + 4);
        if (!open) return true;
        if (open.pointCount + frame.points.length > MAX_STROKE_TOTAL_POINTS) {
          this.abortOpenStroke(userId, open, OpRejectCode.LIMIT_EXCEEDED);
          return true;
        }
        clearTimeout(open.idleTimer);
        open.idleTimer = this.scheduleIdleStrokeClose(userId);
        open.pointCount += frame.points.length;
        this.commitLoggedClientFrame(bytes);
        return true;
      }

      case FrameType.STROKE_END: {
        const open = this.validateOpenStrokeFrame(member, frame, bytes.byteLength + 4);
        if (!open) return true;
        clearTimeout(open.idleTimer);
        this.b.openStrokes.delete(userId);
        this.markOpenStrokeCompleted(open);
        this.commitLoggedClientFrame(bytes);
        return true;
      }

      case FrameType.UNDO_OP: {
        const tail = this.findUndoTail();
        const opById = this.b.epochOps.find((o) => o.opId === frame.targetOpId && !o.undone);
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

  private scheduleIdleStrokeClose(userId: string): NodeJS.Timeout {
    const board = this.b;
    return this.setManagedTimeout(() => {
      this.withBoard(board, () => this.closeOpenStrokeForUser(userId));
    }, this.idleStrokeTimeoutMs);
  }

  private validateOpenStrokeFrame(
    member: MemberRecord,
    frame: Extract<ReturnType<typeof decodeClientFrame>, { opId: number }>,
    nextFrameBytes: number,
  ): OpenStrokeRecord | null {
    const currentSlot = this.b.epochSlots.get(member.userId);
    if (currentSlot !== undefined && opIdSlot(frame.opId) !== currentSlot) {
      this.rejectValidFrame(member.userId, member.socket!, frame, OpRejectCode.SLOT_MISMATCH);
      return null;
    }
    const open = this.b.openStrokes.get(member.userId);
    if (!open || open.opId !== frame.opId) {
      this.rejectValidFrame(member.userId, member.socket!, frame, OpRejectCode.UNKNOWN_OP);
      return null;
    }
    if (!this.canAppendToEpochLog(nextFrameBytes)) {
      this.abortOpenStroke(member.userId, open, OpRejectCode.LIMIT_EXCEEDED);
      return null;
    }
    return open;
  }

  private markOpenStrokeCompleted(open: OpenStrokeRecord): void {
    const opRec = this.b.epochOps.find((o) => o.opId === open.opId && o.startSeq === open.startSeq);
    if (opRec) opRec.completed = true;
  }

  private findUndoTail(): LoggedOpRecord | null {
    const artists = this.mode === "SCRIBBLE_DRAWING" ? this.scribble?.artists : null;
    for (let i = this.b.epochOps.length - 1; i >= 0; i--) {
      const op = this.b.epochOps[i]!;
      if (op.undone) continue;
      if (artists && !artists.includes(op.userId)) continue;
      return op;
    }
    return null;
  }

  private performClearEpoch(): void {
    // 1. Log synthetic STROKE_END for every open stroke in the room (PROTOCOL s7)
    for (const userId of Array.from(this.b.openStrokes.keys())) {
      this.closeOpenStrokeForUser(userId);
    }

    // 2. Log CLEAR_CANVAS
    const clearSeq = this.nextSeq();
    const clearBytes = encodeServerFrame({ type: FrameType.CLEAR_CANVAS, seq: clearSeq });

    // 3. Discard earlier replay log, keep CLEAR_CANVAS as start of new epoch
    this.b.epochClearSeq = clearSeq;
    this.b.epochFrames = [{ seq: clearSeq, bytes: clearBytes }];
    this.b.epochLogBytes = clearBytes.byteLength;
    this.b.epochOps = [];
    this.b.tombstones.clear();

    // 4. Reset counters & release departed slots (P-8)
    this.resetEpochSlots();

    this.broadcastBinary(clearBytes);
  }

  private closeOpenStrokeForUser(userId: string): void {
    const open = this.b.openStrokes.get(userId);
    if (!open) return;
    clearTimeout(open.idleTimer);
    this.b.openStrokes.delete(userId);
    this.markOpenStrokeCompleted(open);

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
      const open = this.b.openStrokes.get(userId);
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
    let set = this.b.tombstones.get(userId);
    if (!set) {
      set = new Set<number>();
      this.b.tombstones.set(userId, set);
    }
    if (set.size >= MAX_TOMBSTONES_PER_USER) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(opId);
  }

  private isTombstoned(userId: string, opId: number): boolean {
    return this.b.tombstones.get(userId)?.has(opId) ?? false;
  }

  private allocateSlot(userId: string): number | null {
    const existing = this.b.epochSlots.get(userId);
    if (existing !== undefined) return existing;
    if (this.b.nextSlot >= MAX_EPOCH_SLOTS) return null;
    const slot = this.b.nextSlot++;
    this.b.epochSlots.set(userId, slot);
    this.b.slotLastCounter.set(slot, 0);
    return slot;
  }

  private resetEpochSlots(): void {
    const prevSlots = new Map(this.b.epochSlots);
    this.b.epochSlots.clear();
    this.b.slotLastCounter.clear();
    this.b.nextSlot = 0;
    for (const member of this.members.values()) {
      if (this.boardFor(member) !== this.b) continue;
      const slot = this.allocateSlot(member.userId);
      if (member.socket && prevSlots.get(member.userId) !== slot) {
        this.sendJson(member.socket, { t: "slot", slot, nextCounter: 1 });
      }
    }
  }

  private handleCounterExhaustion(member: MemberRecord): void {
    if (this.b.nextSlot < MAX_EPOCH_SLOTS) {
      const newSlot = this.b.nextSlot++;
      this.b.epochSlots.set(member.userId, newSlot);
      this.b.slotLastCounter.set(newSlot, 0);
      if (member.socket) {
        this.sendJson(member.socket, { t: "slot", slot: newSlot, nextCounter: 1 });
      }
    } else {
      this.b.epochSlots.delete(member.userId);
      if (member.socket) {
        this.sendJson(member.socket, { t: "slot", slot: null, nextCounter: 1 });
      }
    }
  }

  private canAppendToEpochLog(nextFrameBytes: number): boolean {
    return (
      this.b.epochFrames.length < MAX_EPOCH_LOG_FRAMES &&
      this.b.epochLogBytes + nextFrameBytes <= MAX_EPOCH_LOG_BYTES
    );
  }

  private nextSeq(): number {
    if (this.b.seq >= 0xffffffff) {
      this.destroy();
      throw new Error("Room seq exhausted");
    }
    this.b.seq++;
    return this.b.seq;
  }

  private commitLoggedClientFrame(clientBytes: Uint8Array): number {
    const seq = this.nextSeq();
    const serverBytes = promoteClientFrameToServer(clientBytes, seq);
    this.appendEpochFrame(seq, serverBytes);
    this.broadcastBinary(serverBytes);
    return seq;
  }

  private appendEpochFrame(seq: number, bytes: Uint8Array): void {
    this.b.epochFrames.push({ seq, bytes });
    this.b.epochLogBytes += bytes.byteLength;
  }

  private broadcastBinary(bytes: Uint8Array): void {
    for (const member of this.members.values()) {
      const sock = member.socket;
      if (!sock) continue;
      if (this.boardFor(member) !== this.b) continue;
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
          const socket = member.socket;
          this.withBoard(this.boardFor(member), () => this.sendHydrateBundle(socket));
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
      slot: this.b.epochSlots.get(m.userId) ?? null,
      score: m.score,
      solved: m.solved,
      isDrawer: this.isArtist(m.userId),
      connected: m.connected,
      avatar: m.avatar,
      team: m.team,
    }));

    const pendingKnocks = isHost
      ? Array.from(this.pendingKnocks.values()).map((p) => ({
          userId: p.userId,
          nickname: p.nickname,
          avatar: p.avatar,
          requestedAtMs: p.requestedAtMs,
        }))
      : [];

    const sc = this.scribble;
    const isDrawer = sc !== null && sc.artists.includes(recipientUserId);
    const canSeeSecretWord =
      sc !== null && sc.secretWord !== null && (isDrawer || this.mode === "SCRIBBLE_ROUND_END");

    return {
      roomId: this.roomId,
      mode: this.mode,
      gameMode: this.gameMode,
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
            wordChoices:
              this.mode === "SCRIBBLE_CHOOSING" && sc.drawerUserId === recipientUserId
                ? sc.wordChoices
                : null,
            artistUserIds: [...sc.artists],
            stage: sc.stage,
            teamScores: [sc.teamScores[0], sc.teamScores[1]],
            coopScore: sc.coopScore,
            coopGoal: sc.coopGoal,
            result: sc.result,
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
