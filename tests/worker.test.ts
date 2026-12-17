import { describe, expect, it, vi } from 'vitest';
import { app, MAX_CHUNK_BYTES, WHISPER_MODEL, type Env } from '../src/worker/index';

function createMockEnv(
  aiImpl: (model: string, input: Record<string, unknown>) => Promise<unknown>,
  accessToken?: string,
): Env {
  return {
    AI: {
      run: vi.fn(aiImpl),
    } as unknown as Ai,
    ACCESS_TOKEN: accessToken,
  };
}

describe('Worker API', () => {
  it('GET /api/config reports authRequired accurately', async () => {
    const publicEnv = createMockEnv(async () => ({}));
    const res1 = await app.request('/api/config', {}, publicEnv);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      authRequired: false,
      model: WHISPER_MODEL,
      maxChunkBytes: MAX_CHUNK_BYTES,
    });

    const protectedEnv = createMockEnv(async () => ({}), 'secret-pass');
    const res2 = await app.request('/api/config', {}, protectedEnv);
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { authRequired: boolean };
    expect(body2.authRequired).toBe(true);
  });

  it('POST /api/transcribe enforces optional ACCESS_TOKEN', async () => {
    const env = createMockEnv(async () => ({ segments: [] }), 'anime-secret');
    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'clip.wav');

    const unauthorized = await app.request(
      '/api/transcribe',
      { method: 'POST', body: form },
      env,
    );
    expect(unauthorized.status).toBe(401);

    const form2 = new FormData();
    form2.append('audio', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'clip.wav');
    const authorized = await app.request(
      '/api/transcribe',
      {
        method: 'POST',
        headers: { 'X-Access-Token': 'anime-secret' },
        body: form2,
      },
      env,
    );
    expect(authorized.status).toBe(200);
  });

  it('POST /api/transcribe forwards Whisper parameters and normalizes segments', async () => {
    const runSpy = vi.fn(async () => ({
      text: 'テストです',
      segments: [{ start: 0.25, end: 1.8, text: ' テストです ' }],
      transcription_info: { language: 'ja', duration: 2.0 },
    }));
    const env = { AI: { run: runSpy } } as unknown as Env;

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' }), 'ep01.wav');
    form.append('task', 'transcribe');
    form.append('language', 'ja');
    form.append('vad_filter', 'true');
    form.append('initial_prompt', 'Frieren, Fern');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      segments: [{ start: 0.25, end: 1.8, text: 'テストです' }],
      text: 'テストです',
      detectedLanguage: 'ja',
      duration: 2.0,
    });

    expect(runSpy).toHaveBeenCalledWith(
      WHISPER_MODEL,
      expect.objectContaining({
        task: 'transcribe',
        language: 'ja',
        vad_filter: true,
        initial_prompt: 'Frieren, Fern',
        audio: btoa('RIFF'),
      }),
    );
  });

  it('POST /api/transcribe falls back to VTT parsing when segments array is absent', async () => {
    const env = createMockEnv(async () => ({
      vtt: 'WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nやった！',
    }));

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'clip.wav');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { segments: Array<{ start: number; end: number; text: string }> };
    expect(body.segments).toEqual([{ start: 0.5, end: 2.0, text: 'やった！' }]);
  });

  it('POST /api/transcribe rejects missing or empty audio', async () => {
    const env = createMockEnv(async () => ({}));
    const emptyForm = new FormData();
    const res = await app.request('/api/transcribe', { method: 'POST', body: emptyForm }, env);
    expect(res.status).toBe(400);
  });

  it('POST /api/transcribe rejects chunks exceeding 5 MB with 413', async () => {
    const env = createMockEnv(async () => ({}));
    const oversized = new Uint8Array(MAX_CHUNK_BYTES + 1);
    const form = new FormData();
    form.append('audio', new Blob([oversized], { type: 'audio/wav' }), 'huge.wav');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(413);
  });

  it('POST /api/transcribe enforces optional RATE_LIMITER binding', async () => {
    const limitSpy = vi.fn(async () => ({ success: false }));
    const env: Env = {
      ...createMockEnv(async () => ({ segments: [] })),
      RATE_LIMITER: { limit: limitSpy },
    };

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'clip.wav');

    const res = await app.request(
      '/api/transcribe',
      {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.10' },
        body: form,
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(limitSpy).toHaveBeenCalledWith({ key: '203.0.113.10' });
  });

  it('POST /api/transcribe logs raw AI error and returns sanitized 502', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = createMockEnv(async () => {
      throw new Error('Internal upstream stack trace secret');
    });

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'clip.wav');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Transcription service failed. Please try again later.');
    expect(body.error).not.toContain('secret');
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});
