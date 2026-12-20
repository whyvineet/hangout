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

export class YouTubeVideoVerifier implements VideoVerifier {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheTtlMs = 10 * 60 * 1000;

  async verify(videoId: string): Promise<VerifyVideoResult> {
    if (!VIDEO_ID_RE.test(videoId)) {
      return { ok: false, reason: "Invalid YouTube video ID." };
    }
    const now = Date.now();
    const cached = this.cache.get(videoId);
    if (cached && cached.expiresAtMs > now) {
      return cached.result;
    }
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
}
