import {
  BinaryReader,
  DecodeError,
  decodeServerLoggedFrame,
  encodeServerFrame,
  encodeVarint,
  FrameType,
  type ServerLoggedFrame,
  varintByteLength,
} from "./binary.js";
import { MAX_HYDRATE_CHUNK_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES } from "./limits.js";

/**
 * Packs whole serialized server-logged frames into HYDRATE_BUNDLE binary messages
 * respecting the 49,152-byte payload cap (PROTOCOL s6).
 */
export function packHydrateBundles(
  loggedServerFrames: readonly Uint8Array[],
  lastSeq: number,
): Uint8Array[] {
  if (loggedServerFrames.length === 0) {
    return [
      encodeServerFrame({
        type: FrameType.HYDRATE_BUNDLE,
        lastSeq,
        chunkIndex: 0,
        chunkCount: 1,
        payload: new Uint8Array(0),
      }),
    ];
  }

  const payloads: Uint8Array[] = [];
  let currentEntries: Uint8Array[] = [];
  let currentLen = 0;

  for (let i = 0; i < loggedServerFrames.length; i++) {
    const frame = loggedServerFrames[i]!;
    const prefix = encodeVarint(frame.byteLength);
    const entryLen = prefix.byteLength + frame.byteLength;
    if (entryLen > MAX_HYDRATE_CHUNK_PAYLOAD_BYTES) {
      throw new RangeError(
        `Logged frame ${i} (${entryLen} bytes with prefix) exceeds chunk payload cap ${MAX_HYDRATE_CHUNK_PAYLOAD_BYTES}`,
      );
    }
    if (currentLen > 0 && currentLen + entryLen > MAX_HYDRATE_CHUNK_PAYLOAD_BYTES) {
      payloads.push(concatBytes(currentEntries, currentLen));
      currentEntries = [];
      currentLen = 0;
    }
    currentEntries.push(prefix, frame);
    currentLen += entryLen;
  }

  if (currentEntries.length > 0) {
    payloads.push(concatBytes(currentEntries, currentLen));
  }

  const chunkCount = payloads.length;
  return payloads.map((payload, chunkIndex) =>
    encodeServerFrame({
      type: FrameType.HYDRATE_BUNDLE,
      lastSeq,
      chunkIndex,
      chunkCount,
      payload,
    }),
  );
}

/**
 * Unpacks and validates every embedded logged frame inside a HYDRATE_BUNDLE payload.
 */
export function unpackHydratePayload(payload: Uint8Array): ServerLoggedFrame[] {
  if (payload.byteLength > MAX_HYDRATE_CHUNK_PAYLOAD_BYTES) {
    throw new DecodeError(
      "INVALID_HYDRATE_CHUNK",
      `Hydrate payload ${payload.byteLength} exceeds cap`,
    );
  }
  const reader = new BinaryReader(payload);
  const frames: ServerLoggedFrame[] = [];
  while (reader.remaining > 0) {
    const frameLen = reader.readVarint(MAX_PAYLOAD_BYTES);
    if (frameLen < 1) {
      throw new DecodeError("INVALID_HYDRATE_CHUNK", "Zero-length embedded frame in hydrate");
    }
    const frameBytes = reader.readBytes(frameLen);
    frames.push(decodeServerLoggedFrame(frameBytes));
  }
  return frames;
}

export function hydrateEntryByteLength(frameByteLength: number): number {
  return varintByteLength(frameByteLength) + frameByteLength;
}

function concatBytes(parts: readonly Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
