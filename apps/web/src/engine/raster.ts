import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  type FillSpan,
  MAX_FILL_SPANS,
  type Point,
} from "@hangout/protocol";

export function rgbCss(r: number, g: number, b: number): string {
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Renders a stroke polyline onto a 2D context following PROTOCOL.md s11:
 * - straight segments between points in order
 * - pixel-center convention (x + 0.5, y + 0.5)
 * - round caps & round joins, lineWidth = diameter
 * - single point or zero-length polyline draws a filled circle of diameter width
 */
export function rasterizeStroke(
  ctx: CanvasRenderingContext2D,
  r: number,
  g: number,
  b: number,
  width: number,
  points: readonly Point[],
): void {
  if (points.length === 0) return;
  const color = rgbCss(r, g, b);
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const first = points[0]!;
  let allSame = true;
  for (let i = 1; i < points.length; i++) {
    const p = points[i]!;
    if (p.x !== first.x || p.y !== first.y) {
      allSame = false;
      break;
    }
  }

  if (allSame) {
    ctx.beginPath();
    ctx.arc(first.x + 0.5, first.y + 0.5, width / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(first.x + 0.5, first.y + 0.5);
    for (let i = 1; i < points.length; i++) {
      const p = points[i]!;
      ctx.lineTo(p.x + 0.5, p.y + 0.5);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Paints baked canonical RLE spans literally onto fillLayer (source-over).
 */
export function rasterizeFillSpans(
  ctx: CanvasRenderingContext2D,
  r: number,
  g: number,
  b: number,
  spans: readonly FillSpan[],
): void {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = rgbCss(r, g, b);
  for (const span of spans) {
    ctx.fillRect(span.x0, span.y, span.len, 1);
  }
  ctx.restore();
}

export function clearCommittedLayers(
  fillCtx: CanvasRenderingContext2D,
  strokeCtx: CanvasRenderingContext2D,
): void {
  fillCtx.save();
  fillCtx.globalCompositeOperation = "source-over";
  fillCtx.fillStyle = "#ffffff";
  fillCtx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  fillCtx.restore();

  strokeCtx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
}

export type ComputeFillResult =
  | { readonly ok: true; readonly spans: FillSpan[] }
  | { readonly ok: false; readonly reason: "NO_OP" | "TOO_COMPLEX" };

const FILL_TOLERANCE = 24;

function matchesSeed(
  data: Uint8ClampedArray,
  idx4: number,
  tr: number,
  tg: number,
  tb: number,
  ta: number,
): boolean {
  return (
    Math.abs(data[idx4]! - tr) <= FILL_TOLERANCE &&
    Math.abs(data[idx4 + 1]! - tg) <= FILL_TOLERANCE &&
    Math.abs(data[idx4 + 2]! - tb) <= FILL_TOLERANCE &&
    Math.abs(data[idx4 + 3]! - ta) <= FILL_TOLERANCE
  );
}

/**
 * Non-recursive scanline flood fill computed on an offscreen composite of
 * fillLayer + strokeLayer (D-001, D-002). Returns canonical sorted maximal spans.
 */
export function computeFloodFillSpansFromPixels(
  pixels: Uint8ClampedArray,
  seedX: number,
  seedY: number,
  fillR: number,
  fillG: number,
  fillB: number,
): ComputeFillResult {
  if (seedX < 0 || seedX >= CANVAS_WIDTH || seedY < 0 || seedY >= CANVAS_HEIGHT) {
    return { ok: false, reason: "NO_OP" };
  }

  const seedIdx4 = (seedY * CANVAS_WIDTH + seedX) * 4;
  const tr = pixels[seedIdx4]!;
  const tg = pixels[seedIdx4 + 1]!;
  const tb = pixels[seedIdx4 + 2]!;
  const ta = pixels[seedIdx4 + 3]!;

  if (tr === fillR && tg === fillG && tb === fillB && ta === 255) {
    return { ok: false, reason: "NO_OP" };
  }

  const visited = new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT);
  const stackX = new Int32Array(CANVAS_WIDTH * CANVAS_HEIGHT);
  const stackY = new Int32Array(CANVAS_WIDTH * CANVAS_HEIGHT);
  let sp = 0;
  stackX[sp] = seedX;
  stackY[sp] = seedY;
  sp++;

  const canFill = (x: number, y: number): boolean => {
    const p = y * CANVAS_WIDTH + x;
    if (visited[p] !== 0) return false;
    return matchesSeed(pixels, p * 4, tr, tg, tb, ta);
  };

  while (sp > 0) {
    sp--;
    const x = stackX[sp]!;
    const y = stackY[sp]!;
    if (!canFill(x, y)) continue;

    let lx = x;
    while (lx > 0 && canFill(lx - 1, y)) lx--;
    let rx = x;
    while (rx < CANVAS_WIDTH - 1 && canFill(rx + 1, y)) rx++;

    const rowOffset = y * CANVAS_WIDTH;
    for (let cx = lx; cx <= rx; cx++) {
      visited[rowOffset + cx] = 1;
    }

    if (y > 0) {
      let addedAbove = false;
      for (let cx = lx; cx <= rx; cx++) {
        if (canFill(cx, y - 1)) {
          if (!addedAbove) {
            stackX[sp] = cx;
            stackY[sp] = y - 1;
            sp++;
            addedAbove = true;
          }
        } else {
          addedAbove = false;
        }
      }
    }

    if (y < CANVAS_HEIGHT - 1) {
      let addedBelow = false;
      for (let cx = lx; cx <= rx; cx++) {
        if (canFill(cx, y + 1)) {
          if (!addedBelow) {
            stackX[sp] = cx;
            stackY[sp] = y + 1;
            sp++;
            addedBelow = true;
          }
        } else {
          addedBelow = false;
        }
      }
    }
  }

  // Extract canonical maximal row-sorted spans
  const spans: FillSpan[] = [];
  for (let y = 0; y < CANVAS_HEIGHT; y++) {
    const rowOffset = y * CANVAS_WIDTH;
    let x = 0;
    while (x < CANVAS_WIDTH) {
      while (x < CANVAS_WIDTH && visited[rowOffset + x] === 0) x++;
      if (x >= CANVAS_WIDTH) break;
      const x0 = x;
      while (x < CANVAS_WIDTH && visited[rowOffset + x] === 1) x++;
      spans.push({ y, x0, len: x - x0 });
      if (spans.length > MAX_FILL_SPANS) {
        return { ok: false, reason: "TOO_COMPLEX" };
      }
    }
  }

  if (spans.length === 0) {
    return { ok: false, reason: "NO_OP" };
  }
  return { ok: true, spans };
}
