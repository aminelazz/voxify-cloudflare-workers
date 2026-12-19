import { describe, expect, it, vi } from 'vitest';
import {
  app,
  MAX_CHUNK_BYTES,
  normalizeWhisperOutput,
  TRANSLATION_FALLBACK_MODEL,
  TRANSLATION_LLM_MODEL,
  WHISPER_MODEL,
  type Env,
} from '../src/worker/index';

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

  it('POST /api/transcribe with task=translate always transcribes with Whisper then translates segments 1-to-1 via Gemma 4', async () => {
    const runSpy = vi.fn(async (model: string, _input: Record<string, unknown>) => {
      if (model === WHISPER_MODEL) {
        return {
          text: '君の名前は？ 俺はフリーレン。 行くぞ！',
          segments: [
            { start: 0.5, end: 2.0, text: '君の名前は？' },
            { start: 2.4, end: 4.1, text: '俺はフリーレン。' },
            { start: 4.8, end: 5.9, text: '行くぞ！' },
          ],
          transcription_info: { language: 'ja', duration: 6.0 },
        };
      }
      if (model === TRANSLATION_LLM_MODEL) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  translations: [
                    { id: 0, text: "What's your name?" },
                    { id: 1, text: "I'm Frieren." },
                    { id: 2, text: "Let's go!" },
                  ],
                }),
              },
            },
          ],
        };
      }
      throw new Error(`Unexpected model: ${model}`);
    });
    const env = { AI: { run: runSpy } } as unknown as Env;

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'ep01.wav');
    form.append('task', 'translate');
    form.append('language', 'ja');
    form.append('initial_prompt', 'Frieren, Fern');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      segments: [
        { start: 0.5, end: 2.0, text: "What's your name?" },
        { start: 2.4, end: 4.1, text: "I'm Frieren." },
        { start: 4.8, end: 5.9, text: "Let's go!" },
      ],
      text: "What's your name? I'm Frieren. Let's go!",
      detectedLanguage: 'ja',
      duration: 6.0,
    });

    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(runSpy.mock.calls[0][0]).toBe(WHISPER_MODEL);
    expect(runSpy.mock.calls[0][1]).toMatchObject({
      task: 'transcribe',
      language: 'ja',
      initial_prompt: 'Frieren, Fern',
    });

    expect(runSpy.mock.calls[1][0]).toBe(TRANSLATION_LLM_MODEL);
    const llmInput = runSpy.mock.calls[1][1] as {
      messages: Array<{ role: string; content: string }>;
      chat_template_kwargs?: { enable_thinking?: boolean };
      response_format?: { type?: string };
    };
    expect(llmInput.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(llmInput.response_format).toEqual({ type: 'json_object' });
    expect(llmInput.messages[0].content).toContain('Frieren, Fern');
  });

  it('falls back to M2M100 for all segments when Gemma 4 throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runSpy = vi.fn(async (model: string, input: Record<string, unknown>) => {
      if (model === WHISPER_MODEL) {
        return {
          text: 'おはよう またね',
          segments: [
            { start: 0.0, end: 1.2, text: 'おはよう' },
            { start: 1.5, end: 2.5, text: 'またね' },
          ],
          transcription_info: { language: 'ja', duration: 3.0 },
        };
      }
      if (model === TRANSLATION_LLM_MODEL) {
        throw new Error('Gemma 4 temporarily unavailable');
      }
      if (model === TRANSLATION_FALLBACK_MODEL) {
        const map: Record<string, string> = {
          おはよう: 'Good morning',
          またね: 'See you later',
        };
        return { translated_text: map[String(input.text)] ?? '' };
      }
      throw new Error(`Unexpected model: ${model}`);
    });
    const env = { AI: { run: runSpy } } as unknown as Env;

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'clip.wav');
    form.append('task', 'translate');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      segments: [
        { start: 0.0, end: 1.2, text: 'Good morning' },
        { start: 1.5, end: 2.5, text: 'See you later' },
      ],
      text: 'Good morning See you later',
      detectedLanguage: 'ja',
      duration: 3.0,
    });

    const m2mCalls = runSpy.mock.calls.filter(([m]) => m === TRANSLATION_FALLBACK_MODEL);
    expect(m2mCalls).toHaveLength(2);
    expect(m2mCalls[0][1]).toMatchObject({ source_lang: 'ja', target_lang: 'en' });
    warnSpy.mockRestore();
  });

  it('keeps valid LLM translations and falls back to M2M100 only for omitted IDs', async () => {
    const runSpy = vi.fn(async (model: string, _input: Record<string, unknown>) => {
      if (model === WHISPER_MODEL) {
        return {
          text: '行くぞ わかった',
          segments: [
            { start: 0.0, end: 1.0, text: '行くぞ' },
            { start: 1.2, end: 2.2, text: 'わかった' },
          ],
          transcription_info: { language: 'ja', duration: 2.5 },
        };
      }
      if (model === TRANSLATION_LLM_MODEL) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                content: '```json\n{"translations":[{"id":0,"text":"Let\'s move out!"}]}\n```',
              },
            },
          ],
        };
      }
      if (model === TRANSLATION_FALLBACK_MODEL) {
        return { translated_text: 'Got it' };
      }
      throw new Error(`Unexpected model: ${model}`);
    });
    const env = { AI: { run: runSpy } } as unknown as Env;

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'clip.wav');
    form.append('task', 'translate');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      segments: [
        { start: 0.0, end: 1.0, text: "Let's move out!" },
        { start: 1.2, end: 2.2, text: 'Got it' },
      ],
      text: "Let's move out! Got it",
      detectedLanguage: 'ja',
      duration: 2.5,
    });

    const m2mCalls = runSpy.mock.calls.filter(([m]) => m === TRANSLATION_FALLBACK_MODEL);
    expect(m2mCalls).toHaveLength(1);
    expect(m2mCalls[0][1]).toMatchObject({ text: 'わかった', source_lang: 'ja', target_lang: 'en' });
  });

  it('returns sanitized 502 instead of untranslated text when both LLM and M2M100 fail', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const runSpy = vi.fn(async (model: string) => {
      if (model === WHISPER_MODEL) {
        return {
          text: 'こんにちは',
          segments: [{ start: 0, end: 1, text: 'こんにちは' }],
          transcription_info: { language: 'ja', duration: 1 },
        };
      }
      throw new Error('upstream failure');
    });
    const env = { AI: { run: runSpy } } as unknown as Env;

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'clip.wav');
    form.append('task', 'translate');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Transcription service failed. Please try again later.',
    });
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('skips translation when Whisper detects English with Latin text only', async () => {
    const runSpy = vi.fn(async () => ({
      text: 'Hello there.',
      segments: [{ start: 0, end: 1.5, text: 'Hello there.' }],
      transcription_info: { language: 'en', duration: 1.5 },
    }));
    const env = { AI: { run: runSpy } } as unknown as Env;

    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'en.wav');
    form.append('task', 'translate');

    const res = await app.request('/api/transcribe', { method: 'POST', body: form }, env);
    expect(res.status).toBe(200);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(await res.json()).toEqual({
      segments: [{ start: 0, end: 1.5, text: 'Hello there.' }],
      text: 'Hello there.',
      detectedLanguage: 'en',
      duration: 1.5,
    });
  });

  it('normalizeWhisperOutput splits overly long segments (>10s) using word timestamps and falls back sequentially on blank segments', () => {
    const longSplit = normalizeWhisperOutput({
      segments: [
        {
          start: 0,
          end: 15,
          text: '待て！逃げるな。 絶対に捕まえる',
          words: [
            { word: '待て！', start: 0.0, end: 2.2 },
            { word: '逃げるな。', start: 2.3, end: 4.5 },
            { word: '絶対に', start: 5.6, end: 9.0 },
            { word: '捕まえる', start: 9.1, end: 15.0 },
          ],
        },
        {
          start: 16,
          end: 18,
          text: '短いやつ。',
          words: [
            { word: '短い', start: 16.0, end: 16.8 },
            { word: 'やつ。', start: 17.6, end: 18.0 },
          ],
        },
      ],
    });

    expect(longSplit.segments).toEqual([
      { start: 0.0, end: 2.2, text: '待て！' },
      { start: 2.3, end: 4.5, text: '逃げるな。' },
      { start: 5.6, end: 15.0, text: '絶対に捕まえる' },
      { start: 16, end: 18, text: '短いやつ。' },
    ]);

    const blankFallback = normalizeWhisperOutput({
      segments: [{ start: 0, end: 1, text: '   ' }],
      vtt: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nVTT fallback line',
    });
    expect(blankFallback.segments).toEqual([
      { start: 1.0, end: 2.5, text: 'VTT fallback line' },
    ]);
  });
});
