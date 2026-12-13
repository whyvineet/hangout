import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHangoutServer } from "./gateway.js";

const here = dirname(fileURLToPath(import.meta.url));
const defaultStaticDir = resolve(here, "..", "..", "web", "dist");
const staticDir =
  process.env.STATIC_DIR ?? (existsSync(defaultStaticDir) ? defaultStaticDir : undefined);

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined;

const port = Number.parseInt(process.env.PORT ?? "3001", 10);
const host = process.env.HOST ?? "127.0.0.1";

const server = createHangoutServer({
  ...(allowedOrigins ? { allowedOrigins } : {}),
  ...(process.env.YOUTUBE_API_KEY ? { youtubeApiKey: process.env.YOUTUBE_API_KEY } : {}),
  ...(staticDir ? { staticDir } : {}),
});

const bound = await server.listen(port, host);
console.log(`Hangout server listening on http://${bound.host}:${bound.port}`);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down Hangout server...`);
  await server.close();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
