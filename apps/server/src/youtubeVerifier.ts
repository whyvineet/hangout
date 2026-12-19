const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_TITLE_LENGTH = 80;
const OEMBED_TIMEOUT_MS = 3000;

function normalizeTitle(rawTitle: unknown): string | null {
  if (typeof rawTitle !== "string") return null;
  const trimmed = rawTitle.trim().slice(0, MAX_TITLE_LENGTH);
  return trimmed || null;
}

export function extractYouTubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (VIDEO_ID_RE.test(trimmed)) return trimmed;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    const seg = url.pathname.split("/").filter(Boolean)[0];
    return seg && VIDEO_ID_RE.test(seg) ? seg : null;
  }
  if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
    if (url.pathname === "/watch") {
      const v = url.searchParams.get("v");
      return v && VIDEO_ID_RE.test(v) ? v : null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if ((parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live") && parts[1]) {
      return VIDEO_ID_RE.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export type VerifyVideoResult =
  | {
      readonly ok: true;
      readonly videoId: string;
      readonly title: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface VideoVerifier {
  verify(videoId: string): Promise<VerifyVideoResult>;
}

interface CacheEntry {
  result: VerifyVideoResult;
  expiresAtMs: number;
}

interface PendingRequest {
  videoId: string;
  resolve: (res: VerifyVideoResult) => void;
}

export class YouTubeVideoVerifier implements VideoVerifier {
  private readonly apiKey: string | undefined;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheTtlMs = 10 * 60 * 1000;
  private batchQueue: PendingRequest[] = [];
  private batchTimer: NodeJS.Timeout | null = null;

  constructor(apiKey?: string) {
    this.apiKey = apiKey?.trim() ? apiKey.trim() : undefined;
  }

  destroy(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.batchQueue = [];
  }

  async verify(videoId: string): Promise<VerifyVideoResult> {
    if (!VIDEO_ID_RE.test(videoId)) {
      return { ok: false, reason: "Invalid YouTube video ID." };
    }
    const now = Date.now();
    const cached = this.cache.get(videoId);
    if (cached && cached.expiresAtMs > now) {
      return cached.result;
    }
    if (!this.apiKey) {
      // Unauthenticated local fallback: format-valid IDs are allowed; embeddability/livestream
      // enforcement via YouTube Data API requires YOUTUBE_API_KEY.
      const title = await this.fetchOembedTitle(videoId);
      const res: VerifyVideoResult = {
        ok: true,
        videoId,
        title: title ?? `YouTube (${videoId})`,
      };
      if (title !== null) {
        this.cache.set(videoId, { result: res, expiresAtMs: Date.now() + this.cacheTtlMs });
      }
      return res;
    }

    return new Promise<VerifyVideoResult>((resolve) => {
      this.batchQueue.push({ videoId, resolve });
      if (this.batchQueue.length >= 25) {
        void this.flushBatch();
      } else if (!this.batchTimer) {
        this.batchTimer = setTimeout(() => {
          void this.flushBatch();
        }, 25);
      }
    });
  }

  private async fetchOembedTitle(videoId: string): Promise<string | null> {
    const url = new URL("https://www.youtube.com/oembed");
    url.searchParams.set("url", `https://www.youtube.com/watch?v=${videoId}`);
    url.searchParams.set("format", "json");
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS) });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { title?: unknown };
      return normalizeTitle(data.title);
    } catch {
      return null;
    }
  }

  private async flushBatch(): Promise<void> {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    const items = this.batchQueue.splice(0, 50);
    if (items.length === 0 || !this.apiKey) return;

    const uniqueIds = Array.from(new Set(items.map((i) => i.videoId)));
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.searchParams.set("part", "status,snippet,liveStreamingDetails");
    url.searchParams.set("id", uniqueIds.join(","));
    url.searchParams.set("key", this.apiKey);

    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        for (const item of items) {
          item.resolve({ ok: false, reason: `YouTube API error (${resp.status}).` });
        }
        return;
      }
      const data = (await resp.json()) as {
        items?: Array<{
          id?: string;
          snippet?: { title?: string; liveBroadcastContent?: string };
          status?: { embeddable?: boolean; privacyStatus?: string };
          liveStreamingDetails?: unknown;
        }>;
      };
      const byId = new Map<string, NonNullable<typeof data.items>[number]>();
      for (const entry of data.items ?? []) {
        if (entry.id) byId.set(entry.id, entry);
      }
      const now = Date.now();
      for (const item of items) {
        const meta = byId.get(item.videoId);
        let result: VerifyVideoResult;
        if (!meta) {
          result = { ok: false, reason: "Video not found or private." };
        } else if (meta.status?.embeddable === false) {
          result = { ok: false, reason: "Video owner disabled embedding." };
        } else if (
          meta.snippet?.liveBroadcastContent &&
          meta.snippet.liveBroadcastContent !== "none"
        ) {
          result = { ok: false, reason: "Livestreams are not allowed in the room queue." };
        } else {
          result = {
            ok: true,
            videoId: item.videoId,
            title: normalizeTitle(meta.snippet?.title) ?? `YouTube (${item.videoId})`,
          };
        }
        this.cache.set(item.videoId, { result, expiresAtMs: now + this.cacheTtlMs });
        item.resolve(result);
      }
    } catch {
      for (const item of items) {
        item.resolve({ ok: false, reason: "Failed to verify video with YouTube Data API." });
      }
    }
  }
}
