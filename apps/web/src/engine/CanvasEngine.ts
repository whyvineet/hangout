import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  decodeServerFrame,
  encodeClientFrame,
  FrameType,
  HYDRATE_WATCHDOG_MS,
  makeOpId,
  MAX_STROKE_BATCH_POINTS,
  OpRejectCode,
  type OpRejectCodeValue,
  type Point,
  type ServerLoggedFrame,
  unpackHydratePayload,
} from "@hangout/protocol";
import {
  clearCommittedLayers,
  computeFloodFillSpansFromPixels,
  rasterizeFillSpans,
  rasterizeStroke,
} from "./raster.js";

export type DrawingTool = "pen" | "fill";

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface CanvasEngineCallbacks {
  sendBinary(bytes: Uint8Array): void;
  onNotice(message: string): void;
  onHydrateFailure(code: number, reason: string): void;
  onFatalHydrateError(message: string): void;
}

interface CommittedStroke {
  readonly kind: "stroke";
  readonly opId: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly width: number;
  readonly points: Point[];
  completed: boolean;
  undone: boolean;
}

interface CommittedFill {
  readonly kind: "fill";
  readonly opId: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly spans: { y: number; x0: number; len: number }[];
  undone: boolean;
}

type CommittedOp = CommittedStroke | CommittedFill;

interface PendingStroke {
  readonly kind: "stroke";
  readonly opId: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly width: number;
  readonly points: Point[];
  ended: boolean;
}

interface PendingFill {
  readonly kind: "fill";
  readonly opId: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly spans: { y: number; x0: number; len: number }[];
}

type PendingOp = PendingStroke | PendingFill;

interface HydrateAssembly {
  readonly lastSeq: number;
  readonly chunkCount: number;
  nextExpectedIndex: number;
  readonly frames: ServerLoggedFrame[];
  readonly queuedLive: ServerLoggedFrame[];
  watchdog: ReturnType<typeof setTimeout>;
}

export class CanvasEngine {
  private readonly fillCanvas: HTMLCanvasElement;
  private readonly strokeCanvas: HTMLCanvasElement;
  private readonly liveCanvas: HTMLCanvasElement;
  private readonly fillCtx: CanvasRenderingContext2D;
  private readonly strokeCtx: CanvasRenderingContext2D;
  private readonly liveCtx: CanvasRenderingContext2D;

  // Offscreen scratch canvas only (never a display canvas)
  private readonly scratchCanvas: HTMLCanvasElement;
  private readonly scratchCtx: CanvasRenderingContext2D;

  private readonly callbacks: CanvasEngineCallbacks;

  private slot: number | null = null;
  private nextCounter = 1;
  private canDraw = false;
  private tool: DrawingTool = "pen";
  private color: RgbColor = { r: 24, g: 24, b: 27 };
  private width = 6;

  private confirmedLastSeq = 0;
  private confirmedOps: CommittedOp[] = [];
  private readonly confirmedByOpId = new Map<number, CommittedOp>();
  private pendingOps: PendingOp[] = [];
  private inFlightSingleOp: "undo" | "clear" | null = null;

  private hydrate: HydrateAssembly | null = null;
  private consecutiveHydrateFailures = 0;

  private resumePending: { mode: "ops" | "bundle"; toSeq: number } | null = null;
  private readonly replayedOpIdsDuringResume = new Set<number>();

  // Active local pointer drawing
  private activePointerId: number | null = null;
  private activeLocalOpId: number | null = null;
  private unsentBatchPoints: Point[] = [];
  private lastLocalPoint: Point | null = null;
  private batchFlushTimer: ReturnType<typeof setTimeout> | null = null;

  // Render deferral: dirty flag + rAF + visibilitychange (CLAUDE.md 3B)
  private dirtyCommitted = true;
  private dirtyLive = false;
  private rafId: number | null = null;
  private destroyed = false;

  private readonly onVisibilityBound: () => void;
  private readonly onPointerDownBound: (e: PointerEvent) => void;
  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerUpBound: (e: PointerEvent) => void;

  constructor(
    fillCanvas: HTMLCanvasElement,
    strokeCanvas: HTMLCanvasElement,
    liveCanvas: HTMLCanvasElement,
    callbacks: CanvasEngineCallbacks,
  ) {
    this.fillCanvas = fillCanvas;
    this.strokeCanvas = strokeCanvas;
    this.liveCanvas = liveCanvas;
    this.callbacks = callbacks;

    for (const c of [fillCanvas, strokeCanvas, liveCanvas]) {
      c.width = CANVAS_WIDTH;
      c.height = CANVAS_HEIGHT;
    }
    liveCanvas.style.touchAction = "none";

    const fCtx = fillCanvas.getContext("2d");
    const sCtx = strokeCanvas.getContext("2d");
    const lCtx = liveCanvas.getContext("2d");
    if (!fCtx || !sCtx || !lCtx) {
      throw new Error("2D canvas context unavailable");
    }
    this.fillCtx = fCtx;
    this.strokeCtx = sCtx;
    this.liveCtx = lCtx;

    this.scratchCanvas = document.createElement("canvas");
    this.scratchCanvas.width = CANVAS_WIDTH;
    this.scratchCanvas.height = CANVAS_HEIGHT;
    const scCtx = this.scratchCanvas.getContext("2d", { willReadFrequently: true });
    if (!scCtx) {
      throw new Error("Offscreen 2D canvas context unavailable");
    }
    this.scratchCtx = scCtx;

    clearCommittedLayers(this.fillCtx, this.strokeCtx);

    this.onVisibilityBound = () => {
      if (document.visibilityState === "visible" && (this.dirtyCommitted || this.dirtyLive)) {
        this.flushDraw();
      }
    };
    this.onPointerDownBound = (e) => this.handlePointerDown(e);
    this.onPointerMoveBound = (e) => this.handlePointerMove(e);
    this.onPointerUpBound = (e) => this.handlePointerUp(e);

    document.addEventListener("visibilitychange", this.onVisibilityBound);
    liveCanvas.addEventListener("pointerdown", this.onPointerDownBound);
    liveCanvas.addEventListener("pointermove", this.onPointerMoveBound);
    liveCanvas.addEventListener("pointerup", this.onPointerUpBound);
    liveCanvas.addEventListener("pointercancel", this.onPointerUpBound);
  }

  get lastSeq(): number {
    return this.confirmedLastSeq;
  }

  setIdentity(slot: number | null, nextCounter: number): void {
    this.slot = slot;
    this.nextCounter = Math.max(1, nextCounter);
  }

  setPermissions(canDraw: boolean): void {
    if (!canDraw && this.activeLocalOpId !== null) {
      this.finishActivePointerStroke();
    }
    this.canDraw = canDraw;
  }

  setTool(tool: DrawingTool): void {
    this.tool = tool;
  }

  setColor(color: RgbColor): void {
    this.color = color;
  }

  setWidth(width: number): void {
    this.width = Math.max(1, Math.min(64, Math.round(width)));
  }

  beginResume(mode: "ops" | "bundle", toSeq: number): void {
    this.replayedOpIdsDuringResume.clear();
    if (mode === "ops" && toSeq <= this.confirmedLastSeq) {
      this.reconcilePendingAfterResume();
      return;
    }
    this.resumePending = { mode, toSeq };
  }

  undoLatest(): void {
    if (!this.canDraw || this.inFlightSingleOp !== null || this.hydrate !== null) return;
    for (let i = this.confirmedOps.length - 1; i >= 0; i--) {
      const op = this.confirmedOps[i]!;
      if (op.undone) continue;
      if (op.kind === "stroke" && !op.completed) {
        this.callbacks.onNotice("Finish the current stroke before undoing.");
        return;
      }
      this.inFlightSingleOp = "undo";
      this.callbacks.sendBinary(
        encodeClientFrame({ type: FrameType.UNDO_OP, targetOpId: op.opId }),
      );
      return;
    }
  }

  clearCanvas(): void {
    if (!this.canDraw || this.inFlightSingleOp !== null || this.hydrate !== null) return;
    this.inFlightSingleOp = "clear";
    this.callbacks.sendBinary(encodeClientFrame({ type: FrameType.CLEAR_CANVAS }));
  }

  /**
   * Consumes decoded binary WebSocket messages directly (never routed through Svelte).
   */
  handleBinaryMessage(bytes: Uint8Array): void {
    if (this.destroyed) return;
    const frame = decodeServerFrame(bytes);

    if (frame.type === FrameType.HYDRATE_BUNDLE) {
      this.handleHydrateChunk(frame);
      return;
    }

    if (frame.type === FrameType.OP_REJECT) {
      this.handleOpReject(frame.opId, frame.code);
      return;
    }

    if (this.hydrate) {
      this.hydrate.queuedLive.push(frame);
      return;
    }

    this.applyLoggedFrame(frame);
  }

  private handleHydrateChunk(chunk: {
    lastSeq: number;
    chunkIndex: number;
    chunkCount: number;
    payload: Uint8Array;
  }): void {
    if (chunk.chunkIndex === 0) {
      if (this.hydrate) {
        clearTimeout(this.hydrate.watchdog);
        this.hydrate = null;
      }
      // PROTOCOL s6: chunk 0 resets all layers, confirmed log, and pending list before applying
      this.resetAllState();
      const watchdog = setTimeout(() => {
        this.triggerHydrateFailure("Hydration timed out.");
      }, HYDRATE_WATCHDOG_MS);
      this.hydrate = {
        lastSeq: chunk.lastSeq,
        chunkCount: chunk.chunkCount,
        nextExpectedIndex: 0,
        frames: [],
        queuedLive: [],
        watchdog,
      };
    }

    const h = this.hydrate;
    if (
      !h ||
      chunk.chunkIndex !== h.nextExpectedIndex ||
      chunk.lastSeq !== h.lastSeq ||
      chunk.chunkCount !== h.chunkCount
    ) {
      this.triggerHydrateFailure("Inconsistent or out-of-order hydration chunk.");
      return;
    }

    let decodedFrames: ServerLoggedFrame[];
    try {
      decodedFrames = unpackHydratePayload(chunk.payload);
    } catch {
      this.triggerHydrateFailure("Malformed hydration payload.");
      return;
    }

    h.frames.push(...decodedFrames);
    h.nextExpectedIndex++;

    if (h.nextExpectedIndex === h.chunkCount) {
      clearTimeout(h.watchdog);
      const completed = h;
      this.hydrate = null;
      this.consecutiveHydrateFailures = 0;

      for (const f of completed.frames) {
        this.applyLoggedFrame(f, true);
      }
      this.confirmedLastSeq = completed.lastSeq;
      for (const live of completed.queuedLive) {
        if (live.seq > completed.lastSeq) {
          this.applyLoggedFrame(live);
        }
      }
      if (this.resumePending?.mode === "bundle") {
        this.resumePending = null;
        this.reconcilePendingAfterResume();
      }
      this.markDirty(true, true);
    }
  }

  private triggerHydrateFailure(reason: string): void {
    if (this.hydrate) {
      clearTimeout(this.hydrate.watchdog);
      this.hydrate = null;
    }
    this.resetAllState();
    this.consecutiveHydrateFailures++;
    if (this.consecutiveHydrateFailures >= 3) {
      this.callbacks.onFatalHydrateError("Failed to synchronize canvas after 3 attempts.");
    } else {
      this.callbacks.onHydrateFailure(4002, reason);
    }
  }

  private resetAllState(): void {
    this.finishLocalPointerWithoutSending();
    this.confirmedOps = [];
    this.confirmedByOpId.clear();
    this.pendingOps = [];
    this.inFlightSingleOp = null;
    this.confirmedLastSeq = 0;
    this.markDirty(true, true);
  }

  private applyLoggedFrame(frame: ServerLoggedFrame, fromHydrate = false): void {
    if (!fromHydrate) {
      this.confirmedLastSeq = Math.max(this.confirmedLastSeq, frame.seq);
    }

    if (this.resumePending) {
      if ("opId" in frame) {
        this.replayedOpIdsDuringResume.add(frame.opId);
      }
    }

    switch (frame.type) {
      case FrameType.STROKE_START: {
        this.removePendingOp(frame.opId);
        const op: CommittedStroke = {
          kind: "stroke",
          opId: frame.opId,
          r: frame.r,
          g: frame.g,
          b: frame.b,
          width: frame.width,
          points: [{ x: frame.x, y: frame.y }],
          completed: false,
          undone: false,
        };
        this.confirmedOps.push(op);
        this.confirmedByOpId.set(op.opId, op);
        this.markDirty(true, true);
        break;
      }
      case FrameType.STROKE_BATCH: {
        const op = this.confirmedByOpId.get(frame.opId);
        if (op && op.kind === "stroke") {
          op.points.push(...frame.points);
          this.markDirty(true, false);
        }
        break;
      }
      case FrameType.STROKE_END: {
        this.removePendingOp(frame.opId);
        const op = this.confirmedByOpId.get(frame.opId);
        if (op && op.kind === "stroke") {
          op.completed = true;
        }
        // Synthetic STROKE_END for a locally-still-open stroke: stop sending (PROTOCOL s5)
        if (this.activeLocalOpId === frame.opId) {
          this.finishLocalPointerWithoutSending();
        }
        this.markDirty(true, true);
        break;
      }
      case FrameType.FLOOD_FILL_SPANS: {
        this.removePendingOp(frame.opId);
        const op: CommittedFill = {
          kind: "fill",
          opId: frame.opId,
          r: frame.r,
          g: frame.g,
          b: frame.b,
          spans: frame.spans.map((s) => ({ ...s })),
          undone: false,
        };
        this.confirmedOps.push(op);
        this.confirmedByOpId.set(op.opId, op);
        this.markDirty(true, false);
        break;
      }
      case FrameType.UNDO_OP: {
        this.inFlightSingleOp = null;
        const op = this.confirmedByOpId.get(frame.targetOpId);
        if (op) {
          op.undone = true;
          this.markDirty(true, false);
        }
        break;
      }
      case FrameType.CLEAR_CANVAS: {
        this.inFlightSingleOp = null;
        this.finishLocalPointerWithoutSending();
        this.confirmedOps = [];
        this.confirmedByOpId.clear();
        this.pendingOps = [];
        this.markDirty(true, true);
        break;
      }
    }

    if (
      !fromHydrate &&
      this.resumePending?.mode === "ops" &&
      frame.seq >= this.resumePending.toSeq
    ) {
      this.resumePending = null;
      this.reconcilePendingAfterResume();
    }
  }

  private handleOpReject(opId: number, code: OpRejectCodeValue): void {
    const hadPending = this.removePendingOp(opId);
    if (this.activeLocalOpId === opId) {
      this.finishLocalPointerWithoutSending();
    }
    if (opId === 0 || (!hadPending && this.inFlightSingleOp !== null)) {
      this.inFlightSingleOp = null;
    }

    if (hadPending) {
      // Rebuild layers from confirmed log + remaining pending ops (PROTOCOL s5 E2)
      this.markDirty(true, true);
    }

    if (code === OpRejectCode.RATE_LIMITED) {
      this.callbacks.onNotice("Drawing rate limit reached; slow down slightly.");
    } else if (code === OpRejectCode.BAD_STATE || code === OpRejectCode.NOT_PERMITTED) {
      this.callbacks.onNotice("Action not permitted right now.");
    } else if (code === OpRejectCode.LIMIT_EXCEEDED) {
      this.callbacks.onNotice("Canvas or stroke limit reached.");
    }
  }

  private reconcilePendingAfterResume(): void {
    if (this.pendingOps.length === 0) return;
    const before = this.pendingOps.length;
    this.pendingOps = this.pendingOps.filter((p) => this.replayedOpIdsDuringResume.has(p.opId));
    if (this.pendingOps.length !== before) {
      this.markDirty(true, true);
    }
    this.replayedOpIdsDuringResume.clear();
  }

  private removePendingOp(opId: number): boolean {
    const idx = this.pendingOps.findIndex((p) => p.opId === opId);
    if (idx === -1) return false;
    this.pendingOps.splice(idx, 1);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Pointer input & optimistic local rendering
  // ---------------------------------------------------------------------------

  private toCanvasPoint(e: PointerEvent): Point {
    const rect = this.liveCanvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? CANVAS_WIDTH / rect.width : 1;
    const scaleY = rect.height > 0 ? CANVAS_HEIGHT / rect.height : 1;
    const x = Math.max(0, Math.min(CANVAS_WIDTH - 1, Math.floor((e.clientX - rect.left) * scaleX)));
    const y = Math.max(0, Math.min(CANVAS_HEIGHT - 1, Math.floor((e.clientY - rect.top) * scaleY)));
    return { x, y };
  }

  private nextOpId(): number | null {
    if (this.slot === null || this.nextCounter > 0xffffff) {
      this.callbacks.onNotice("Cannot draw: no op slot available until canvas clear.");
      return null;
    }
    const id = makeOpId(this.slot, this.nextCounter);
    this.nextCounter++;
    return id;
  }

  private handlePointerDown(e: PointerEvent): void {
    if (!this.canDraw || e.button !== 0 || this.hydrate !== null) return;
    if (this.activeLocalOpId !== null) return;

    const pt = this.toCanvasPoint(e);

    if (this.tool === "fill") {
      this.performLocalFloodFill(pt.x, pt.y);
      return;
    }

    const opId = this.nextOpId();
    if (opId === null) return;

    this.liveCanvas.setPointerCapture(e.pointerId);
    this.activePointerId = e.pointerId;
    this.activeLocalOpId = opId;
    this.lastLocalPoint = pt;
    this.unsentBatchPoints = [];

    const pending: PendingStroke = {
      kind: "stroke",
      opId,
      r: this.color.r,
      g: this.color.g,
      b: this.color.b,
      width: this.width,
      points: [pt],
      ended: false,
    };
    this.pendingOps.push(pending);
    this.markDirty(false, true);

    this.callbacks.sendBinary(
      encodeClientFrame({
        type: FrameType.STROKE_START,
        opId,
        r: this.color.r,
        g: this.color.g,
        b: this.color.b,
        width: this.width,
        x: pt.x,
        y: pt.y,
      }),
    );
  }

  private handlePointerMove(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId || this.activeLocalOpId === null) return;
    const coalesced = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];
    const events = coalesced.length > 0 ? coalesced : [e];
    const pending = this.pendingOps.find(
      (p): p is PendingStroke => p.kind === "stroke" && p.opId === this.activeLocalOpId,
    );

    let added = false;
    for (const ev of events) {
      const pt = this.toCanvasPoint(ev);
      if (this.lastLocalPoint && this.lastLocalPoint.x === pt.x && this.lastLocalPoint.y === pt.y) {
        continue;
      }
      this.lastLocalPoint = pt;
      this.unsentBatchPoints.push(pt);
      pending?.points.push(pt);
      added = true;
      if (this.unsentBatchPoints.length >= MAX_STROKE_BATCH_POINTS) {
        this.flushUnsentBatch();
      }
    }

    if (added) {
      this.markDirty(false, true);
      if (this.unsentBatchPoints.length > 0 && this.batchFlushTimer === null) {
        this.batchFlushTimer = setTimeout(() => {
          this.batchFlushTimer = null;
          this.flushUnsentBatch();
        }, 16);
      }
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId) return;
    if (this.liveCanvas.hasPointerCapture(e.pointerId)) {
      this.liveCanvas.releasePointerCapture(e.pointerId);
    }
    this.finishActivePointerStroke();
  }

  private flushUnsentBatch(): void {
    if (this.activeLocalOpId === null || this.unsentBatchPoints.length === 0) return;
    while (this.unsentBatchPoints.length > 0) {
      const chunk = this.unsentBatchPoints.splice(0, MAX_STROKE_BATCH_POINTS);
      this.callbacks.sendBinary(
        encodeClientFrame({
          type: FrameType.STROKE_BATCH,
          opId: this.activeLocalOpId,
          points: chunk,
        }),
      );
    }
  }

  private finishActivePointerStroke(): void {
    if (this.batchFlushTimer !== null) {
      clearTimeout(this.batchFlushTimer);
      this.batchFlushTimer = null;
    }
    const opId = this.activeLocalOpId;
    if (opId === null) return;
    this.flushUnsentBatch();
    const pending = this.pendingOps.find(
      (p): p is PendingStroke => p.kind === "stroke" && p.opId === opId,
    );
    if (pending) pending.ended = true;

    this.activePointerId = null;
    this.activeLocalOpId = null;
    this.lastLocalPoint = null;
    this.callbacks.sendBinary(encodeClientFrame({ type: FrameType.STROKE_END, opId }));
  }

  private finishLocalPointerWithoutSending(): void {
    if (this.batchFlushTimer !== null) {
      clearTimeout(this.batchFlushTimer);
      this.batchFlushTimer = null;
    }
    this.activePointerId = null;
    this.activeLocalOpId = null;
    this.lastLocalPoint = null;
    this.unsentBatchPoints = [];
  }

  private performLocalFloodFill(seedX: number, seedY: number): void {
    // Ensure committed layers are current before reading offscreen composite (D-001)
    if (this.dirtyCommitted) {
      this.redrawCommittedLayers();
      this.dirtyCommitted = false;
    }

    this.scratchCtx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    this.scratchCtx.drawImage(this.fillCanvas, 0, 0);
    this.scratchCtx.drawImage(this.strokeCanvas, 0, 0);
    // Also apply any pending fills/strokes on scratch so rapid local fills chain accurately
    for (const p of this.pendingOps) {
      if (p.kind === "fill") {
        rasterizeFillSpans(this.scratchCtx, p.r, p.g, p.b, p.spans);
      } else {
        rasterizeStroke(this.scratchCtx, p.r, p.g, p.b, p.width, p.points);
      }
    }

    const img = this.scratchCtx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    const res = computeFloodFillSpansFromPixels(
      img.data,
      seedX,
      seedY,
      this.color.r,
      this.color.g,
      this.color.b,
    );
    if (!res.ok) {
      if (res.reason === "TOO_COMPLEX") {
        this.callbacks.onNotice("Area is too complex to fill (over 8,000 spans).");
      }
      return;
    }

    const opId = this.nextOpId();
    if (opId === null) return;

    this.pendingOps.push({
      kind: "fill",
      opId,
      r: this.color.r,
      g: this.color.g,
      b: this.color.b,
      spans: res.spans,
    });
    this.markDirty(true, false);

    this.callbacks.sendBinary(
      encodeClientFrame({
        type: FrameType.FLOOD_FILL_SPANS,
        opId,
        r: this.color.r,
        g: this.color.g,
        b: this.color.b,
        spans: res.spans,
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // Layer rendering (dirty flag + rAF + visibilitychange)
  // ---------------------------------------------------------------------------

  private markDirty(committed: boolean, live: boolean): void {
    if (committed) this.dirtyCommitted = true;
    if (live) this.dirtyLive = true;
    if (this.rafId === null && !this.destroyed) {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.flushDraw();
      });
    }
  }

  private flushDraw(): void {
    if (this.destroyed) return;
    if (this.dirtyCommitted) {
      this.redrawCommittedLayers();
      this.dirtyCommitted = false;
    }
    if (this.dirtyLive) {
      this.redrawLiveLayer();
      this.dirtyLive = false;
    }
  }

  private redrawCommittedLayers(): void {
    clearCommittedLayers(this.fillCtx, this.strokeCtx);
    for (const op of this.confirmedOps) {
      if (op.undone) continue;
      if (op.kind === "fill") {
        rasterizeFillSpans(this.fillCtx, op.r, op.g, op.b, op.spans);
      } else {
        rasterizeStroke(this.strokeCtx, op.r, op.g, op.b, op.width, op.points);
      }
    }
    for (const op of this.pendingOps) {
      if (op.kind === "fill") {
        rasterizeFillSpans(this.fillCtx, op.r, op.g, op.b, op.spans);
      }
    }
  }

  private redrawLiveLayer(): void {
    this.liveCtx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    for (const op of this.pendingOps) {
      if (op.kind === "stroke") {
        rasterizeStroke(this.liveCtx, op.r, op.g, op.b, op.width, op.points);
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.batchFlushTimer !== null) {
      clearTimeout(this.batchFlushTimer);
      this.batchFlushTimer = null;
    }
    if (this.hydrate) {
      clearTimeout(this.hydrate.watchdog);
      this.hydrate = null;
    }
    document.removeEventListener("visibilitychange", this.onVisibilityBound);
    this.liveCanvas.removeEventListener("pointerdown", this.onPointerDownBound);
    this.liveCanvas.removeEventListener("pointermove", this.onPointerMoveBound);
    this.liveCanvas.removeEventListener("pointerup", this.onPointerUpBound);
    this.liveCanvas.removeEventListener("pointercancel", this.onPointerUpBound);
  }
}
