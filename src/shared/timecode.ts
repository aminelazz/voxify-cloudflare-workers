/**
 * Parse a flexible episode offset string into milliseconds.
 *
 * Supported formats:
 * - Empty string -> 0
 * - Raw seconds: "754", "754.5", "754,25"
 * - MM:SS(.fff): "12:34", "12:34.5", "12:34,500"
 * - HH:MM:SS(.fff): "00:12:34.500", "0:12:34.50", "01:02:03,450"
 *
 * Returns null if the input is negative or malformed.
 */
export function parseOffsetToMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return 0;
  }
  if (trimmed.startsWith('-')) {
    return null;
  }

  const normalized = trimmed.replace(',', '.');

  // Raw seconds format (e.g. "754" or "754.5")
  if (!normalized.includes(':')) {
    if (!/^\d+(\.\d+)?$/.test(normalized)) {
      return null;
    }
    const seconds = Number(normalized);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }
    return Math.round(seconds * 1000);
  }

  const parts = normalized.split(':');
  if (parts.length !== 2 && parts.length !== 3) {
    return null;
  }

  let hours = 0;
  let minutes = 0;
  let secondsPart = '';

  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[0])) {
      return null;
    }
    minutes = Number(parts[0]);
    secondsPart = parts[1];
  } else {
    if (!/^\d+$/.test(parts[0]) || !/^\d{1,2}$/.test(parts[1])) {
      return null;
    }
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
    if (minutes >= 60) {
      return null;
    }
    secondsPart = parts[2];
  }

  const secMatch = /^(\d{1,2})(?:\.(\d+))?$/.exec(secondsPart);
  if (!secMatch) {
    return null;
  }

  const seconds = Number(secMatch[1]);
  if (seconds >= 60) {
    return null;
  }

  let ms = 0;
  if (secMatch[2]) {
    const frac = secMatch[2];
    if (frac.length <= 3) {
      ms = Number(frac.padEnd(3, '0'));
    } else {
      ms = Math.round(Number(`0.${frac}`) * 1000);
    }
  }

  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/**
 * Format milliseconds as HH:MM:SS.mmm (UI display & normalized input).
 */
export function formatDisplayTimecode(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const millis = safeMs % 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
}

/**
 * Format milliseconds as SubRip timecode: HH:MM:SS,mmm.
 */
export function formatSrtTimecode(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const millis = safeMs % 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${pad3(millis)}`;
}

/**
 * Format milliseconds as Advanced SubStation Alpha (ASS) timecode: H:MM:SS.cc.
 * Rounds to nearest centisecond with proper carry-over into seconds/minutes/hours.
 */
export function formatAssTimecode(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalCentis = Math.round(safeMs / 10);
  const centis = totalCentis % 100;
  const totalSeconds = Math.floor(totalCentis / 100);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}:${pad2(minutes)}:${pad2(seconds)}.${pad2(centis)}`;
}

/**
 * Format duration in seconds for compact UI display (MM:SS.cc or H:MM:SS).
 */
export function formatShortDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '00:00';
  }
  const totalSec = Math.floor(seconds);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(secs)}`;
  }
  return `${pad2(minutes)}:${pad2(secs)}`;
}
