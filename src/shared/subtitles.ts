import { formatAssTimecode, formatSrtTimecode, parseOffsetToMs } from './timecode';
import type { AssOptions, SubtitleFormat, TranscriptSegment } from './types';

/**
 * Parse a WebVTT string returned by Workers AI into normalized TranscriptSegments.
 * Used as a fallback if the model omits the structured `segments` array.
 */
export function parseVttToSegments(vtt: string): TranscriptSegment[] {
  const lines = vtt.replace(/\r\n/g, '\n').split('\n');
  const segments: TranscriptSegment[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.includes('-->')) {
      const [rawStart, rawEndRest] = line.split('-->');
      const rawEnd = rawEndRest.trim().split(/\s+/)[0] ?? '';
      const startMs = parseOffsetToMs(rawStart.trim());
      const endMs = parseOffsetToMs(rawEnd.trim());

      const textLines: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '') {
        textLines.push(lines[i].trim());
        i++;
      }

      const text = textLines.join('\n').trim();
      if (startMs !== null && endMs !== null && text.length > 0) {
        segments.push({
          start: startMs / 1000,
          end: Math.max(startMs, endMs) / 1000,
          text,
        });
      }
    } else {
      i++;
    }
  }

  return segments;
}

function cleanSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  return segments
    .map((seg) => ({
      start: Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0,
      end: Number.isFinite(seg.end) ? Math.max(0, seg.end) : 0,
      text: seg.text.trim(),
    }))
    .filter((seg) => seg.text.length > 0);
}

/**
 * Generate SubRip (.srt) subtitle content with every timestamp shifted by offsetMs.
 */
export function generateSrt(segments: TranscriptSegment[], offsetMs: number): string {
  const safeOffset = Math.max(0, Math.round(offsetMs));
  const cleaned = cleanSegments(segments);

  return cleaned
    .map((seg, idx) => {
      const startMs = Math.max(0, Math.round(seg.start * 1000) + safeOffset);
      const endMs = Math.max(startMs, Math.round(seg.end * 1000) + safeOffset);
      return `${idx + 1}\n${formatSrtTimecode(startMs)} --> ${formatSrtTimecode(endMs)}\n${seg.text}`;
    })
    .join('\n\n');
}

function sanitizeAssStyle(styleName: string): string {
  const cleaned = styleName.replace(/[,\r\n]/g, '').trim();
  return cleaned.length > 0 ? cleaned : 'Default';
}

function escapeAssText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n/g, '\\N');
}

/**
 * Generate Advanced SubStation Alpha (.ass) subtitle content with every timestamp shifted by offsetMs.
 */
export function generateAss(
  segments: TranscriptSegment[],
  offsetMs: number,
  options: Partial<AssOptions> = {},
): string {
  const safeOffset = Math.max(0, Math.round(offsetMs));
  const mode = options.mode ?? 'dialogue-only';
  const styleName = sanitizeAssStyle(options.styleName ?? 'Default');
  const title = (options.title ?? 'Voxify Transcription').replace(/[\r\n]/g, ' ').trim();
  const cleaned = cleanSegments(segments);

  const dialogueLines = cleaned.map((seg) => {
    const startMs = Math.max(0, Math.round(seg.start * 1000) + safeOffset);
    const endMs = Math.max(startMs, Math.round(seg.end * 1000) + safeOffset);
    return `Dialogue: 0,${formatAssTimecode(startMs)},${formatAssTimecode(endMs)},${styleName},,0,0,0,,${escapeAssText(seg.text)}`;
  });

  if (mode === 'dialogue-only') {
    return dialogueLines.join('\n');
  }

  const header = [
    '[Script Info]',
    `Title: ${title}`,
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    'PlayResX: 1920',
    'PlayResY: 1080',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ${styleName},Arial,64,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2.5,1,2,40,40,48,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');

  return dialogueLines.length > 0 ? `${header}\n${dialogueLines.join('\n')}` : header;
}

export function formatSubtitles(
  segments: TranscriptSegment[],
  offsetMs: number,
  format: SubtitleFormat,
  assOptions?: Partial<AssOptions>,
): string {
  if (format === 'ass') {
    return generateAss(segments, offsetMs, assOptions);
  }
  return generateSrt(segments, offsetMs);
}
