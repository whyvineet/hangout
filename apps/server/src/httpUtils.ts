import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RawData } from "ws";

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function randomId(bytes = 6): string {
  return randomBytes(bytes).toString("base64url");
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (k) out[k] = val;
  }
  return out;
}

export function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    const total = data.reduce((acc, buf) => acc + buf.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const buf of data) {
      out.set(buf, offset);
      offset += buf.byteLength;
    }
    return out;
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export async function readJsonObjectOrReply(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes = 4096,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await new Promise<unknown>((resolvePromise, rejectPromise) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          rejectPromise(new Error("BODY_TOO_LARGE"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (chunks.length === 0) {
          resolvePromise({});
          return;
        }
        try {
          resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          rejectPromise(new Error("INVALID_JSON"));
        }
      });
      req.on("error", rejectPromise);
    });
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    sendJsonResponse(res, 400, { error: "Invalid JSON body" });
    return null;
  }
}

export function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  cookie?: string,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  };
  if (cookie) {
    headers["Set-Cookie"] = cookie;
  }
  res.writeHead(status, headers);
  res.end(payload);
}
