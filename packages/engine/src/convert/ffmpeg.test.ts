import { describe, expect, it } from 'vitest';
import { buildArgs, type ConvertRequest, type ProbeResult } from './ffmpeg.js';
import { escapeMetadata } from './tags.js';

function makeRequest(spec: ConvertRequest['spec'], output = '/tmp/out.mp4'): ConvertRequest {
  return {
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    timeoutMs: 30_000,
    input: '/tmp/in.bin',
    output,
    spec,
  };
}

describe('ffmpeg buildArgs stream copy vs transcode', () => {
  it('uses stream copy (-c copy -movflags +faststart) when H.264 + AAC matches mp4', () => {
    const source: ProbeResult = {
      video: { codec: 'h264', width: 1920, height: 1080 },
      audio: { codec: 'aac', bitrate: 128_000 },
    };
    const args = buildArgs(makeRequest({ kind: 'video', container: 'mp4' }), source);
    expect(args).toContain('-c');
    expect(args).toContain('copy');
    expect(args).toContain('+faststart');
    expect(args).not.toContain('libx264');
  });

  it('transcodes with libx264 when converting GIF or VP9 to mp4', () => {
    const source: ProbeResult = {
      video: { codec: 'gif', width: 480, height: 480 },
    };
    const args = buildArgs(makeRequest({ kind: 'video', container: 'mp4' }), source);
    expect(args).toContain('libx264');
    expect(args).toContain('-an');
  });

  it('uses stream copy (-c copy) when VP9 + Opus matches webm', () => {
    const source: ProbeResult = {
      video: { codec: 'vp9', width: 1280, height: 720 },
      audio: { codec: 'opus' },
    };
    const args = buildArgs(
      makeRequest({ kind: 'video', container: 'webm' }, '/tmp/out.webm'),
      source,
    );
    expect(args).toContain('-c');
    expect(args).toContain('copy');
    expect(args).not.toContain('libvpx-vp9');
  });

  it('transcodes with libvpx-vp9 when converting H.264 to webm', () => {
    const source: ProbeResult = {
      video: { codec: 'h264', width: 1280, height: 720 },
      audio: { codec: 'aac' },
    };
    const args = buildArgs(
      makeRequest({ kind: 'video', container: 'webm' }, '/tmp/out.webm'),
      source,
    );
    expect(args).toContain('libvpx-vp9');
    expect(args).toContain('libopus');
  });

  it('only emits -id3v2_version 3 for mp3 audio conversions', () => {
    const source: ProbeResult = { audio: { codec: 'aac', bitrate: 192_000 } };
    const mp3Args = buildArgs(
      makeRequest({ kind: 'audio', container: 'mp3', bitrateKbps: 192 }, '/tmp/out.mp3'),
      source,
    );
    expect(mp3Args).toContain('-id3v2_version');

    for (const container of ['m4a', 'opus', 'wav', 'flac', 'ogg', 'aac'] as const) {
      const otherArgs = buildArgs(
        makeRequest({ kind: 'audio', container }, `/tmp/out.${container}`),
        source,
      );
      expect(otherArgs, container).not.toContain('-id3v2_version');
    }
  });

  it('normalizes CRLF and CR newlines in escapeMetadata before escaping', () => {
    expect(escapeMetadata('Line 1\r\nLine 2\rLine 3=a;b#c\\d')).toBe(
      'Line 1\\\nLine 2\\\nLine 3\\=a\\;b\\#c\\\\d',
    );
  });
});
