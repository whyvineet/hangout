import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import {
  AVATAR_COUNT,
  isMessageAllowedInState,
  MAX_CONTROL_JSON_BYTES,
  MAX_PAYLOAD_BYTES,
  parseClientControlMessage,
  type SocketState,
  WORD_LEVELS,
  type WordLevel,
} from "@hangout/protocol";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { TokenBucketLimiter } from "./rateLimiter.js";
import { RoomActor, type RoomSocket } from "./RoomActor.js";
import { type VideoVerifier, YouTubeVideoVerifier } from "./youtubeVerifier.js";

export interface HangoutServerOptions {
  readonly allowedOrigins?: readonly string[];
  readonly pingIntervalMs?: number;
  readonly hostGraceMs?: number;
  readonly idleStrokeTimeoutMs?: number;
  readonly scribbleChooseMs?: number;
  readonly scribbleRoundEndMs?: number;
  readonly youtubeApiKey?: string;
  readonly videoVerifier?: VideoVerifier;
  readonly staticDir?: string;
}

export interface HangoutServerHandle {
  readonly httpServer: Server;
  readonly wss: WebSocketServer;
  listen(port?: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

const COOKIE_NAME = "hangout_sid";
const MAX_STRIKES = 5;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function randomId(bytes = 6): string {
  return randomBytes(bytes).toString("base64url");
}

function parseCookies(header: string | undefined): Record<string, string> {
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

function rawDataToUint8Array(data: RawData): Uint8Array {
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

async function readJsonObjectOrReply(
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

function sendJsonResponse(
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

export function createHangoutServer(options: HangoutServerOptions = {}): HangoutServerHandle {
  const rooms = new Map<string, RoomActor>();
  const ipKnockLimiter = new TokenBucketLimiter(10, 2);
  const ownedVerifier = options.videoVerifier
    ? null
    : new YouTubeVideoVerifier(options.youtubeApiKey);
  const videoVerifier = options.videoVerifier ?? ownedVerifier!;
  const pingIntervalMs = options.pingIntervalMs ?? 25_000;
  const staticDir = options.staticDir ? resolve(options.staticDir) : undefined;

  let boundPort = 0;
  const explicitOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : null;

  function isOriginAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
    if (!origin) return false;
    if (explicitOrigins) {
      return explicitOrigins.has(origin);
    }
    const defaults = new Set<string>([
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      `http://localhost:${boundPort}`,
      `http://127.0.0.1:${boundPort}`,
    ]);
    if (hostHeader) {
      defaults.add(`http://${hostHeader}`);
      defaults.add(`https://${hostHeader}`);
    }
    return defaults.has(origin);
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  interface SocketMeta {
    ws: WebSocket;
    isAlive: boolean;
  }
  const socketMeta = new Set<SocketMeta>();

  const pingTimer = setInterval(() => {
    for (const meta of socketMeta) {
      if (!meta.isAlive) {
        meta.ws.terminate();
        continue;
      }
      meta.isAlive = false;
      meta.ws.ping();
    }
  }, pingIntervalMs);

  const httpServer = createServer((req, res) => {
    void handleHttp(req, res);
  });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (method === "GET" && url.pathname === "/health") {
      sendJsonResponse(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && url.pathname === "/api/rooms") {
      const body = await readJsonObjectOrReply(req, res);
      if (!body) return;

      const rawNick = typeof body.nickname === "string" ? body.nickname.trim() : "Host";
      const nickname = rawNick.slice(0, 24) || "Host";
      const avatar =
        typeof body.avatar === "number" &&
        Number.isInteger(body.avatar) &&
        body.avatar >= 0 &&
        body.avatar < AVATAR_COUNT
          ? body.avatar
          : 0;
      const level: WordLevel = WORD_LEVELS.find((l) => l === body.level) ?? "easy";
      const roomId = randomId(6);
      const inviteCode = randomId(8);
      const hostUserId = `u_${randomId(8)}`;
      const token = randomId(24);

      const room = new RoomActor({
        roomId,
        inviteCode,
        hostUserId,
        hostNickname: nickname,
        hostAvatar: avatar,
        level,
        videoVerifier,
        ...(options.hostGraceMs !== undefined ? { hostGraceMs: options.hostGraceMs } : {}),
        ...(options.idleStrokeTimeoutMs !== undefined
          ? { idleStrokeTimeoutMs: options.idleStrokeTimeoutMs }
          : {}),
        ...(options.scribbleChooseMs !== undefined
          ? { scribbleChooseMs: options.scribbleChooseMs }
          : {}),
        ...(options.scribbleRoundEndMs !== undefined
          ? { scribbleRoundEndMs: options.scribbleRoundEndMs }
          : {}),
        onEmpty: (emptyRoomId) => {
          rooms.delete(emptyRoomId);
        },
      });
      room.registerSession(hashToken(token), hostUserId);
      rooms.set(roomId, room);

      sendJsonResponse(
        res,
        201,
        { roomId, inviteCode, userId: hostUserId, isHost: true },
        `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/`,
      );
      return;
    }

    const sessionMatch = /^\/api\/rooms\/([A-Za-z0-9_-]+)\/session$/.exec(url.pathname);
    if (method === "POST" && sessionMatch) {
      const roomId = sessionMatch[1]!;
      const room = rooms.get(roomId);
      if (!room || room.isDestroyed) {
        sendJsonResponse(res, 404, { error: "Room not found" });
        return;
      }

      const body = await readJsonObjectOrReply(req, res);
      if (!body) return;

      const cookies = parseCookies(req.headers.cookie);
      const existingToken = cookies[COOKIE_NAME];
      if (existingToken) {
        const existingUser = room.resolveUserId(hashToken(existingToken));
        if (existingUser) {
          if (room.isDenied(existingUser)) {
            sendJsonResponse(res, 403, { error: "Banned from room" });
            return;
          }
          sendJsonResponse(res, 200, {
            roomId,
            userId: existingUser,
            isHost: existingUser === room.getHostUserId(),
            admitted: room.isMember(existingUser),
            ...(existingUser === room.getHostUserId() ? { inviteCode: room.inviteCode } : {}),
          });
          return;
        }
      }

      const inviteCode = typeof body.inviteCode === "string" ? body.inviteCode.trim() : "";
      if (inviteCode !== room.inviteCode) {
        sendJsonResponse(res, 403, { error: "Invalid invite code" });
        return;
      }

      const userId = `u_${randomId(8)}`;
      const token = randomId(24);
      room.registerSession(hashToken(token), userId);

      sendJsonResponse(
        res,
        200,
        { roomId, userId, isHost: false, admitted: false },
        `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/`,
      );
      return;
    }

    // Optional SPA static file serving
    if (method === "GET" && staticDir && existsSync(staticDir)) {
      const cleanPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const candidate = resolve(join(staticDir, cleanPath));
      if (
        candidate.startsWith(staticDir) &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
      ) {
        const mime = MIME_TYPES[extname(candidate)] ?? "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        createReadStream(candidate).pipe(res);
        return;
      }
      const fallback = join(staticDir, "index.html");
      if (existsSync(fallback)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        createReadStream(fallback).pipe(res);
        return;
      }
    }

    sendJsonResponse(res, 404, { error: "Not found" });
  }

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const wsMatch = /^\/ws\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (!wsMatch) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!isOriginAllowed(req.headers.origin, req.headers.host)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const roomId = wsMatch[1]!;
    const room = rooms.get(roomId);
    if (!room || room.isDestroyed) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[COOKIE_NAME];
    const userId = sid ? room.resolveUserId(hashToken(sid)) : null;
    if (!userId) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (room.isDenied(userId)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const ip = req.socket.remoteAddress ?? "unknown";
    wss.handleUpgrade(req, socket, head, (ws) => {
      attachSocket(room, userId, ip, ws);
    });
  });

  function attachSocket(room: RoomActor, userId: string, ip: string, ws: WebSocket): void {
    const meta: SocketMeta = { ws, isAlive: true };
    socketMeta.add(meta);

    let kickedByStrikes = false;
    let strikes = 0;

    const wrapper: RoomSocket = {
      id: randomId(6),
      get bufferedAmount() {
        return ws.bufferedAmount;
      },
      sendText(text: string) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(text);
        }
      },
      sendBinary(bytes: Uint8Array) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(bytes, { binary: true });
        }
      },
      close(code?: number, reason?: string) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason);
        }
      },
    };

    const getState = (): SocketState =>
      kickedByStrikes ? "KICKED" : room.getSocketState(userId, wrapper);

    const addStrike = () => {
      strikes++;
      if (strikes >= MAX_STRIKES) {
        kickedByStrikes = true;
        ws.close(4403, "Too many protocol violations");
      }
    };

    ws.on("pong", () => {
      meta.isAlive = true;
    });

    ws.on("message", (data, isBinary) => {
      const state = getState();
      if (state === "KICKED") return;

      if (isBinary) {
        if (state !== "ADMITTED") {
          addStrike();
          return;
        }
        const bytes = rawDataToUint8Array(data);
        const ok = room.handleAdmittedBinary(userId, bytes);
        if (!ok) {
          addStrike();
        }
        return;
      }

      const rawText = rawDataToUint8Array(data);
      if (rawText.byteLength > MAX_CONTROL_JSON_BYTES) {
        addStrike();
        return;
      }
      const text = Buffer.from(rawText.buffer, rawText.byteOffset, rawText.byteLength).toString(
        "utf8",
      );
      const parsed = parseClientControlMessage(text);
      if (!parsed.ok) {
        addStrike();
        return;
      }
      if (!isMessageAllowedInState(state, parsed.msg.t)) {
        addStrike();
        return;
      }

      if (state === "UNAUTH") {
        if (parsed.msg.t === "knock") {
          if (!ipKnockLimiter.consume(ip)) {
            wrapper.sendText(
              JSON.stringify({
                t: "error_notice",
                code: "RATE_LIMITED",
                message: "Too many knock attempts from this IP.",
              }),
            );
            ws.close(4429, "Rate limited");
            return;
          }
          room.handleKnock(
            userId,
            wrapper,
            parsed.msg.protocol,
            parsed.msg.nickname,
            parsed.msg.inviteCode,
            parsed.msg.avatar ?? 0,
          );
        } else if (parsed.msg.t === "resume") {
          room.handleResume(userId, wrapper, parsed.msg.protocol, parsed.msg.lastSeq);
        }
        return;
      }

      if (state === "PENDING") {
        room.handlePendingControl(userId, wrapper, parsed.msg);
        return;
      }

      if (state === "ADMITTED") {
        room.handleAdmittedControl(userId, parsed.msg);
      }
    });

    ws.on("close", () => {
      socketMeta.delete(meta);
      room.handleDisconnect(userId, wrapper);
    });

    ws.on("error", () => {
      socketMeta.delete(meta);
    });
  }

  return {
    httpServer,
    wss,
    async listen(port = 0, host = "127.0.0.1") {
      await new Promise<void>((resolveListen, rejectListen) => {
        httpServer.once("error", rejectListen);
        httpServer.listen(port, host, () => {
          httpServer.off("error", rejectListen);
          resolveListen();
        });
      });
      const addr = httpServer.address();
      boundPort = typeof addr === "object" && addr ? addr.port : port;
      return { port: boundPort, host };
    },
    async close() {
      clearInterval(pingTimer);
      for (const room of rooms.values()) {
        room.destroy();
      }
      rooms.clear();
      ipKnockLimiter.clear();
      ownedVerifier?.destroy();
      for (const meta of socketMeta) {
        meta.ws.terminate();
      }
      socketMeta.clear();
      await new Promise<void>((resolveWss) => wss.close(() => resolveWss()));
      await new Promise<void>((resolveHttp) => httpServer.close(() => resolveHttp()));
    },
  };
}
