import type { RoomView } from "@hangout/protocol";

export interface QueueItem {
  readonly id: string;
  readonly videoId: string;
  readonly title: string;
  readonly addedByUserId: string;
  readonly addedByNickname: string;
}

/** Shared video clock and up-next queue. Permission checks and broadcasting stay in RoomActor. */
export class YouTubeQueue {
  private videoId: string | null = null;
  private title: string | null = null;
  private startedAtServerMs = 0;
  private pausedOffset = 0;
  private isPlaying = false;
  private queue: QueueItem[] = [];

  get currentVideoId(): string | null {
    return this.videoId;
  }

  get playing(): boolean {
    return this.isPlaying;
  }

  get length(): number {
    return this.queue.length;
  }

  find(id: string): QueueItem | undefined {
    return this.queue.find((q) => q.id === id);
  }

  add(item: QueueItem): void {
    if (this.videoId) this.queue.push(item);
    else this.start(item);
  }

  remove(id: string): void {
    this.queue = this.queue.filter((q) => q.id !== id);
  }

  removeByUser(userId: string): void {
    this.queue = this.queue.filter((q) => q.addedByUserId !== userId);
  }

  play(): void {
    if (!this.videoId) {
      this.advance();
    } else if (!this.isPlaying) {
      this.startedAtServerMs = Date.now() - this.pausedOffset * 1000;
      this.isPlaying = true;
    }
  }

  /** Freezes the shared video clock at its current position. No-op when already paused. */
  pause(): void {
    if (!this.isPlaying) return;
    this.pausedOffset = Math.max(0, (Date.now() - this.startedAtServerMs) / 1000);
    this.isPlaying = false;
  }

  seek(offsetSec: number): void {
    const target = Math.max(0, offsetSec);
    this.pausedOffset = target;
    this.startedAtServerMs = Date.now() - target * 1000;
  }

  advance(): void {
    const next = this.queue.shift();
    if (next) {
      this.start(next);
      return;
    }
    this.videoId = null;
    this.title = null;
    this.startedAtServerMs = 0;
    this.pausedOffset = 0;
    this.isPlaying = false;
  }

  view(): RoomView["youtube"] {
    return {
      videoId: this.videoId,
      title: this.title,
      startedAtServerMs: this.startedAtServerMs,
      pausedOffset: this.pausedOffset,
      isPlaying: this.isPlaying,
      queue: this.queue.map((q) => ({ ...q })),
    };
  }

  private start(item: QueueItem): void {
    this.videoId = item.videoId;
    this.title = item.title;
    this.startedAtServerMs = Date.now();
    this.pausedOffset = 0;
    this.isPlaying = true;
  }
}
