import { Hono } from 'hono';
import { parseVttToSegments } from '../shared/subtitles';
import type {
  ConfigResponse,
  TranscribeResponse,
  TranscribeTask,
  TranscriptSegment,
} from '../shared/types';

export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const MAX_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MB per chunk request (safe isolate memory headroom)

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  AI: Ai;
  ACCESS_TOKEN?: string;
  RATE_LIMITER?: RateLimiterBinding;
}

interface WhisperTurboSegment {
  start?: number;
  end?: number;
  text?: string;
}

interface WhisperTurboOutput {
  text?: string;
  vtt?: string;
  segments?: WhisperTurboSegment[];
  transcription_info?: {
    language?: string;
    duration?: number;
  };
}

/**
 * Constant-time string comparison for optional ACCESS_TOKEN verification.
 */
function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Convert an ArrayBuffer to base64 in 32KB slices to avoid V8 call-stack limits.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Normalize Workers AI whisper-large-v3-turbo output into clean TranscriptSegment[].
 */
export function normalizeWhisperOutput(result: WhisperTurboOutput): TranscribeResponse {
  let segments: TranscriptSegment[] = [];

  if (Array.isArray(result.segments) && result.segments.length > 0) {
    segments = result.segments
      .filter((s) => typeof s.text === 'string' && s.text.trim().length > 0)
      .map((s) => {
        const start = typeof s.start === 'number' && Number.isFinite(s.start) ? Math.max(0, s.start) : 0;
        const end =
          typeof s.end === 'number' && Number.isFinite(s.end) ? Math.max(start, s.end) : start;
        return {
          start,
          end,
          text: (s.text ?? '').trim(),
        };
      });
  } else if (typeof result.vtt === 'string' && result.vtt.trim().length > 0) {
    segments = parseVttToSegments(result.vtt);
  } else if (typeof result.text === 'string' && result.text.trim().length > 0) {
    const duration = result.transcription_info?.duration ?? 0;
    segments = [
      {
        start: 0,
        end: Number.isFinite(duration) ? Math.max(0, duration) : 0,
        text: result.text.trim(),
      },
    ];
  }

  return {
    segments,
    text: (result.text ?? segments.map((s) => s.text).join(' ')).trim(),
    detectedLanguage: result.transcription_info?.language,
    duration: result.transcription_info?.duration,
  };
}

export const app = new Hono<{ Bindings: Env }>();

app.get('/api/config', (c) => {
  const token = c.env.ACCESS_TOKEN?.trim() ?? '';
  const payload: ConfigResponse = {
    authRequired: token.length > 0,
    model: WHISPER_MODEL,
    maxChunkBytes: MAX_CHUNK_BYTES,
  };
  return c.json(payload);
});

app.post('/api/transcribe', async (c) => {
  if (c.env.RATE_LIMITER) {
    const clientKey =
      c.req.header('CF-Connecting-IP') ??
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ??
      'anonymous';
    const { success } = await c.env.RATE_LIMITER.limit({ key: clientKey });
    if (!success) {
      return c.json({ error: 'Rate limit exceeded. Please wait a moment and try again.' }, 429);
    }
  }

  const expectedToken = c.env.ACCESS_TOKEN?.trim() ?? '';
  if (expectedToken.length > 0) {
    const providedToken = c.req.header('X-Access-Token')?.trim() ?? '';
    if (!providedToken || !timingSafeEqualString(providedToken, expectedToken)) {
      return c.json({ error: 'Invalid or missing access passphrase.' }, 401);
    }
  }

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Expected multipart/form-data request.' }, 400);
  }

  const audioField = formData.get('audio');
  if (!audioField || typeof audioField === 'string') {
    return c.json({ error: 'Missing audio file in form field "audio".' }, 400);
  }

  if (audioField.size === 0) {
    return c.json({ error: 'Uploaded audio file is empty.' }, 400);
  }

  if (audioField.size > MAX_CHUNK_BYTES) {
    return c.json(
      {
        error: `Audio chunk exceeds the ${Math.round(MAX_CHUNK_BYTES / (1024 * 1024))} MB per-request limit.`,
      },
      413,
    );
  }

  const rawTask = String(formData.get('task') ?? 'transcribe').trim();
  const task: TranscribeTask = rawTask === 'translate' ? 'translate' : 'transcribe';

  const rawLanguage = String(formData.get('language') ?? '').trim();
  const language = rawLanguage && rawLanguage !== 'auto' ? rawLanguage : undefined;

  const rawVad = formData.get('vad_filter');
  const vadFilter = rawVad === null ? true : String(rawVad).toLowerCase() !== 'false';

  const rawPrompt = String(formData.get('initial_prompt') ?? '').trim();
  const initialPrompt = rawPrompt.length > 0 ? rawPrompt.slice(0, 600) : undefined;

  try {
    const buffer = await audioField.arrayBuffer();
    const base64Audio = arrayBufferToBase64(buffer);

    const aiPayload: Record<string, unknown> = {
      audio: base64Audio,
      task,
      vad_filter: vadFilter,
    };
    if (language) {
      aiPayload.language = language;
    }
    if (initialPrompt) {
      aiPayload.initial_prompt = initialPrompt;
    }

    const result = (await c.env.AI.run(
      WHISPER_MODEL as Parameters<Ai['run']>[0],
      aiPayload as Parameters<Ai['run']>[1],
    )) as WhisperTurboOutput;

    return c.json(normalizeWhisperOutput(result));
  } catch (err) {
    console.error('Workers AI transcription error:', err);
    return c.json(
      { error: 'Transcription service failed. Please try again later.' },
      502,
    );
  }
});

app.all('/api/*', (c) => c.json({ error: 'API route not found.' }, 404));

export default app;
