export interface TranscriptSegment {
  /** Segment start time in seconds relative to the start of the uploaded audio clip. */
  start: number;
  /** Segment end time in seconds relative to the start of the uploaded audio clip. */
  end: number;
  /** Transcribed or translated dialogue text. */
  text: string;
}

export type SubtitleFormat = 'srt' | 'ass';

export type AssMode = 'dialogue-only' | 'full';

export type TranscribeTask = 'transcribe' | 'translate';

export interface AssOptions {
  mode: AssMode;
  styleName: string;
  title?: string;
}

export interface ConfigResponse {
  authRequired: boolean;
  model: string;
  maxChunkBytes: number;
}

export interface TranscribeResponse {
  segments: TranscriptSegment[];
  text: string;
  detectedLanguage?: string;
  duration?: number;
}
