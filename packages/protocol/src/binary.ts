import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  MAX_FILL_SPANS,
  MAX_HYDRATE_CHUNK_PAYLOAD_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_STROKE_BATCH_BYTES,
  MAX_STROKE_BATCH_POINTS,
  MAX_STROKE_WIDTH,
  MIN_STROKE_WIDTH,
} from "./limits.js";

export const FrameType = {
  STROKE_START: 0x01,
  STROKE_BATCH: 0x02,
  STROKE_END: 0x03,
  FLOOD_FILL_SPANS: 0x04,
  UNDO_OP: 0x05,
  CLEAR_CANVAS: 0x06,
  HYDRATE_BUNDLE: 0x07,
  OP_REJECT: 0x08,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export const OpRejectCode = {
  RATE_LIMITED: 0x01,
  OUT_OF_BOUNDS: 0x02,
  BAD_STATE: 0x03,
  NOT_TAIL: 0x04,
  UNKNOWN_OP: 0x05,
  STROKE_OPEN: 0x06,
  SLOT_MISMATCH: 0x07,
  COUNTER_NOT_INCREASING: 0x08,
  COUNTER_EXHAUSTED: 0x09,
  NOT_PERMITTED: 0x0a,
  LIMIT_EXCEEDED: 0x0b,
  MALFORMED: 0x0c,
} as const;

export type OpRejectCodeValue = (typeof OpRejectCode)[keyof typeof OpRejectCode];

export type DecodeErrorCode =
  | "EMPTY_FRAME"
  | "FRAME_TOO_LARGE"
  | "UNKNOWN_FRAME_TYPE"
  | "UNEXPECTED_DIRECTION"
  | "UNEXPECTED_EOF"
  | "TRAILING_BYTES"
  | "NON_CANONICAL_VARINT"
  | "VARINT_OVERFLOW"
  | "OUT_OF_RANGE"
  | "NON_CANONICAL_SPANS"
  | "INVALID_SEQ"
  | "UNKNOWN_REJECT_CODE"
  | "INVALID_HYDRATE_CHUNK";

export class DecodeError extends Error {
  readonly code: DecodeErrorCode;

  constructor(code: DecodeErrorCode, message: string) {
    super(message);
    this.name = "DecodeError";
    this.code = code;
  }
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface FillSpan {
  readonly y: number;
  readonly x0: number;
  readonly len: number;
}

export interface StrokeStartBody {
  readonly type: typeof FrameType.STROKE_START;
  readonly opId: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

export interface StrokeBatchBody {
  readonly type: typeof FrameType.STROKE_BATCH;
  readonly opId: number;
  readonly points: readonly Point[];
}

export interface StrokeEndBody {
  readonly type: typeof FrameType.STROKE_END;
  readonly opId: number;
}

export interface FloodFillSpansBody {
  readonly type: typeof FrameType.FLOOD_FILL_SPANS;
  readonly opId: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly spans: readonly FillSpan[];
}

export interface UndoOpBody {
  readonly type: typeof FrameType.UNDO_OP;
  readonly targetOpId: number;
}

export interface ClearCanvasBody {
  readonly type: typeof FrameType.CLEAR_CANVAS;
}

export type ClientFrame =
  | StrokeStartBody
  | StrokeBatchBody
  | StrokeEndBody
  | FloodFillSpansBody
  | UndoOpBody
  | ClearCanvasBody;

export type ServerLoggedFrame = ClientFrame & { readonly seq: number };

export interface HydrateBundleFrame {
  readonly type: typeof FrameType.HYDRATE_BUNDLE;
  readonly lastSeq: number;
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly payload: Uint8Array;
}

export interface OpRejectFrame {
  readonly type: typeof FrameType.OP_REJECT;
  readonly opId: number;
  readonly code: OpRejectCodeValue;
}

export type ServerFrame = ServerLoggedFrame | HydrateBundleFrame | OpRejectFrame;

export function makeOpId(slot: number, counter: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot > 0xff) {
    throw new RangeError(`slot must be u8, got ${slot}`);
  }
  if (!Number.isInteger(counter) || counter < 1 || counter > 0xffffff) {
    throw new RangeError(`counter must be in [1, 0xFFFFFF], got ${counter}`);
  }
  return (((slot & 0xff) << 24) | (counter & 0xffffff)) >>> 0;
}

export function opIdSlot(opId: number): number {
  return (opId >>> 24) & 0xff;
}

export function opIdCounter(opId: number): number {
  return opId & 0xffffff;
}

export function varintByteLength(value: number): number {
  let v = value >>> 0;
  let len = 1;
  while (v >= 0x80) {
    v >>>= 7;
    len++;
  }
  return len;
}

export function zigzagEncode(n: number): number {
  const i = n | 0;
  return ((i << 1) ^ (i >> 31)) >>> 0;
}

export function zigzagDecode(u: number): number {
  const v = u >>> 0;
  return (v >>> 1) ^ -(v & 1);
}

class BinaryWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 64) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeVarint(v: number): void {
    let val = v >>> 0;
    this.ensure(5);
    while (val >= 0x80) {
      this.buf[this.pos++] = (val & 0x7f) | 0x80;
      val >>>= 7;
    }
    this.buf[this.pos++] = val;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class BinaryReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.byteLength - this.pos;
  }

  private require(n: number): void {
    if (this.pos + n > this.bytes.byteLength) {
      throw new DecodeError("UNEXPECTED_EOF", `Need ${n} bytes at offset ${this.pos}`);
    }
  }

  readU8(): number {
    this.require(1);
    return this.bytes[this.pos++]!;
  }

  readU16(): number {
    this.require(2);
    const val = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return val;
  }

  readU32(): number {
    this.require(4);
    const val = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readVarint(maxValue = 0xffffffff): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      this.require(1);
      const byte = this.bytes[this.pos++]!;
      if (i === 4 && byte > 0x0f) {
        throw new DecodeError(
          "VARINT_OVERFLOW",
          `5th varint byte 0x${byte.toString(16)} exceeds u32 range`,
        );
      }
      const hasMore = (byte & 0x80) !== 0;
      if (i > 0 && !hasMore && byte === 0x00) {
        throw new DecodeError("NON_CANONICAL_VARINT", "Overlong varint encoding");
      }
      result = (result | ((byte & 0x7f) << shift)) >>> 0;
      if (!hasMore) {
        if (result > maxValue) {
          throw new DecodeError("OUT_OF_RANGE", `Varint ${result} exceeds max ${maxValue}`);
        }
        return result;
      }
      shift += 7;
    }
    throw new DecodeError("VARINT_OVERFLOW", "Varint exceeded 5 bytes");
  }

  readBytes(len: number): Uint8Array {
    this.require(len);
    const slice = this.bytes.slice(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  assertEnd(): void {
    if (this.pos !== this.bytes.byteLength) {
      throw new DecodeError(
        "TRAILING_BYTES",
        `Expected EOF at ${this.pos}, found ${this.bytes.byteLength - this.pos} trailing bytes`,
      );
    }
  }
}

function assertIntRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer in [${min}, ${max}], got ${value}`);
  }
}

function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} must be u32, got ${value}`);
  }
}

function assertColor(r: number, g: number, b: number): void {
  assertIntRange(r, 0, 255, "r");
  assertIntRange(g, 0, 255, "g");
  assertIntRange(b, 0, 255, "b");
}

function writeLoggedBody(writer: BinaryWriter, frame: ClientFrame): void {
  switch (frame.type) {
    case FrameType.STROKE_START: {
      assertU32(frame.opId, "opId");
      assertColor(frame.r, frame.g, frame.b);
      assertIntRange(frame.width, MIN_STROKE_WIDTH, MAX_STROKE_WIDTH, "width");
      assertIntRange(frame.x, 0, CANVAS_WIDTH - 1, "x");
      assertIntRange(frame.y, 0, CANVAS_HEIGHT - 1, "y");
      writer.writeU32(frame.opId);
      writer.writeU8(frame.r);
      writer.writeU8(frame.g);
      writer.writeU8(frame.b);
      writer.writeU8(frame.width);
      writer.writeU16(frame.x);
      writer.writeU16(frame.y);
      return;
    }
    case FrameType.STROKE_BATCH: {
      assertU32(frame.opId, "opId");
      const n = frame.points.length;
      assertIntRange(n, 1, MAX_STROKE_BATCH_POINTS, "points.length");
      const first = frame.points[0]!;
      assertIntRange(first.x, 0, CANVAS_WIDTH - 1, "points[0].x");
      assertIntRange(first.y, 0, CANVAS_HEIGHT - 1, "points[0].y");
      writer.writeU32(frame.opId);
      writer.writeVarint(n);
      writer.writeU16(first.x);
      writer.writeU16(first.y);
      let prevX = first.x;
      let prevY = first.y;
      for (let i = 1; i < n; i++) {
        const pt = frame.points[i]!;
        assertIntRange(pt.x, 0, CANVAS_WIDTH - 1, `points[${i}].x`);
        assertIntRange(pt.y, 0, CANVAS_HEIGHT - 1, `points[${i}].y`);
        writer.writeVarint(zigzagEncode(pt.x - prevX));
        writer.writeVarint(zigzagEncode(pt.y - prevY));
        prevX = pt.x;
        prevY = pt.y;
      }
      return;
    }
    case FrameType.STROKE_END: {
      assertU32(frame.opId, "opId");
      writer.writeU32(frame.opId);
      return;
    }
    case FrameType.FLOOD_FILL_SPANS: {
      assertU32(frame.opId, "opId");
      assertColor(frame.r, frame.g, frame.b);
      const count = frame.spans.length;
      assertIntRange(count, 1, MAX_FILL_SPANS, "spans.length");
      writer.writeU32(frame.opId);
      writer.writeU8(frame.r);
      writer.writeU8(frame.g);
      writer.writeU8(frame.b);
      writer.writeVarint(count);
      let prevY = 0;
      let prevX0 = 0;
      let prevLen = 0;
      for (let i = 0; i < count; i++) {
        const span = frame.spans[i]!;
        assertIntRange(span.y, prevY, CANVAS_HEIGHT - 1, `spans[${i}].y`);
        assertIntRange(span.x0, 0, CANVAS_WIDTH - 1, `spans[${i}].x0`);
        assertIntRange(span.len, 1, CANVAS_WIDTH - span.x0, `spans[${i}].len`);
        const dy = span.y - prevY;
        if (i > 0 && dy === 0 && span.x0 < prevX0 + prevLen + 1) {
          throw new RangeError(
            `spans[${i}] is not canonical (overlaps or is adjacent on row ${span.y})`,
          );
        }
        writer.writeVarint(dy);
        writer.writeVarint(span.x0);
        writer.writeVarint(span.len - 1);
        prevY = span.y;
        prevX0 = span.x0;
        prevLen = span.len;
      }
      return;
    }
    case FrameType.UNDO_OP: {
      assertU32(frame.targetOpId, "targetOpId");
      writer.writeU32(frame.targetOpId);
      return;
    }
    case FrameType.CLEAR_CANVAS: {
      return;
    }
  }
}

function readLoggedBody(type: number, reader: BinaryReader, frameByteLength: number): ClientFrame {
  switch (type) {
    case FrameType.STROKE_START: {
      const opId = reader.readU32();
      const r = reader.readU8();
      const g = reader.readU8();
      const b = reader.readU8();
      const width = reader.readU8();
      if (width < MIN_STROKE_WIDTH || width > MAX_STROKE_WIDTH) {
        throw new DecodeError("OUT_OF_RANGE", `Stroke width ${width} out of [1, 64]`);
      }
      const x = reader.readU16();
      const y = reader.readU16();
      if (x >= CANVAS_WIDTH || y >= CANVAS_HEIGHT) {
        throw new DecodeError("OUT_OF_RANGE", `Point (${x}, ${y}) outside canvas`);
      }
      reader.assertEnd();
      return { type, opId, r, g, b, width, x, y };
    }
    case FrameType.STROKE_BATCH: {
      if (frameByteLength > MAX_STROKE_BATCH_BYTES) {
        throw new DecodeError(
          "FRAME_TOO_LARGE",
          `STROKE_BATCH size ${frameByteLength} exceeds ${MAX_STROKE_BATCH_BYTES}`,
        );
      }
      const opId = reader.readU32();
      const n = reader.readVarint(MAX_STROKE_BATCH_POINTS);
      if (n < 1) {
        throw new DecodeError("OUT_OF_RANGE", "STROKE_BATCH n must be >= 1");
      }
      const x0 = reader.readU16();
      const y0 = reader.readU16();
      if (x0 >= CANVAS_WIDTH || y0 >= CANVAS_HEIGHT) {
        throw new DecodeError("OUT_OF_RANGE", `First batch point (${x0}, ${y0}) outside canvas`);
      }
      const points: Point[] = [{ x: x0, y: y0 }];
      let px = x0;
      let py = y0;
      for (let i = 1; i < n; i++) {
        const dx = zigzagDecode(reader.readVarint());
        const dy = zigzagDecode(reader.readVarint());
        px += dx;
        py += dy;
        if (px < 0 || px >= CANVAS_WIDTH || py < 0 || py >= CANVAS_HEIGHT) {
          throw new DecodeError("OUT_OF_RANGE", `Batch point (${px}, ${py}) outside canvas`);
        }
        points.push({ x: px, y: py });
      }
      reader.assertEnd();
      return { type, opId, points };
    }
    case FrameType.STROKE_END: {
      const opId = reader.readU32();
      reader.assertEnd();
      return { type, opId };
    }
    case FrameType.FLOOD_FILL_SPANS: {
      const opId = reader.readU32();
      const r = reader.readU8();
      const g = reader.readU8();
      const b = reader.readU8();
      const spanCount = reader.readVarint(MAX_FILL_SPANS);
      if (spanCount < 1) {
        throw new DecodeError("OUT_OF_RANGE", "spanCount must be >= 1");
      }
      const spans: FillSpan[] = [];
      let prevY = 0;
      let prevX0 = 0;
      let prevLen = 0;
      for (let i = 0; i < spanCount; i++) {
        const dy = reader.readVarint(CANVAS_HEIGHT - 1);
        const y = prevY + dy;
        if (y >= CANVAS_HEIGHT) {
          throw new DecodeError("OUT_OF_RANGE", `Span y=${y} exceeds canvas height`);
        }
        const x0 = reader.readVarint(CANVAS_WIDTH - 1);
        const lenM1 = reader.readVarint(CANVAS_WIDTH - 1);
        const len = lenM1 + 1;
        if (x0 + len > CANVAS_WIDTH) {
          throw new DecodeError("OUT_OF_RANGE", `Span x0=${x0}, len=${len} exceeds canvas width`);
        }
        if (i > 0 && dy === 0 && x0 < prevX0 + prevLen + 1) {
          throw new DecodeError(
            "NON_CANONICAL_SPANS",
            `Span ${i} on row ${y} is overlapping, unsorted, or adjacent`,
          );
        }
        spans.push({ y, x0, len });
        prevY = y;
        prevX0 = x0;
        prevLen = len;
      }
      reader.assertEnd();
      return { type, opId, r, g, b, spans };
    }
    case FrameType.UNDO_OP: {
      const targetOpId = reader.readU32();
      reader.assertEnd();
      return { type, targetOpId };
    }
    case FrameType.CLEAR_CANVAS: {
      reader.assertEnd();
      return { type };
    }
    default:
      throw new DecodeError(
        "UNKNOWN_FRAME_TYPE",
        `Unknown logged frame type 0x${type.toString(16)}`,
      );
  }
}

export function encodeClientFrame(frame: ClientFrame): Uint8Array {
  const writer = new BinaryWriter();
  writer.writeU8(frame.type);
  writeLoggedBody(writer, frame);
  const out = writer.finish();
  if (out.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`Encoded client frame ${out.byteLength} exceeds ${MAX_PAYLOAD_BYTES}`);
  }
  if (frame.type === FrameType.STROKE_BATCH && out.byteLength > MAX_STROKE_BATCH_BYTES) {
    throw new RangeError(
      `Encoded STROKE_BATCH ${out.byteLength} exceeds ${MAX_STROKE_BATCH_BYTES}`,
    );
  }
  return out;
}

export function decodeClientFrame(bytes: Uint8Array): ClientFrame {
  if (bytes.byteLength === 0) {
    throw new DecodeError("EMPTY_FRAME", "Empty binary frame");
  }
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new DecodeError(
      "FRAME_TOO_LARGE",
      `Frame size ${bytes.byteLength} exceeds ${MAX_PAYLOAD_BYTES}`,
    );
  }
  const reader = new BinaryReader(bytes);
  const type = reader.readU8();
  if (type === FrameType.HYDRATE_BUNDLE || type === FrameType.OP_REJECT) {
    throw new DecodeError(
      "UNEXPECTED_DIRECTION",
      `Server-only frame type 0x${type.toString(16)} sent by client`,
    );
  }
  if (type < FrameType.STROKE_START || type > FrameType.CLEAR_CANVAS) {
    throw new DecodeError("UNKNOWN_FRAME_TYPE", `Unknown frame type 0x${type.toString(16)}`);
  }
  return readLoggedBody(type, reader, bytes.byteLength);
}

export function encodeServerFrame(frame: ServerFrame): Uint8Array {
  const writer = new BinaryWriter();
  writer.writeU8(frame.type);
  if (frame.type === FrameType.HYDRATE_BUNDLE) {
    assertU32(frame.lastSeq, "lastSeq");
    assertIntRange(frame.chunkCount, 1, 0xffff, "chunkCount");
    assertIntRange(frame.chunkIndex, 0, frame.chunkCount - 1, "chunkIndex");
    assertIntRange(frame.payload.byteLength, 0, MAX_HYDRATE_CHUNK_PAYLOAD_BYTES, "payload.length");
    writer.writeU32(frame.lastSeq);
    writer.writeU16(frame.chunkIndex);
    writer.writeU16(frame.chunkCount);
    writer.writeVarint(frame.payload.byteLength);
    writer.writeBytes(frame.payload);
    return writer.finish();
  }
  if (frame.type === FrameType.OP_REJECT) {
    assertU32(frame.opId, "opId");
    assertIntRange(frame.code, OpRejectCode.RATE_LIMITED, OpRejectCode.MALFORMED, "code");
    writer.writeU32(frame.opId);
    writer.writeU8(frame.code);
    return writer.finish();
  }
  assertIntRange(frame.seq, 1, 0xffffffff, "seq");
  writer.writeU32(frame.seq);
  writeLoggedBody(writer, frame);
  const out = writer.finish();
  if (out.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`Encoded server frame ${out.byteLength} exceeds ${MAX_PAYLOAD_BYTES}`);
  }
  return out;
}

export function decodeServerFrame(bytes: Uint8Array): ServerFrame {
  if (bytes.byteLength === 0) {
    throw new DecodeError("EMPTY_FRAME", "Empty binary frame");
  }
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new DecodeError(
      "FRAME_TOO_LARGE",
      `Frame size ${bytes.byteLength} exceeds ${MAX_PAYLOAD_BYTES}`,
    );
  }
  const reader = new BinaryReader(bytes);
  const type = reader.readU8();
  if (type === FrameType.HYDRATE_BUNDLE) {
    const lastSeq = reader.readU32();
    const chunkIndex = reader.readU16();
    const chunkCount = reader.readU16();
    if (chunkCount < 1 || chunkIndex >= chunkCount) {
      throw new DecodeError(
        "INVALID_HYDRATE_CHUNK",
        `Invalid chunkIndex=${chunkIndex}, chunkCount=${chunkCount}`,
      );
    }
    const payloadLen = reader.readVarint(MAX_HYDRATE_CHUNK_PAYLOAD_BYTES);
    const payload = reader.readBytes(payloadLen);
    reader.assertEnd();
    return { type, lastSeq, chunkIndex, chunkCount, payload };
  }
  if (type === FrameType.OP_REJECT) {
    const opId = reader.readU32();
    const code = reader.readU8();
    if (code < OpRejectCode.RATE_LIMITED || code > OpRejectCode.MALFORMED) {
      throw new DecodeError("UNKNOWN_REJECT_CODE", `Unknown OP_REJECT code 0x${code.toString(16)}`);
    }
    reader.assertEnd();
    return { type, opId, code: code as OpRejectCodeValue };
  }
  if (type < FrameType.STROKE_START || type > FrameType.CLEAR_CANVAS) {
    throw new DecodeError("UNKNOWN_FRAME_TYPE", `Unknown frame type 0x${type.toString(16)}`);
  }
  const seq = reader.readU32();
  if (seq < 1) {
    throw new DecodeError("INVALID_SEQ", "Logged frame seq must be >= 1");
  }
  const body = readLoggedBody(type, reader, bytes.byteLength);
  return { ...body, seq };
}

export function decodeServerLoggedFrame(bytes: Uint8Array): ServerLoggedFrame {
  const frame = decodeServerFrame(bytes);
  if (frame.type === FrameType.HYDRATE_BUNDLE || frame.type === FrameType.OP_REJECT) {
    throw new DecodeError(
      "UNEXPECTED_DIRECTION",
      `Expected logged frame, got 0x${frame.type.toString(16)}`,
    );
  }
  return frame;
}

/**
 * Converts a validated client frame `[type][body]` into its server-logged form
 * `[type][seq:u32][body]` without re-encoding points or spans.
 */
export function promoteClientFrameToServer(clientBytes: Uint8Array, seq: number): Uint8Array {
  if (clientBytes.byteLength === 0) {
    throw new RangeError("Empty client frame");
  }
  assertIntRange(seq, 1, 0xffffffff, "seq");
  const out = new Uint8Array(clientBytes.byteLength + 4);
  if (out.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`Promoted frame ${out.byteLength} exceeds ${MAX_PAYLOAD_BYTES}`);
  }
  out[0] = clientBytes[0]!;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, seq >>> 0, true);
  out.set(clientBytes.subarray(1), 5);
  return out;
}

/**
 * Recovers opId from a malformed client frame for START, BATCH, END, or FILL
 * when at least 5 bytes are present (PROTOCOL s5).
 */
export function recoverOpIdFromMalformedClientFrame(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 5) return null;
  const type = bytes[0]!;
  if (type < FrameType.STROKE_START || type > FrameType.FLOOD_FILL_SPANS) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(1, true);
}

/**
 * Encodes a varint into a standalone Uint8Array (exported for hydrate packing).
 */
export function encodeVarint(value: number): Uint8Array {
  const w = new BinaryWriter(5);
  w.writeVarint(value);
  return w.finish();
}

export { BinaryReader };
