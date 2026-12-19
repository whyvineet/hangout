export type SfxKind = "correct" | "turn" | "end" | "tick" | "pop";

let ctx: AudioContext | null = null;

function audio(): AudioContext | null {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    return ctx;
  } catch {
    return null;
  }
}

function beep(c: AudioContext, freq: number, start: number, dur: number, gain = 0.12): void {
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = "triangle";
  osc.frequency.value = freq;
  g.gain.setValueAtTime(0, c.currentTime + start);
  g.gain.linearRampToValueAtTime(gain, c.currentTime + start + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + start + dur);
  osc.connect(g).connect(c.destination);
  osc.start(c.currentTime + start);
  osc.stop(c.currentTime + start + dur + 0.02);
}

const NOTES: Record<SfxKind, readonly (readonly [number, number, number])[]> = {
  correct: [
    [660, 0, 0.12],
    [880, 0.1, 0.12],
    [1175, 0.2, 0.2],
  ],
  turn: [
    [440, 0, 0.1],
    [587, 0.1, 0.16],
  ],
  end: [
    [523, 0, 0.14],
    [392, 0.14, 0.22],
  ],
  tick: [[880, 0, 0.05]],
  pop: [[700, 0, 0.06]],
};

export function playSfx(kind: SfxKind): void {
  const c = audio();
  if (!c) return;
  for (const [freq, start, dur] of NOTES[kind]) beep(c, freq, start, dur);
}
