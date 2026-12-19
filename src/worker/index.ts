import { Hono } from 'hono';
import { parseVttToSegments } from '../shared/subtitles';
import type {
  ConfigResponse,
  TranscribeResponse,
  TranscribeTask,
  TranscriptSegment,
} from '../shared/types';

export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const TRANSLATION_LLM_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const TRANSLATION_FALLBACK_MODEL = '@cf/meta/m2m100-1.2b';
export const MAX_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MB per chunk request (safe isolate memory headroom)

const LONG_SEGMENT_THRESHOLD_SEC = 10;
const WORD_SILENCE_GAP_SPLIT_SEC = 0.75;
const MIN_PUNCT_SPLIT_DURATION_SEC = 2.0;
const TRANSLATION_BATCH_SIZE = 25;
const M2M100_CONCURRENCY = 5;

const SENTENCE_END_PUNCT_RE = /[。！？.!?]["'」』)\]]*$/;
const NON_LATIN_SCRIPT_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0600-\u06ff\u0400-\u04ff]/;

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  AI: Ai;
  ACCESS_TOKEN?: string;
  RATE_LIMITER?: RateLimiterBinding;
  TRANSLATION_MODEL?: string;
}

interface WhisperTurboWord {
  word?: string;
  start?: number;
  end?: number;
}

interface WhisperTurboSegment {
  start?: number;
  end?: number;
  text?: string;
  words?: WhisperTurboWord[];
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

export interface TranslateSegmentsOptions {
  sourceLang?: string;
  contextHint?: string;
  model?: string;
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

function toSafeNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

/**
 * Split an overly long Whisper segment (>10s) using word-level timestamps on
 * natural silence gaps (>=0.75s) or sentence-ending punctuation (>=2.0s chunk).
 */
function splitLongSegmentByWords(seg: WhisperTurboSegment): TranscriptSegment[] | null {
  const segStart = toSafeNumber(seg.start, 0);
  const segEnd = Math.max(segStart, toSafeNumber(seg.end, segStart));
  if (segEnd - segStart <= LONG_SEGMENT_THRESHOLD_SEC) {
    return null;
  }

  if (!Array.isArray(seg.words) || seg.words.length <= 1) {
    return null;
  }

  const validWords = seg.words
    .filter((w) => typeof w.word === 'string' && w.word.length > 0)
    .map((w) => {
      const start = toSafeNumber(w.start, segStart);
      const end = Math.max(start, toSafeNumber(w.end, start));
      return { word: w.word as string, start, end };
    });

  if (validWords.length <= 1) {
    return null;
  }

  const result: TranscriptSegment[] = [];
  let chunkWords: Array<{ word: string; start: number; end: number }> = [];

  const flushChunk = (): void => {
    if (chunkWords.length === 0) return;
    const text = chunkWords.map((w) => w.word).join('').trim();
    if (text.length > 0) {
      const start = chunkWords[0].start;
      const end = Math.max(start, chunkWords[chunkWords.length - 1].end);
      result.push({ start, end, text });
    }
    chunkWords = [];
  };

  for (let i = 0; i < validWords.length; i++) {
    const curr = validWords[i];
    chunkWords.push(curr);

    if (i === validWords.length - 1) {
      continue;
    }

    const next = validWords[i + 1];
    const currentText = chunkWords.map((w) => w.word).join('').trim();
    const currentDuration = Math.max(0, curr.end - chunkWords[0].start);
    const gap = next.start - curr.end;

    const shouldSplitOnGap = gap >= WORD_SILENCE_GAP_SPLIT_SEC && currentText.length > 0;
    const shouldSplitOnPunct =
      SENTENCE_END_PUNCT_RE.test(curr.word.trim()) &&
      currentDuration >= MIN_PUNCT_SPLIT_DURATION_SEC &&
      currentText.length > 0;

    if (shouldSplitOnGap || shouldSplitOnPunct) {
      flushChunk();
    }
  }

  flushChunk();

  return result.length >= 2 ? result : null;
}

/**
 * Normalize Workers AI whisper-large-v3-turbo output into clean TranscriptSegment[].
 */
export function normalizeWhisperOutput(result: WhisperTurboOutput): TranscribeResponse {
  let segments: TranscriptSegment[] = [];

  if (Array.isArray(result.segments) && result.segments.length > 0) {
    for (const s of result.segments) {
      if (typeof s.text !== 'string' || s.text.trim().length === 0) {
        continue;
      }

      const split = splitLongSegmentByWords(s);
      if (split) {
        segments.push(...split);
        continue;
      }

      const start = toSafeNumber(s.start, 0);
      const end = Math.max(start, toSafeNumber(s.end, start));
      segments.push({
        start,
        end,
        text: s.text.trim(),
      });
    }
  }

  if (segments.length === 0 && typeof result.vtt === 'string' && result.vtt.trim().length > 0) {
    segments = parseVttToSegments(result.vtt);
  }

  if (segments.length === 0 && typeof result.text === 'string' && result.text.trim().length > 0) {
    const duration = toSafeNumber(result.transcription_info?.duration, 0);
    segments = [
      {
        start: 0,
        end: duration,
        text: result.text.trim(),
      },
    ];
  }

  const rawDuration = result.transcription_info?.duration;
  const duration =
    rawDuration !== undefined && Number.isFinite(Number(rawDuration))
      ? Math.max(0, Number(rawDuration))
      : undefined;

  return {
    segments,
    text: (result.text ?? segments.map((s) => s.text).join(' ')).trim(),
    detectedLanguage: result.transcription_info?.language,
    duration,
  };
}

function inferScriptLang(text: string): string | undefined {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';
  if (/[\u0600-\u06ff]/.test(text)) return 'ar';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';
  if (/[\u0900-\u097f]/.test(text)) return 'hi';
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)) return 'zh';
  return undefined;
}

function isLikelyAlreadyEnglish(segments: TranscriptSegment[], sourceLang?: string): boolean {
  if (sourceLang?.trim().toLowerCase() !== 'en') {
    return false;
  }
  return segments.every((seg) => !NON_LATIN_SCRIPT_RE.test(seg.text));
}

function extractLlmContent(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  if (!result || typeof result !== 'object') {
    return '';
  }

  const record = result as Record<string, unknown>;
  if (Array.isArray(record.choices) && record.choices.length > 0) {
    const first = record.choices[0] as Record<string, unknown> | undefined;
    const message = first?.message as Record<string, unknown> | undefined;
    if (typeof message?.content === 'string') {
      return message.content;
    }
    if (Array.isArray(message?.content)) {
      return message.content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
            return (part as Record<string, unknown>).text as string;
          }
          return '';
        })
        .join('');
    }
  }

  if (typeof record.response === 'string') {
    return record.response;
  }

  return '';
}

function parseTranslationJson(raw: string): Map<number, string> {
  const map = new Map<number, string>();
  const trimmed = raw.trim();
  if (!trimmed) return map;

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    const objStart = unfenced.indexOf('{');
    const objEnd = unfenced.lastIndexOf('}');
    const arrStart = unfenced.indexOf('[');
    const arrEnd = unfenced.lastIndexOf(']');

    const candidate =
      objStart !== -1 && objEnd > objStart && (arrStart === -1 || objStart < arrStart)
        ? unfenced.slice(objStart, objEnd + 1)
        : arrStart !== -1 && arrEnd > arrStart
          ? unfenced.slice(arrStart, arrEnd + 1)
          : '';

    if (!candidate) return map;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      return map;
    }
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).translations)
      ? ((parsed as Record<string, unknown>).translations as unknown[])
      : [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const id = Number(entry.id);
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (Number.isInteger(id) && id >= 0 && text.length > 0) {
      map.set(id, text);
    }
  }

  return map;
}

async function translateBatchWithLlm(
  ai: Ai,
  model: string,
  batch: Array<{ id: number; text: string }>,
  sourceLang?: string,
  contextHint?: string,
): Promise<Map<number, string>> {
  const sourceLabel = sourceLang?.trim() || 'auto-detected source language';
  const totalChars = batch.reduce((sum, item) => sum + item.text.length, 0);
  const maxTokens = Math.min(4096, Math.max(512, totalChars * 4));

  const systemParts = [
    `You are an expert anime subtitle translator translating dialogue from ${sourceLabel} into natural, concise English subtitles.`,
    'Return ONLY a valid JSON object matching this exact structure: {"translations":[{"id":0,"text":"..."}]}.',
    'Preserve the exact 1-to-1 id mapping for every input item. Never merge, split, skip, or reorder any id.',
    'Use surrounding lines as context for natural phrasing, pronouns, and tone.',
  ];
  if (contextHint?.trim()) {
    systemParts.push(`Character names and terminology context: ${contextHint.trim()}`);
  }

  const llmPayload: Record<string, unknown> = {
    messages: [
      { role: 'system', content: systemParts.join(' ') },
      { role: 'user', content: JSON.stringify({ items: batch }) },
    ],
    temperature: 0.2,
    max_completion_tokens: maxTokens,
    chat_template_kwargs: { enable_thinking: false },
    response_format: { type: 'json_object' },
  };

  const result = await ai.run(
    model as Parameters<Ai['run']>[0],
    llmPayload as Parameters<Ai['run']>[1],
  );
  return parseTranslationJson(extractLlmContent(result));
}

async function translateWithM2M100(
  ai: Ai,
  text: string,
  sourceLang?: string,
): Promise<string> {
  const normalizedSource = sourceLang?.trim().toLowerCase();
  const effectiveSource =
    normalizedSource && normalizedSource !== 'auto'
      ? normalizedSource
      : inferScriptLang(text) || 'ja';

  const result = (await ai.run(
    TRANSLATION_FALLBACK_MODEL as Parameters<Ai['run']>[0],
    {
      text,
      source_lang: effectiveSource,
      target_lang: 'en',
    } as Parameters<Ai['run']>[1],
  )) as { translated_text?: string };

  const translated = typeof result?.translated_text === 'string' ? result.translated_text.trim() : '';
  if (!translated) {
    throw new Error('Fallback translation model returned empty text.');
  }
  return translated;
}

/**
 * Translate normalized Whisper segments into English 1-to-1 while preserving exact timestamps.
 * Uses Gemma 4 (JSON object mode) for natural contextual subtitle translation, and falls back
 * to M2M100-1.2B for any failed or omitted segment IDs.
 */
export async function translateSegments(
  ai: Ai,
  segments: TranscriptSegment[],
  options: TranslateSegmentsOptions = {},
): Promise<{ segments: TranscriptSegment[]; text: string }> {
  const llmModel = options.model?.trim() || TRANSLATION_LLM_MODEL;
  const translatedTexts = new Array<string>(segments.length);

  for (let start = 0; start < segments.length; start += TRANSLATION_BATCH_SIZE) {
    const end = Math.min(start + TRANSLATION_BATCH_SIZE, segments.length);
    const batch: Array<{ id: number; text: string }> = [];
    for (let i = start; i < end; i++) {
      batch.push({ id: i, text: segments[i].text });
    }

    let llmMap = new Map<number, string>();
    try {
      llmMap = await translateBatchWithLlm(
        ai,
        llmModel,
        batch,
        options.sourceLang,
        options.contextHint,
      );
    } catch (err) {
      console.warn(`LLM translation batch failed (${llmModel}), falling back to ${TRANSLATION_FALLBACK_MODEL}:`, err);
    }

    const missingIndices: number[] = [];
    for (const item of batch) {
      const translated = llmMap.get(item.id);
      if (translated) {
        translatedTexts[item.id] = translated;
      } else {
        missingIndices.push(item.id);
      }
    }

    if (missingIndices.length > 0) {
      for (let i = 0; i < missingIndices.length; i += M2M100_CONCURRENCY) {
        const group = missingIndices.slice(i, i + M2M100_CONCURRENCY);
        await Promise.all(
          group.map(async (segIndex) => {
            translatedTexts[segIndex] = await translateWithM2M100(
              ai,
              segments[segIndex].text,
              options.sourceLang,
            );
          }),
        );
      }
    }
  }

  const translatedSegments: TranscriptSegment[] = segments.map((seg, i) => ({
    start: seg.start,
    end: seg.end,
    text: translatedTexts[i],
  }));

  return {
    segments: translatedSegments,
    text: translatedSegments.map((s) => s.text).join(' ').trim(),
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

    // Always run whisper-large-v3-turbo with task='transcribe' because the pruned
    // turbo model was not trained on translation data and task='translate' breaks
    // both translation output and segment timestamp splitting.
    const aiPayload: Record<string, unknown> = {
      audio: base64Audio,
      task: 'transcribe',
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

    const normalized = normalizeWhisperOutput(result);

    if (
      task === 'translate' &&
      normalized.segments.length > 0 &&
      !isLikelyAlreadyEnglish(normalized.segments, normalized.detectedLanguage ?? language)
    ) {
      const translated = await translateSegments(c.env.AI, normalized.segments, {
        sourceLang: normalized.detectedLanguage ?? language,
        contextHint: initialPrompt,
        model: c.env.TRANSLATION_MODEL,
      });
      normalized.segments = translated.segments;
      normalized.text = translated.text;
    }

    return c.json(normalized);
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
