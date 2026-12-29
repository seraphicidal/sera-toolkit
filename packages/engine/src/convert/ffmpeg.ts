import { rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { seraError } from '../errors.js';
import { TAGGABLE_AUDIO_EXTENSIONS } from '../util/media-constants.js';
import { run } from '../util/spawn.js';
import { prepareAudioMetadataFile, type AudioTags } from './tags.js';

export interface FfmpegOptions {
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface ProbeResult {
  readonly durationSeconds?: number;
  readonly formatName?: string;
  readonly sizeBytes?: number;
  readonly bitrate?: number;
  readonly video?: {
    readonly codec: string;
    readonly width?: number;
    readonly height?: number;
    readonly fps?: number;
  };
  readonly audio?: {
    readonly codec: string;
    readonly channels?: number;
    readonly sampleRate?: number;
    readonly bitrate?: number;
  };
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  channels?: number;
  sample_rate?: string;
  bit_rate?: string;
  avg_frame_rate?: string;
  disposition?: { attached_pic?: number };
}

interface FfprobeOutput {
  format?: { duration?: string; format_name?: string; size?: string; bit_rate?: string };
  streams?: FfprobeStream[];
}

export async function probe(path: string, options: FfmpegOptions): Promise<ProbeResult> {
  const result = await run(options.ffprobePath, {
    args: [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,pipe,data',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      '-i',
      path,
    ],
    timeoutMs: Math.min(options.timeoutMs, 30_000),
    captureStdout: true,
    maxStdoutBytes: 4 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (result.code !== 0) {
    throw seraError('CONVERSION_FAILED', {
      message: 'The downloaded file could not be read.',
      detail: `ffprobe exit ${result.code}: ${result.stderrTail.slice(-400)}`,
    });
  }

  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(result.stdout) as FfprobeOutput;
  } catch (cause) {
    throw seraError('CONVERSION_FAILED', { detail: 'unparseable ffprobe output', cause });
  }

  const video = parsed.streams?.find(
    (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1,
  );
  const audio = parsed.streams?.find((s) => s.codec_type === 'audio');

  const out: {
    durationSeconds?: number;
    formatName?: string;
    sizeBytes?: number;
    bitrate?: number;
    video?: ProbeResult['video'];
    audio?: ProbeResult['audio'];
  } = {};

  const duration = Number(parsed.format?.duration);
  if (Number.isFinite(duration) && duration > 0) out.durationSeconds = duration;
  if (parsed.format?.format_name) out.formatName = parsed.format.format_name;
  const size = Number(parsed.format?.size);
  if (Number.isFinite(size)) out.sizeBytes = size;
  const bitrate = Number(parsed.format?.bit_rate);
  if (Number.isFinite(bitrate)) out.bitrate = bitrate;

  if (video?.codec_name) {
    out.video = {
      codec: video.codec_name,
      ...(video.width ? { width: video.width } : {}),
      ...(video.height ? { height: video.height } : {}),
      ...(parseFrameRate(video.avg_frame_rate) !== undefined
        ? { fps: parseFrameRate(video.avg_frame_rate)! }
        : {}),
    };
  }
  if (audio?.codec_name) {
    const audioBitrate = Number(audio.bit_rate);
    out.audio = {
      codec: audio.codec_name,
      ...(audio.channels ? { channels: audio.channels } : {}),
      ...(audio.sample_rate ? { sampleRate: Number(audio.sample_rate) } : {}),
      ...(Number.isFinite(audioBitrate) ? { bitrate: audioBitrate } : {}),
    };
  }
  return out;
}

function parseFrameRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [numerator, denominator] = value.split('/').map(Number);
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    !numerator ||
    !denominator ||
    denominator <= 0
  ) {
    return undefined;
  }
  const fps = Math.round((numerator / denominator) * 100) / 100;
  return Number.isFinite(fps) && fps > 0 ? fps : undefined;
}

export type ConversionSpec =
  | {
      readonly kind: 'audio';
      readonly container: 'mp3' | 'm4a' | 'aac' | 'opus' | 'ogg' | 'wav' | 'flac';
      readonly bitrateKbps?: number;
    }
  | { readonly kind: 'remux'; readonly container: 'mp4' | 'webm' | 'mov' | 'mkv' }
  | { readonly kind: 'gif'; readonly fps?: number; readonly maxWidth?: number }
  | { readonly kind: 'video'; readonly container: 'mp4' | 'webm' };

export interface AudioTaggingInput {
  readonly tags: AudioTags;
  readonly coverPath?: string;
  readonly scratchDir: string;
}

export interface ConvertRequest extends FfmpegOptions {
  readonly input: string;
  readonly output: string;
  readonly spec: ConversionSpec;
  readonly durationSeconds?: number;
  readonly maxOutputBytes?: number;
  readonly threads?: number;
  readonly audioTagging?: AudioTaggingInput;
  readonly onProgress?: (percent: number) => void;
}

const AUDIO_ENCODERS: Record<string, { codec: string; extra?: string[] }> = {
  mp3: { codec: 'libmp3lame' },
  m4a: { codec: 'aac' },
  aac: { codec: 'aac' },
  opus: { codec: 'libopus' },
  ogg: { codec: 'libvorbis' },
  wav: { codec: 'pcm_s16le' },
  flac: { codec: 'flac' },
};

const COPYABLE_AUDIO: Record<string, readonly string[]> = {
  mp3: ['mp3'],
  m4a: ['aac'],
  aac: ['aac'],
  opus: ['opus'],
  ogg: ['vorbis'],
  flac: ['flac'],
  wav: [],
};

function audioCodecArgs(
  spec: Extract<ConversionSpec, { kind: 'audio' }>,
  sourceAudioCodec: string | undefined,
  includeVn: boolean,
): string[] {
  const canCopy = (COPYABLE_AUDIO[spec.container] ?? []).includes(sourceAudioCodec ?? '');
  if (canCopy) return includeVn ? ['-vn', '-c:a', 'copy'] : ['-c:a', 'copy'];

  const encoder = AUDIO_ENCODERS[spec.container];
  if (!encoder)
    throw seraError('CONVERSION_FAILED', { detail: `no encoder for ${spec.container}` });

  const args = [...(includeVn ? ['-vn'] : []), '-c:a', encoder.codec, ...(encoder.extra ?? [])];
  if (spec.bitrateKbps && spec.container !== 'wav' && spec.container !== 'flac') {
    args.push('-b:a', `${spec.bitrateKbps}k`);
  }
  return args;
}

interface PreparedAudioTagArgs {
  readonly metadataPath: string;
  readonly attachPicturePath?: string;
}

export function buildArgs(
  request: ConvertRequest,
  source: ProbeResult,
  preparedTag?: PreparedAudioTagArgs,
): string[] {
  const args = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe,data',
    '-i',
    request.input,
    ...(preparedTag ? ['-i', preparedTag.metadataPath] : []),
    ...(preparedTag?.attachPicturePath ? ['-i', preparedTag.attachPicturePath] : []),
    '-threads',
    String(request.threads ?? 2),
    '-max_muxing_queue_size',
    '1024',
  ];

  switch (request.spec.kind) {
    case 'audio':
      if (preparedTag) {
        args.push('-map', '0:a');
        if (preparedTag.attachPicturePath) {
          args.push('-map', '2:v');
        }
        args.push(
          ...audioCodecArgs(request.spec, source.audio?.codec, !preparedTag.attachPicturePath),
        );
        if (preparedTag.attachPicturePath) {
          args.push(
            '-c:v',
            'copy',
            '-disposition:v',
            'attached_pic',
            '-metadata:s:v',
            'title=Cover',
          );
        }
        args.push('-map_metadata', '1');
        if (request.spec.container === 'mp3') {
          args.push('-id3v2_version', '3');
        }
        if (request.spec.container === 'm4a') {
          args.push('-movflags', '+faststart');
        }
      } else {
        args.push(...audioCodecArgs(request.spec, source.audio?.codec, true));
        args.push('-map_metadata', '0');
        if (request.spec.container === 'mp3') {
          args.push('-id3v2_version', '3');
        }
      }
      break;

    case 'remux':
      args.push('-c', 'copy');
      if (request.spec.container === 'mp4' || request.spec.container === 'mov') {
        args.push('-movflags', '+faststart');
      }
      break;

    case 'gif': {
      const fps = request.spec.fps ?? 15;
      const width = request.spec.maxWidth ?? 480;
      args.push(
        '-t',
        '30',
        '-filter_complex',
        `fps=${fps},scale='min(${width},iw)':-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
        '-loop',
        '0',
      );
      break;
    }

    case 'video': {
      const vCodec = (source.video?.codec ?? '').toLowerCase();
      const aCodec = (source.audio?.codec ?? '').toLowerCase();
      if (request.spec.container === 'mp4') {
        const videoCompatible = vCodec === 'h264' || vCodec.startsWith('avc1');
        const audioCompatible =
          !source.audio || aCodec === 'aac' || aCodec.startsWith('mp4a') || aCodec === 'mp3';
        if (videoCompatible && audioCompatible) {
          args.push('-c', 'copy', '-movflags', '+faststart');
        } else {
          if (videoCompatible) {
            args.push('-c:v', 'copy');
          } else {
            args.push(
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '23',
              '-pix_fmt',
              'yuv420p',
              '-vf',
              'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            );
          }
          if (!source.audio) {
            args.push('-an');
          } else if (audioCompatible) {
            args.push('-c:a', 'copy');
          } else {
            args.push('-c:a', 'aac', '-b:a', '160k');
          }
          args.push('-movflags', '+faststart');
        }
      } else {
        const videoCompatible =
          vCodec === 'vp9' ||
          vCodec.startsWith('vp09') ||
          vCodec === 'vp8' ||
          vCodec === 'av1' ||
          vCodec.startsWith('av01');
        const audioCompatible = !source.audio || aCodec === 'opus' || aCodec === 'vorbis';
        if (videoCompatible && audioCompatible) {
          args.push('-c', 'copy');
        } else {
          if (videoCompatible) {
            args.push('-c:v', 'copy');
          } else {
            args.push(
              '-c:v',
              'libvpx-vp9',
              '-deadline',
              'good',
              '-cpu-used',
              '4',
              '-crf',
              '32',
              '-b:v',
              '0',
              '-row-mt',
              '1',
            );
          }
          if (!source.audio) {
            args.push('-an');
          } else if (audioCompatible) {
            args.push('-c:a', 'copy');
          } else {
            args.push('-c:a', 'libopus', '-b:a', '128k');
          }
        }
      }
      break;
    }
  }

  if (request.maxOutputBytes) args.push('-fs', String(request.maxOutputBytes + 1));
  args.push('-progress', 'pipe:1', '-nostats', request.output);
  return args;
}

export async function convert(request: ConvertRequest): Promise<void> {
  const source: ProbeResult =
    request.spec.kind === 'remux' && request.durationSeconds !== undefined
      ? { durationSeconds: request.durationSeconds }
      : await probe(request.input, request);
  const duration = request.durationSeconds ?? source.durationSeconds;

  if (request.spec.kind === 'audio' && !source.audio) {
    throw seraError('CONVERSION_FAILED', {
      message: 'This media has no audio track to extract.',
      hint: 'Choose a video format instead.',
      detail: 'no audio stream in source',
    });
  }

  let lastPercent = 0;
  let lastOutTimeSeconds = 0;
  const onLine = (line: string): void => {
    const [key, value] = line.split('=');
    if (key !== 'out_time_us' && key !== 'out_time_ms') return;
    if (!value || value === 'N/A') return;
    const micros = Number(value);
    if (!Number.isFinite(micros)) return;
    lastOutTimeSeconds = Math.max(lastOutTimeSeconds, micros / 1_000_000);
    if (!duration || duration <= 0) return;
    const percent = Math.min(99, (micros / 1_000_000 / duration) * 100);
    if (percent > lastPercent) {
      lastPercent = percent;
      request.onProgress?.(percent);
    }
  };

  let preparedTag: PreparedAudioTagArgs | undefined;
  if (
    request.spec.kind === 'audio' &&
    request.audioTagging &&
    TAGGABLE_AUDIO_EXTENSIONS.has(request.spec.container)
  ) {
    preparedTag = await prepareAudioMetadataFile({
      extension: request.spec.container,
      tags: request.audioTagging.tags,
      ...(request.audioTagging.coverPath ? { coverPath: request.audioTagging.coverPath } : {}),
      scratchDir: request.audioTagging.scratchDir,
      options: request,
    }).catch(() => undefined);
  }

  const args = buildArgs(request, source, preparedTag);
  const result = await run(request.ffmpegPath, {
    args,
    cwd: dirname(request.output),
    timeoutMs: request.timeoutMs,
    onStdoutLine: onLine,
    ...(request.signal ? { signal: request.signal } : {}),
  });

  if (result.code !== 0) {
    throw seraError('CONVERSION_FAILED', {
      detail: `ffmpeg exit ${result.code} for ${request.spec.kind}: ${result.stderrTail.slice(-500)}`,
    });
  }
  if (request.maxOutputBytes) {
    const written = await stat(request.output).catch(() => undefined);
    const expectedDuration =
      request.spec.kind === 'gif' && duration !== undefined ? Math.min(duration, 30) : duration;
    const truncatedByLimit =
      written !== undefined &&
      (written.size >= request.maxOutputBytes ||
        (expectedDuration !== undefined &&
          expectedDuration > 1 &&
          written.size >= Math.floor(request.maxOutputBytes * 0.85) &&
          lastOutTimeSeconds > 0 &&
          lastOutTimeSeconds < expectedDuration - 0.5));
    if (truncatedByLimit) {
      await rm(request.output, { force: true }).catch(() => undefined);
      throw seraError('TOO_LARGE', {
        detail: `ffmpeg output hit size ceiling (${written.size} bytes >= ${request.maxOutputBytes})`,
      });
    }
  }
  request.onProgress?.(100);
}

export async function muxStreams(request: {
  readonly videoPath: string;
  readonly audioPath: string;
  readonly output: string;
  readonly container: string;
  readonly ffmpegPath: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes?: number;
  readonly threads?: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const args = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe,data',
    '-i',
    request.videoPath,
    '-i',
    request.audioPath,
    '-threads',
    String(request.threads ?? 2),
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c',
    'copy',
    ...(request.container === 'mp4' || request.container === 'mov'
      ? ['-movflags', '+faststart']
      : []),
    ...(request.maxOutputBytes ? ['-fs', String(request.maxOutputBytes + 1)] : []),
    request.output,
  ];
  const result = await run(request.ffmpegPath, {
    args,
    cwd: dirname(request.output),
    timeoutMs: request.timeoutMs,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  if (result.code !== 0) {
    throw seraError('CONVERSION_FAILED', {
      detail: `ffmpeg mux exit ${result.code}: ${result.stderrTail.slice(-500)}`,
    });
  }
  if (request.maxOutputBytes) {
    const written = await stat(request.output).catch(() => undefined);
    if (written && written.size >= request.maxOutputBytes) {
      await rm(request.output, { force: true }).catch(() => undefined);
      throw seraError('TOO_LARGE', {
        detail: `ffmpeg mux hit size ceiling (${written.size} bytes >= ${request.maxOutputBytes})`,
      });
    }
  }
}

const ffmpegVersionCache = new Map<string, { version: string; expiresAt: number }>();
const FFMPEG_VERSION_CACHE_TTL_MS = 10 * 60_000;

export async function ffmpegVersion(ffmpegPath: string, timeoutMs = 10_000): Promise<string> {
  const cached = ffmpegVersionCache.get(ffmpegPath);
  if (cached && Date.now() < cached.expiresAt) return cached.version;
  const result = await run(ffmpegPath, {
    args: ['-hide_banner', '-version'],
    timeoutMs,
    captureStdout: true,
    maxStdoutBytes: 256 * 1024,
  });
  if (result.code !== 0) {
    throw seraError('INTERNAL', { detail: `ffmpeg -version exited ${result.code}` });
  }
  const first = result.stdout.split('\n')[0] ?? '';
  const resolved = /ffmpeg version (\S+)/.exec(first)?.[1] ?? first.trim();
  ffmpegVersionCache.set(ffmpegPath, {
    version: resolved,
    expiresAt: Date.now() + FFMPEG_VERSION_CACHE_TTL_MS,
  });
  return resolved;
}

export function resetFfmpegVersionCache(): void {
  ffmpegVersionCache.clear();
}
