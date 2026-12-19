import * as v from "valibot";
import { AVATAR_COUNT, CANVAS_HEIGHT, CANVAS_WIDTH } from "./limits.js";

export const GAME_MODES = ["individual", "team", "steal", "race", "coop"] as const;
export type GameMode = (typeof GAME_MODES)[number];
export const WORD_LEVELS = ["easy", "medium", "hard"] as const;
export type WordLevel = (typeof WORD_LEVELS)[number];
export type TeamId = 0 | 1;

export type SocketState = "UNAUTH" | "PENDING" | "ADMITTED" | "KICKED";

export type RoomMode =
  | "HANGOUT_FREE"
  | "SCRIBBLE_LOBBY"
  | "SCRIBBLE_CHOOSING"
  | "SCRIBBLE_DRAWING"
  | "SCRIBBLE_ROUND_END";

const u16Schema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(0xffff));
const u32Schema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(0xffffffff));
const nonEmptyShortStr = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

export const KnockMessageSchema = v.strictObject({
  t: v.literal("knock"),
  protocol: u16Schema,
  nickname: nonEmptyShortStr(24),
  inviteCode: nonEmptyShortStr(64),
  avatar: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(AVATAR_COUNT - 1))),
});

export const ResumeMessageSchema = v.strictObject({
  t: v.literal("resume"),
  protocol: u16Schema,
  lastSeq: u32Schema,
});

export const PingMessageSchema = v.strictObject({
  t: v.literal("ping"),
  clientTimeMs: v.pipe(v.number(), v.finite(), v.minValue(0)),
});

export const ChatMessageSchema = v.strictObject({
  t: v.literal("chat"),
  text: nonEmptyShortStr(300),
});

export const GuessedChatMessageSchema = v.strictObject({
  t: v.literal("guessed_chat"),
  text: nonEmptyShortStr(300),
});

export const StickerMessageSchema = v.strictObject({
  t: v.literal("sticker"),
  stickerId: nonEmptyShortStr(32),
  x: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(CANVAS_WIDTH)),
  y: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(CANVAS_HEIGHT)),
});

export const NicknameMessageSchema = v.strictObject({
  t: v.literal("nickname"),
  nickname: nonEmptyShortStr(24),
});

export const YtAddMessageSchema = v.strictObject({
  t: v.literal("yt_add"),
  videoIdOrUrl: nonEmptyShortStr(200),
});

export const YtRemoveMessageSchema = v.strictObject({
  t: v.literal("yt_remove"),
  queueItemId: nonEmptyShortStr(64),
});

export const YtControlMessageSchema = v.strictObject({
  t: v.literal("yt_control"),
  action: v.picklist(["play", "pause", "seek", "next"]),
  offsetSec: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(86400))),
});

export const YtReportMessageSchema = v.strictObject({
  t: v.literal("yt_report"),
  event: v.picklist(["ready", "buffering", "ended", "error"]),
  videoId: nonEmptyShortStr(32),
  errorCode: v.optional(v.pipe(v.number(), v.integer())),
});

export const HostApproveMessageSchema = v.strictObject({
  t: v.literal("host_approve"),
  userId: nonEmptyShortStr(64),
});

export const HostRejectMessageSchema = v.strictObject({
  t: v.literal("host_reject"),
  userId: nonEmptyShortStr(64),
  deny: v.optional(v.boolean()),
});

export const HostKickMessageSchema = v.strictObject({
  t: v.literal("host_kick"),
  userId: nonEmptyShortStr(64),
  ban: v.optional(v.boolean()),
});

export const HostModeMessageSchema = v.strictObject({
  t: v.literal("host_mode"),
  mode: v.picklist(["HANGOUT_FREE", "SCRIBBLE"]),
});

export const HostScribbleStartMessageSchema = v.strictObject({
  t: v.literal("host_scribble_start"),
  rounds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10))),
  drawSeconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(20), v.maxValue(180))),
});

export const HostScribbleSkipMessageSchema = v.strictObject({
  t: v.literal("host_scribble_skip"),
});

export const ScribbleChooseWordMessageSchema = v.strictObject({
  t: v.literal("scribble_choose_word"),
  index: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2)),
});

export const HostGameSettingsMessageSchema = v.strictObject({
  t: v.literal("host_game_settings"),
  gameMode: v.optional(v.picklist(GAME_MODES)),
  level: v.optional(v.picklist(WORD_LEVELS)),
});

export const SetTeamMessageSchema = v.strictObject({
  t: v.literal("set_team"),
  team: v.picklist([0, 1]),
});

export const ClientControlMessageSchema = v.variant("t", [
  KnockMessageSchema,
  ResumeMessageSchema,
  PingMessageSchema,
  ChatMessageSchema,
  GuessedChatMessageSchema,
  StickerMessageSchema,
  NicknameMessageSchema,
  YtAddMessageSchema,
  YtRemoveMessageSchema,
  YtControlMessageSchema,
  YtReportMessageSchema,
  HostApproveMessageSchema,
  HostRejectMessageSchema,
  HostKickMessageSchema,
  HostModeMessageSchema,
  HostScribbleStartMessageSchema,
  HostScribbleSkipMessageSchema,
  ScribbleChooseWordMessageSchema,
  HostGameSettingsMessageSchema,
  SetTeamMessageSchema,
]);

export type ClientControlMessage = v.InferOutput<typeof ClientControlMessageSchema>;
export type ClientControlType = ClientControlMessage["t"];

export const CLIENT_ALLOW_LIST: Readonly<Record<SocketState, ReadonlySet<ClientControlType>>> = {
  UNAUTH: new Set<ClientControlType>(["knock", "resume"]),
  PENDING: new Set<ClientControlType>(["ping"]),
  ADMITTED: new Set<ClientControlType>([
    "ping",
    "chat",
    "guessed_chat",
    "sticker",
    "nickname",
    "yt_add",
    "yt_remove",
    "yt_control",
    "yt_report",
    "host_approve",
    "host_reject",
    "host_kick",
    "host_mode",
    "host_scribble_start",
    "host_scribble_skip",
    "scribble_choose_word",
    "host_game_settings",
    "set_team",
  ]),
  KICKED: new Set<ClientControlType>(),
};

export interface PlayerSummary {
  readonly userId: string;
  readonly nickname: string;
  readonly slot: number | null;
  readonly score: number;
  readonly solved: boolean;
  readonly isDrawer: boolean;
  readonly connected: boolean;
  readonly avatar: number;
  readonly team: TeamId;
}

export interface PendingKnockSummary {
  readonly userId: string;
  readonly nickname: string;
  readonly avatar: number;
  readonly requestedAtMs: number;
}

export interface QueueItemView {
  readonly id: string;
  readonly videoId: string;
  readonly title: string;
  readonly addedByUserId: string;
  readonly addedByNickname: string;
}

export interface YoutubeStateView {
  readonly videoId: string | null;
  readonly title: string | null;
  readonly startedAtServerMs: number;
  readonly pausedOffset: number;
  readonly isPlaying: boolean;
  readonly queue: readonly QueueItemView[];
}

export interface ScribbleView {
  readonly round: number;
  readonly maxRounds: number;
  readonly drawerUserId: string | null;
  readonly endsAtServerMs: number;
  readonly maskedWord: string;
  readonly wordLength: number;
  readonly secretWord: string | null;
  readonly wordChoices: readonly string[] | null;
  /** Everyone drawing this turn. Two in Drawing Race, otherwise one. */
  readonly artistUserIds: readonly string[];
  /** Guess or Steal only. */
  readonly stage: "guess" | "steal";
  readonly teamScores: readonly [number, number];
  readonly coopScore: number;
  readonly coopGoal: number;
  /** Final standings line, set once a game has finished. */
  readonly result: string | null;
  readonly roundResults: readonly {
    readonly userId: string;
    readonly nickname: string;
    readonly delta: number;
    readonly total: number;
  }[];
}

export interface RoomView {
  readonly roomId: string;
  readonly mode: RoomMode;
  readonly gameMode: GameMode;
  readonly level: WordLevel;
  readonly hostUserId: string;
  readonly hostDisconnected: boolean;
  readonly members: readonly PlayerSummary[];
  readonly pendingKnocks: readonly PendingKnockSummary[];
  readonly youtube: YoutubeStateView;
  readonly scribble: ScribbleView | null;
}

export type ServerControlMessage =
  | { readonly t: "unsupported"; readonly supported: readonly number[] }
  | {
      readonly t: "knock_ack";
      readonly protocol: number;
      readonly roomId: string;
      readonly userId: string;
    }
  | {
      readonly t: "admitted";
      readonly protocol: number;
      readonly roomId: string;
      readonly userId: string;
      readonly slot: number | null;
      readonly nextCounter: number;
      readonly snapshot: RoomView;
    }
  | {
      readonly t: "resume_ok";
      readonly protocol: number;
      readonly roomId: string;
      readonly userId: string;
      readonly slot: number | null;
      readonly nextCounter: number;
      readonly mode: "ops" | "bundle";
      readonly toSeq: number;
      readonly snapshot: RoomView;
    }
  | {
      readonly t: "slot";
      readonly slot: number | null;
      readonly nextCounter: number;
    }
  | {
      readonly t: "pong";
      readonly clientTimeMs: number;
      readonly serverTimeMs: number;
    }
  | {
      readonly t: "room_state";
      readonly view: RoomView;
    }
  | {
      readonly t: "chat_msg";
      readonly id: string;
      readonly channel: "public" | "guessed" | "system";
      readonly userId?: string;
      readonly nickname?: string;
      readonly text: string;
      readonly ts: number;
    }
  | {
      readonly t: "whisper";
      readonly text: string;
    }
  | {
      readonly t: "sticker_pop";
      readonly id: string;
      readonly userId: string;
      readonly nickname: string;
      readonly stickerId: string;
      readonly x: number;
      readonly y: number;
      readonly ts: number;
    }
  | {
      readonly t: "kicked";
      readonly reason: string;
      readonly banned: boolean;
    }
  | {
      readonly t: "error_notice";
      readonly code: string;
      readonly message: string;
    };

export const MAX_CONTROL_JSON_BYTES = 4096;

export type ParseControlResult =
  | { readonly ok: true; readonly msg: ClientControlMessage }
  | { readonly ok: false; readonly reason: "TOO_LARGE" | "INVALID_JSON" | "SCHEMA_ERROR" };

export function parseClientControlMessage(rawText: string): ParseControlResult {
  if (rawText.length > MAX_CONTROL_JSON_BYTES) {
    return { ok: false, reason: "TOO_LARGE" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "INVALID_JSON" };
  }
  const result = v.safeParse(ClientControlMessageSchema, parsed);
  if (!result.success) {
    return { ok: false, reason: "SCHEMA_ERROR" };
  }
  return { ok: true, msg: result.output };
}

export function isMessageAllowedInState(state: SocketState, type: ClientControlType): boolean {
  return CLIENT_ALLOW_LIST[state].has(type);
}
