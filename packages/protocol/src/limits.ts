/**
 * Protocol limits. Values mirror docs/PROTOCOL.md (draft 1) and DECISIONS D-002 / D-006.
 */
export const PROTOCOL_VERSION = 2;
/** Number of selectable player mascots. */
export const AVATAR_COUNT = 8;
export const CANVAS_WIDTH = 800;
export const CANVAS_HEIGHT = 600;
export const MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAX_FILL_SPANS = 8000;
export const MAX_STROKE_BATCH_BYTES = 8 * 1024;
export const MAX_STROKE_BATCH_POINTS = 512;
export const MIN_STROKE_WIDTH = 1;
export const MAX_STROKE_WIDTH = 64;
/** HYDRATE_BUNDLE chunk payload cap (PROTOCOL s6). */
export const MAX_HYDRATE_CHUNK_PAYLOAD_BYTES = 48 * 1024;
/** Per-stroke total point cap (PROTOCOL s13 #5, approved). */
export const MAX_STROKE_TOTAL_POINTS = 10_000;
/** Per-epoch replay log caps (PROTOCOL s13 #4, approved). */
export const MAX_EPOCH_LOG_FRAMES = 4096;
export const MAX_EPOCH_LOG_BYTES = 2 * 1024 * 1024;
/** Idle open-stroke timeout and client hydrate watchdog (PROTOCOL s6/s7). */
export const IDLE_STROKE_TIMEOUT_MS = 10_000;
export const HYDRATE_WATCHDOG_MS = 10_000;
/** Per-user tombstones retained within an epoch (PROTOCOL s5). */
export const MAX_TOMBSTONES_PER_USER = 64;
/** Maximum distinct user slots in one epoch (u8). */
export const MAX_EPOCH_SLOTS = 256;
