import { describe, expect, it } from 'vitest';
import {
  formatAssTimecode,
  formatDisplayTimecode,
  formatShortDuration,
  formatSrtTimecode,
  parseOffsetToMs,
} from '../src/shared/timecode';

describe('parseOffsetToMs', () => {
  it('parses empty string as 0', () => {
    expect(parseOffsetToMs('')).toBe(0);
    expect(parseOffsetToMs('   ')).toBe(0);
  });

  it('parses HH:MM:SS.mmm and comma-separated SRT timecodes', () => {
    expect(parseOffsetToMs('00:12:34.500')).toBe(754_500);
    expect(parseOffsetToMs('00:12:34,500')).toBe(754_500);
    expect(parseOffsetToMs('1:02:03.45')).toBe(3_723_450);
    expect(parseOffsetToMs('0:00:05.5')).toBe(5_500);
  });

  it('parses MM:SS and raw seconds', () => {
    expect(parseOffsetToMs('12:34.5')).toBe(754_500);
    expect(parseOffsetToMs('05:10')).toBe(310_000);
    expect(parseOffsetToMs('754.5')).toBe(754_500);
    expect(parseOffsetToMs('42')).toBe(42_000);
  });

  it('rejects negative and malformed inputs', () => {
    expect(parseOffsetToMs('-00:01:00')).toBeNull();
    expect(parseOffsetToMs('-5')).toBeNull();
    expect(parseOffsetToMs('00:75:00')).toBeNull();
    expect(parseOffsetToMs('00:10:65')).toBeNull();
    expect(parseOffsetToMs('abc')).toBeNull();
    expect(parseOffsetToMs('1:2:3:4')).toBeNull();
  });
});

describe('timecode formatters', () => {
  it('formats display and SRT timecodes accurately', () => {
    expect(formatDisplayTimecode(754_500)).toBe('00:12:34.500');
    expect(formatSrtTimecode(754_500)).toBe('00:12:34,500');
    expect(formatSrtTimecode(-100)).toBe('00:00:00,000');
  });

  it('formats ASS timecodes with centisecond rounding and carry-over', () => {
    expect(formatAssTimecode(754_500)).toBe('0:12:34.50');
    expect(formatAssTimecode(59_996)).toBe('0:01:00.00');
    expect(formatAssTimecode(3_661_234)).toBe('1:01:01.23');
    expect(formatAssTimecode(0)).toBe('0:00:00.00');
  });

  it('formats short duration labels', () => {
    expect(formatShortDuration(43.7)).toBe('00:43');
    expect(formatShortDuration(3665)).toBe('1:01:05');
  });
});
