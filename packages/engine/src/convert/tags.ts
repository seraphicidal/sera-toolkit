import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { seraError } from '../errors.js';
import { TAGGABLE_AUDIO_EXTENSIONS } from '../util/media-constants.js';
import { run } from '../util/spawn.js';
import { probe, type FfmpegOptions } from './ffmpeg.js';

export const TAGGABLE_AUDIO = TAGGABLE_AUDIO_EXTENSIONS;

export interface AudioTags {
  readonly title?: string;
  readonly artist?: string;
  readonly album?: string;
}

interface TagAudioRequest extends FfmpegOptions {
  readonly input: string;
  readonly output: string;
  readonly tags: AudioTags;
  readonly coverPath?: string;
  readonly scratchDir: string;
}

export function escapeMetadata(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[=;#\\\n]/g, (character) => `\\${character}`);
}

export function jpegDimensions(
  jpeg: Buffer,
): { readonly width: number; readonly height: number } | undefined {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 1 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < jpeg.length && jpeg[offset] === 0xff) offset += 1;
    if (offset >= jpeg.length) break;
    const marker = jpeg[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > jpeg.length) break;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 7 || offset + 7 > jpeg.length) break;
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return undefined;
    }
    offset += length;
  }
  return undefined;
}

export function pictureBlock(jpeg: Buffer, width: number, height: number): string {
  const mime = Buffer.from('image/jpeg', 'ascii');
  const parts: Buffer[] = [];
  const u32 = (value: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(value);
    parts.push(b);
  };
  u32(3);
  u32(mime.length);
  parts.push(mime);
  u32(0);
  u32(width);
  u32(height);
  u32(24);
  u32(0);
  u32(jpeg.length);
  parts.push(jpeg);
  return Buffer.concat(parts).toString('base64');
}

export async function squareCover(
  input: string,
  output: string,
  options: FfmpegOptions,
): Promise<void> {
  const result = await run(options.ffmpegPath, {
    args: [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-protocol_whitelist',
      'file,pipe,data',
      '-i',
      input,
      '-vf',
      "crop='min(iw,ih)':'min(iw,ih)',scale='min(1000,iw)':'min(1000,ih)'",
      '-frames:v',
      '1',
      '-q:v',
      '3',
      output,
    ],
    timeoutMs: Math.min(options.timeoutMs, 60_000),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (result.code !== 0) {
    throw seraError('CONVERSION_FAILED', {
      detail: `cover crop exit ${result.code}: ${result.stderrTail.slice(-300)}`,
    });
  }
}

export async function prepareAudioMetadataFile(args: {
  readonly extension: string;
  readonly tags: AudioTags;
  readonly coverPath?: string;
  readonly scratchDir: string;
  readonly options: FfmpegOptions;
}): Promise<{ readonly metadataPath: string; readonly attachPicturePath?: string }> {
  const lines = [';FFMETADATA1'];
  const { title, artist, album } = args.tags;
  if (title) lines.push(`title=${escapeMetadata(title)}`);
  if (artist) lines.push(`artist=${escapeMetadata(artist)}`);
  if (album) lines.push(`album=${escapeMetadata(album)}`);

  const oggCover = args.extension === 'opus' && args.coverPath;
  if (oggCover) {
    const jpeg = await readFile(args.coverPath);
    const dims = jpegDimensions(jpeg);
    let width = dims?.width;
    let height = dims?.height;
    if (width === undefined || height === undefined) {
      const cover = await probe(args.coverPath, args.options);
      width = cover.video?.width ?? 0;
      height = cover.video?.height ?? 0;
    }
    lines.push(`METADATA_BLOCK_PICTURE=${escapeMetadata(pictureBlock(jpeg, width, height))}`);
  }

  const metadataPath = join(args.scratchDir, 'tags.ffmeta');
  await writeFile(metadataPath, `${lines.join('\n')}\n`, 'utf8');
  return {
    metadataPath,
    ...(args.coverPath && !oggCover ? { attachPicturePath: args.coverPath } : {}),
  };
}

export async function tagAudio(request: TagAudioRequest): Promise<void> {
  const extension = extname(request.output).slice(1).toLowerCase();
  if (!TAGGABLE_AUDIO.has(extension)) {
    throw seraError('CONVERSION_FAILED', { detail: `cannot tag .${extension}` });
  }

  const { metadataPath, attachPicturePath } = await prepareAudioMetadataFile({
    extension,
    tags: request.tags,
    ...(request.coverPath ? { coverPath: request.coverPath } : {}),
    scratchDir: request.scratchDir,
    options: request,
  });

  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-protocol_whitelist',
    'file,pipe,data',
    '-i',
    request.input,
    '-i',
    metadataPath,
    ...(attachPicturePath ? ['-i', attachPicturePath] : []),
    '-map',
    '0:a',
    ...(attachPicturePath ? ['-map', '2:v'] : []),
    '-map_metadata',
    '1',
    '-c',
    'copy',
    ...(attachPicturePath
      ? ['-disposition:v', 'attached_pic', '-metadata:s:v', 'title=Cover']
      : []),
    ...(extension === 'mp3' ? ['-id3v2_version', '3'] : []),
    ...(extension === 'm4a' ? ['-movflags', '+faststart'] : []),
    request.output,
  ];

  const result = await run(request.ffmpegPath, {
    args,
    timeoutMs: Math.min(request.timeoutMs, 120_000),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  if (result.code !== 0) {
    throw seraError('CONVERSION_FAILED', {
      detail: `ffmpeg tag exit ${result.code}: ${result.stderrTail.slice(-500)}`,
    });
  }
}
