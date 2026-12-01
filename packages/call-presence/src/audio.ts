/**
 * Deterministic test audio: 48 kHz mono. A per-participant tone with a slow
 * loudness envelope (so the glyph's ripple moves), and a 100 ms upward
 * sweep ("chirp") starting at every multiple of 2 s after the shared start,
 * which the shared start places on a multiple of 2000 ms of epoch time. A
 * receiver finds each sweep's onset and compares it with that known time.
 * Every sample is a pure function of its index, so the renderer can derive
 * the loudness of any frame without running a clock.
 */

export const SAMPLE_RATE = 48_000;
export const CHUNK = 480; // 10 ms
export const CHIRP_PERIOD_S = 2;
export const CHIRP_LEN_S = 0.1;
export const FPS = 15;

/** Tone for participant `index`: apart from each other and from the sweep band. */
export const toneFor = (index: number): number => 300 + 80 * index;

export function sampleAt(n: number, toneHz: number): number {
  const t = n / SAMPLE_RATE;
  const envelope = 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.7 * t);
  let v = 0.25 * envelope * Math.sin(2 * Math.PI * toneHz * t);
  const p = t % CHIRP_PERIOD_S;
  if (p < CHIRP_LEN_S) {
    v += 0.4 * Math.sin((Math.PI * p) / CHIRP_LEN_S) * Math.sin(2 * Math.PI * (1600 * p + 0.5 * 8000 * p * p));
  }
  return v;
}

export function chunkAt(chunk: number, toneHz: number): Int16Array {
  const out = new Int16Array(CHUNK);
  for (let i = 0; i < CHUNK; i++) out[i] = Math.round(sampleAt(chunk * CHUNK + i, toneHz) * 32767);
  return out;
}

/** RMS loudness of the audio under video frame `id`, scaled to about 0..1. */
export function loudnessForFrame(id: number, toneHz: number): number {
  const per = SAMPLE_RATE / FPS;
  const from = Math.floor(id * per);
  const to = Math.floor((id + 1) * per);
  let sum = 0;
  for (let n = from; n < to; n++) sum += sampleAt(n, toneHz) ** 2;
  return Math.min(1, Math.sqrt(sum / (to - from)) / 0.3);
}

function goertzel(samples: Int16Array, hz: number): number {
  const w = (2 * Math.PI * hz) / SAMPLE_RATE;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (const x of samples) {
    const s0 = x + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/** Energy of a 10 ms chunk inside the sweep band (1.8, 2.0, 2.2 kHz) relative to its total energy. */
export function sweepRatio(samples: Int16Array): number {
  let total = 0;
  for (const x of samples) total += x * x;
  if (total < 1e6) return 0;
  const band = [1800, 2000, 2200].reduce((s, hz) => s + goertzel(samples, hz), 0);
  return (band * 2) / (samples.length * total);
}

/** Magnitude of `hz` in `samples`, for telling the tones apart. */
export const toneMagnitude = (samples: Int16Array, hz: number): number => Math.sqrt(Math.max(0, goertzel(samples, hz)));

/**
 * Finds sweep onsets in a stream of 10 ms chunks and returns each one's
 * delay: the chunk's arrival time minus the sweep's scheduled epoch time.
 */
export class ChirpDetector {
  delays: number[] = [];
  private lastOnset = -Infinity;

  push(samples: Int16Array, arrivalEpochMs: number): void {
    // The sweep leaves the band between bins, so one sweep makes several hot chunks: one onset per period.
    if (arrivalEpochMs - this.lastOnset < 1000 || sweepRatio(samples) <= 0.25) return;
    this.lastOnset = arrivalEpochMs;
    const k = Math.round(arrivalEpochMs / (CHIRP_PERIOD_S * 1000));
    this.delays.push(arrivalEpochMs - k * CHIRP_PERIOD_S * 1000);
  }
}
