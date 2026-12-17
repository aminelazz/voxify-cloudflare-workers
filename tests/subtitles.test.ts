import { describe, expect, it } from 'vitest';
import { generateAss, generateSrt, parseVttToSegments } from '../src/shared/subtitles';
import type { TranscriptSegment } from '../src/shared/types';

const sampleSegments: TranscriptSegment[] = [
  { start: 0.5, end: 2.75, text: '君の名前は？' },
  { start: 3.1, end: 5.42, text: '俺はただの\n人間じゃない。' },
];

describe('generateSrt', () => {
  it('shifts all segment timestamps by offsetMs', () => {
    const srt = generateSrt(sampleSegments, 754_500); // +00:12:34.500
    expect(srt).toBe(
      [
        '1',
        '00:12:35,000 --> 00:12:37,250',
        '君の名前は？',
        '',
        '2',
        '00:12:37,600 --> 00:12:39,920',
        '俺はただの\n人間じゃない。',
      ].join('\n'),
    );
  });

  it('skips empty segments', () => {
    const srt = generateSrt([{ start: 0, end: 1, text: '   ' }, ...sampleSegments], 0);
    expect(srt.startsWith('1\n00:00:00,500 --> 00:00:02,750')).toBe(true);
  });
});

describe('generateAss', () => {
  it('generates Dialogue Lines Only by default with \\N newline escaping', () => {
    const ass = generateAss(sampleSegments, 754_500, {
      mode: 'dialogue-only',
      styleName: 'Main',
    });
    expect(ass).toBe(
      [
        'Dialogue: 0,0:12:35.00,0:12:37.25,Main,,0,0,0,,君の名前は？',
        'Dialogue: 0,0:12:37.60,0:12:39.92,Main,,0,0,0,,俺はただの\\N人間じゃない。',
      ].join('\n'),
    );
  });

  it('generates Full .ASS script with 1920x1080 headers when mode is full', () => {
    const ass = generateAss(sampleSegments, 60_000, {
      mode: 'full',
      styleName: 'Default',
      title: 'Episode 04 Clip',
    });
    expect(ass).toContain('[Script Info]');
    expect(ass).toContain('Title: Episode 04 Clip');
    expect(ass).toContain('PlayResX: 1920');
    expect(ass).toContain('PlayResY: 1080');
    expect(ass).toContain('[V4+ Styles]');
    expect(ass).toContain('[Events]');
    expect(ass).toContain('Dialogue: 0,0:01:00.50,0:01:02.75,Default,,0,0,0,,君の名前は？');
  });
});

describe('parseVttToSegments', () => {
  it('parses standard WebVTT cues as fallback', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.200 --> 00:00:03.450',
      'おはようございます',
      '',
      '00:00:04.000 --> 00:00:06.100 align:start',
      '今日も頑張ろう',
    ].join('\n');

    expect(parseVttToSegments(vtt)).toEqual([
      { start: 1.2, end: 3.45, text: 'おはようございます' },
      { start: 4.0, end: 6.1, text: '今日も頑張ろう' },
    ]);
  });
});
