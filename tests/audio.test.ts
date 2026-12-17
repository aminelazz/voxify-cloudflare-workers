import { describe, expect, it } from 'vitest';
import { findSilenceSplitSample } from '../src/client/audio';

describe('findSilenceSplitSample', () => {
  it('picks the quiet pause window near the target split point instead of loud speech', () => {
    const sampleRate = 1000; // 1kHz for fast, deterministic test buffer
    const totalSec = 120;
    const samples = new Float32Array(totalSec * sampleRate);

    // Fill entire clip with continuous speech-like signal
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.6 * Math.sin(i * 0.25);
    }

    // Insert a 400ms quiet pause at 86.0s - 86.4s (within the 90s - 12s..+8s search window)
    for (let i = 86_000; i < 86_400; i++) {
      samples[i] = 0;
    }

    const splitSample = findSilenceSplitSample(samples, sampleRate, 0, 90_000);
    expect(splitSample).toBeGreaterThanOrEqual(86_000);
    expect(splitSample).toBeLessThanOrEqual(86_400);
  });
});
