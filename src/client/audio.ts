export interface PreparedAudioChunk {
  blob: Blob;
  filename: string;
  startOffsetSec: number;
  durationSec: number;
}

export interface PreparedAudioResult {
  durationSec: number;
  chunks: PreparedAudioChunk[];
  resampled: boolean;
}

const TARGET_SAMPLE_RATE = 16000;
const SINGLE_CHUNK_MAX_SEC = 120;
const CHUNK_DURATION_SEC = 90;
const RAW_FALLBACK_MAX_BYTES = 10 * 1024 * 1024;

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Encode a mono Float32Array slice into a 16-bit PCM WAV Blob.
 */
function encodeMonoWav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Decode an uploaded audio file in the browser, resample to 16kHz mono WAV,
 * and split into 90-second chunks if the clip exceeds 2 minutes.
 */
export async function prepareAudioChunks(file: File): Promise<PreparedAudioResult> {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx || typeof OfflineAudioContext === 'undefined') {
    if (file.size <= RAW_FALLBACK_MAX_BYTES) {
      return {
        durationSec: 0,
        chunks: [{ blob: file, filename: file.name, startOffsetSec: 0, durationSec: 0 }],
        resampled: false,
      };
    }
    throw new Error('Your browser does not support Web Audio resampling for files larger than 10 MB.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const audioCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
  } catch {
    await audioCtx.close().catch(() => {});
    if (file.size <= RAW_FALLBACK_MAX_BYTES) {
      return {
        durationSec: 0,
        chunks: [{ blob: file, filename: file.name, startOffsetSec: 0, durationSec: 0 }],
        resampled: false,
      };
    }
    throw new Error('Could not decode this audio format in the browser. Try WAV, MP3, M4A, OGG, or FLAC.');
  } finally {
    await audioCtx.close().catch(() => {});
  }

  const durationSec = decoded.duration;
  const targetLength = Math.max(1, Math.ceil(durationSec * TARGET_SAMPLE_RATE));
  const offlineCtx = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);

  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0);

  const rendered = await offlineCtx.startRendering();
  const monoData = rendered.getChannelData(0);

  const baseName = file.name.replace(/\.[^.]+$/, '') || 'clip';

  if (durationSec <= SINGLE_CHUNK_MAX_SEC) {
    const wavBlob = encodeMonoWav(monoData, TARGET_SAMPLE_RATE);
    return {
      durationSec,
      resampled: true,
      chunks: [
        {
          blob: wavBlob,
          filename: `${baseName}_16k.wav`,
          startOffsetSec: 0,
          durationSec,
        },
      ],
    };
  }

  const samplesPerChunk = CHUNK_DURATION_SEC * TARGET_SAMPLE_RATE;
  const chunks: PreparedAudioChunk[] = [];
  let chunkIndex = 0;

  for (let startSample = 0; startSample < monoData.length; startSample += samplesPerChunk) {
    const endSample = Math.min(startSample + samplesPerChunk, monoData.length);
    const slice = monoData.subarray(startSample, endSample);
    const chunkStartSec = startSample / TARGET_SAMPLE_RATE;
    const chunkDurSec = slice.length / TARGET_SAMPLE_RATE;

    chunks.push({
      blob: encodeMonoWav(slice, TARGET_SAMPLE_RATE),
      filename: `${baseName}_part${chunkIndex + 1}.wav`,
      startOffsetSec: chunkStartSec,
      durationSec: chunkDurSec,
    });
    chunkIndex++;
  }

  return {
    durationSec,
    resampled: true,
    chunks,
  };
}

/**
 * Format bytes into a human-readable label (KB / MB).
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
