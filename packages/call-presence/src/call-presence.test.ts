import { describe, expect, it } from "vitest";
import { ChirpDetector, chunkAt, loudnessForFrame, toneFor } from "./audio.ts";
import { decodeStrip, FRAME_HEIGHT, FRAME_WIDTH, MASK_HEIGHT } from "./frame-id.ts";
import { referenceLuma, Scene } from "./scene.ts";
import { ssim } from "./ssim.ts";

describe("bit strip", () => {
  it("round-trips frame id and send time through the I420 conversion", () => {
    const scene = new Scene();
    const sendMs = 1_796_165_123_456;
    scene.draw(123_456, toneFor(1), sendMs, "t");
    const luma = scene.toI420().subarray(0, FRAME_WIDTH * FRAME_HEIGHT);
    expect(decodeStrip(luma, FRAME_WIDTH, FRAME_HEIGHT)).toEqual({ id: 123_456, sendMs: sendMs % 2 ** 32 });
  });

  it("survives a noisy, blurred copy (a stand-in for lossy coding)", () => {
    const scene = new Scene();
    scene.draw(0xdeadbeef >>> 1, toneFor(0), 4_000_000_000, "t");
    const luma = Uint8Array.from(scene.toI420().subarray(0, FRAME_WIDTH * FRAME_HEIGHT));
    let seed = 7;
    for (let i = 0; i < luma.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      luma[i] = Math.max(0, Math.min(255, luma[i] + ((seed >>> 24) % 41) - 20));
    }
    expect(decodeStrip(luma, FRAME_WIDTH, FRAME_HEIGHT).id).toBe(0xdeadbeef >>> 1);
  });
});

describe("deterministic renderer", () => {
  it("regenerates frame N exactly below the masked band, whatever the send time", () => {
    const a = new Scene();
    const b = new Scene();
    a.draw(300, toneFor(2), 111, "one");
    const fromSender = a.toI420().subarray(0, FRAME_WIDTH * FRAME_HEIGHT);
    const ref = referenceLuma(b, 300, toneFor(2));
    expect(ssim(fromSender, ref, FRAME_WIDTH, FRAME_HEIGHT, MASK_HEIGHT)).toBeCloseTo(1, 10);
    expect(ssim(referenceLuma(b, 301, toneFor(2)), ref, FRAME_WIDTH, FRAME_HEIGHT, MASK_HEIGHT)).toBeLessThan(0.999);
  });
});

describe("audio", () => {
  it("derives loudness from the same samples it sends", () => {
    // A frame under a sweep is louder than one between sweeps.
    expect(loudnessForFrame(1, toneFor(0))).toBeGreaterThan(loudnessForFrame(20, toneFor(0)));
  });

  it("detects a sweep onset with its delay against the 2 s grid", () => {
    const detector = new ChirpDetector();
    for (let chunk = 0; chunk < 400; chunk++) detector.push(chunkAt(chunk, toneFor(1)), 1_000_000 * 2 + chunk * 10 + 37);
    // Sweeps start at chunks 0, 200: delay is the 37 ms offset plus up to a few chunks.
    expect(detector.delays.length).toBe(2);
    for (const d of detector.delays) expect(d).toBeGreaterThanOrEqual(37);
    for (const d of detector.delays) expect(d).toBeLessThan(37 + 50);
  });
});
