import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { seraError, SeraError } from '../errors.js';
import { sanitizeFetchHeaders, type FetchHeaders } from '../providers/types.js';
import { confineToHttp } from '../security/egress.js';
import { scrubCredentials } from '../security/url.js';
import { run } from '../util/spawn.js';
import type { YtdlpInfo } from './ytdlp-types.js';
import { closeYtdlpWorkers, dumpInfoViaWarmWorker } from './ytdlp-worker.js';

export { closeYtdlpWorkers, scrubCredentials };

interface YtdlpOptions {
  readonly binary: string;
  readonly ffmpegPath?: string;
  readonly proxy?: string;
  readonly noProxy?: readonly string[];
  readonly cacheDir?: string;

  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly extractorArgs?: readonly string[];
  readonly useExtractors?: string;
  readonly headers?: FetchHeaders;
}

interface DownloadRequest extends YtdlpOptions {
  readonly url: string;
  readonly format: string;
  readonly workdir: string;
  readonly outputTemplate: string;
  readonly maxFilesizeBytes?: number;
  readonly concurrentFragments?: number;
  readonly proxy?: string;

  readonly mergeContainer?: string;
  readonly remuxContainer?: string;
  readonly audioFormat?: string;
  readonly audioQuality?: string;
  readonly playlistItem?: number;
  readonly expectedTotalBytes?: number;
  readonly subtitles?: { readonly lang: string; readonly auto: boolean };
  readonly sections?: {
    readonly start: number;
    readonly end?: number;
    readonly forceKeyframes: boolean;
  };
  readonly loadInfoJsonPath?: string;
  readonly onProgress?: (progress: YtdlpProgress) => void;
}

export function sectionArgs(sections: NonNullable<DownloadRequest['sections']>): string[] {
  const range = `*${String(sections.start)}-${sections.end !== undefined ? String(sections.end) : 'inf'}`;
  return [
    '--download-sections',
    range,
    ...(sections.forceKeyframes ? ['--force-keyframes-at-cuts'] : []),
  ];
}

interface YtdlpProgress {
  readonly percent: number;
  readonly bytesDownloaded: number;
  readonly bytesTotal?: number;
  readonly speedBytesPerSecond?: number;
  readonly etaSeconds?: number;
  readonly postprocessor?: string;
}

const SEP = '\u0001';
const PROGRESS_PREFIX = 'SERA-PROGRESS';
const POSTPROCESS_PREFIX = 'SERA-POSTPROCESS';

const DOWNLOAD_TEMPLATE = [
  `download:${PROGRESS_PREFIX}`,
  '%(progress.status)s',
  '%(progress.downloaded_bytes)s',
  '%(progress.total_bytes)s',
  '%(progress.total_bytes_estimate)s',
  '%(progress.speed)s',
  '%(progress.eta)s',
  '%(info.format_id)s',
].join(SEP);

const POSTPROCESS_TEMPLATE = [
  `postprocess:${POSTPROCESS_PREFIX}`,
  '%(progress.status)s',
  '%(progress.postprocessor)s',
].join(SEP);

function assertHttpUrl(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw seraError('BLOCKED_ADDRESS', { detail: `egress: protocol ${parsed.protocol}` });
    }
  } catch (error) {
    if (error instanceof SeraError) throw error;
    throw seraError('INVALID_URL', { detail: `invalid url: ${url}`, cause: error });
  }
}

const POT_BASE_URL_PREFIX = 'youtubepot-bgutilhttp:base_url=';

export function ytdlpNoProxy(
  options: Pick<YtdlpOptions, 'noProxy' | 'extractorArgs'>,
): string | undefined {
  const hosts = new Set<string>();
  for (const host of options.noProxy ?? []) {
    const trimmed = host.trim();
    if (trimmed) hosts.add(trimmed);
  }
  for (const arg of options.extractorArgs ?? []) {
    if (!arg.toLowerCase().startsWith(POT_BASE_URL_PREFIX)) continue;
    const rawUrl = arg.slice(POT_BASE_URL_PREFIX.length).split(';')[0]?.trim();
    if (!rawUrl) continue;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) hosts.add(parsed.hostname);
    } catch {
      continue;
    }
  }
  if (!hosts.size) return undefined;
  const existing = (process.env.NO_PROXY ?? process.env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of existing) hosts.add(entry);
  return [...hosts].join(',');
}

function ytdlpEnv(options: YtdlpOptions): NodeJS.ProcessEnv | undefined {
  const noProxy = ytdlpNoProxy(options);
  const env: NodeJS.ProcessEnv = {};
  if (noProxy) {
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
  }
  if (options.cacheDir) {
    env.XDG_CACHE_HOME = options.cacheDir;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

export function headerArgs(headers: FetchHeaders | undefined): string[] {
  const safe = sanitizeFetchHeaders(headers, { allowPrivateAddresses: true });
  if (!safe) return [];
  const args: string[] = [];
  if (safe.referer) args.push('--referer', safe.referer);
  if (safe.origin) args.push('--add-header', `Origin:${safe.origin}`);
  if (safe.userAgent) args.push('--user-agent', safe.userAgent);
  return args;
}

function baseArgs(options: YtdlpOptions, mode: 'resolve' | 'download' = 'download'): string[] {
  const args = [
    '--ignore-config',
    '--no-warnings',
    '--no-colors',
    '--no-playlist',
    '--no-mtime',
    '--socket-timeout',
    mode === 'resolve' ? '8' : '15',
    '--retries',
    mode === 'resolve' ? '1' : '3',
    ...(mode === 'download' ? ['--fragment-retries', '5'] : []),
    '--extractor-retries',
    mode === 'resolve' ? '0' : '2',
  ];
  if (options.cacheDir) args.push('--cache-dir', options.cacheDir);
  if (options.ffmpegPath) args.push('--ffmpeg-location', options.ffmpegPath);
  if (options.proxy) args.push('--proxy', options.proxy);
  for (const extractorArg of options.extractorArgs ?? []) {
    args.push('--extractor-args', extractorArg);
  }
  args.push(...headerArgs(options.headers));
  const useExtractors = options.useExtractors ?? 'default,-generic';
  args.push('--use-extractors', useExtractors);
  return args;
}

export const MAX_RAW_INFO_JSON_BYTES = 2 * 1024 * 1024;

const STRIPPED_INFO_FIELDS = new Set([
  'thumbnails',
  'heatmap',
  'chapters',
  'description',
  'comments',
  'tags',
  'categories',
  'cast',
  'creators',
  'subtitles_info',
  'automatic_captions_info',
]);

function stripInfoBloat(
  record: Record<string, unknown>,
  options: { readonly trimAutoCaptions: boolean; readonly stripStoryboards: boolean },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === '_rawJson' || STRIPPED_INFO_FIELDS.has(key)) continue;
    if (key === 'formats' && options.stripStoryboards && Array.isArray(value)) {
      out[key] = value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const format = item as { ext?: unknown; protocol?: unknown };
        return format.ext !== 'mhtml' && format.protocol !== 'mhtml';
      });
      continue;
    }
    if (
      key === 'automatic_captions' &&
      options.trimAutoCaptions &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const lang = typeof record.language === 'string' ? record.language : undefined;
      const kept: Record<string, unknown> = {};
      for (const [captionLang, tracks] of Object.entries(value as Record<string, unknown>)) {
        if (captionLang.endsWith('-orig') || (lang !== undefined && captionLang === lang)) {
          kept[captionLang] = tracks;
        }
      }
      if (Object.keys(kept).length > 0) out[key] = kept;
      continue;
    }
    if (key === 'entries' && Array.isArray(value)) {
      out[key] = (value as unknown[]).map((entry: unknown) =>
        entry && typeof entry === 'object' && !Array.isArray(entry)
          ? stripInfoBloat(entry as Record<string, unknown>, options)
          : entry,
      );
      continue;
    }
    out[key] = value;
  }
  return out;
}

function hasManyAutoCaptions(record: Record<string, unknown>): boolean {
  const captions = record.automatic_captions;
  if (captions && typeof captions === 'object' && !Array.isArray(captions)) {
    if (Object.keys(captions as Record<string, unknown>).length > 8) return true;
  }
  if (Array.isArray(record.entries)) {
    return (record.entries as unknown[]).some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        hasManyAutoCaptions(entry as Record<string, unknown>),
    );
  }
  return false;
}

export function compactInfoJson(
  info: YtdlpInfo,
  maxBytes = MAX_RAW_INFO_JSON_BYTES,
): string | undefined {
  try {
    const raw = info as Record<string, unknown>;
    const trimInitially = hasManyAutoCaptions(raw);
    const firstPass = JSON.stringify(
      stripInfoBloat(raw, { trimAutoCaptions: trimInitially, stripStoryboards: true }),
    );
    if (Buffer.byteLength(firstPass, 'utf8') <= maxBytes) return firstPass;

    if (!trimInitially) {
      const trimmed = JSON.stringify(
        stripInfoBloat(raw, { trimAutoCaptions: true, stripStoryboards: true }),
      );
      if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function dumpInfo(
  url: string,
  options: YtdlpOptions & {
    readonly playlist?: boolean;
    readonly flatPlaylist?: boolean;
    readonly maxEntries?: number;
  },
): Promise<YtdlpInfo> {
  assertHttpUrl(url);
  const args = baseArgs(options, 'resolve');
  if (options.playlist) {
    const index = args.indexOf('--no-playlist');
    if (index >= 0) args.splice(index, 1);
    const playlistEnd = options.maxEntries !== undefined ? Math.min(100, options.maxEntries) : 100;
    args.push('--yes-playlist', '--playlist-end', String(playlistEnd));
  }
  if (options.flatPlaylist) args.push('--flat-playlist');

  args.push('--dump-single-json', '--', url);

  const env = ytdlpEnv(options);
  const warmOutcome = await dumpInfoViaWarmWorker(options.binary, {
    args,
    url,
    timeoutMs: options.timeoutMs,
    ...(env ? { env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  let parsed: YtdlpInfo;
  if (warmOutcome.used) {
    if (!warmOutcome.ok) throw classifyYtdlpFailure(warmOutcome.stderr, warmOutcome.code);
    parsed = warmOutcome.info;
  } else {
    const result = await run(options.binary, {
      args,
      timeoutMs: options.timeoutMs,
      captureStdout: true,
      maxStdoutBytes: 16 * 1024 * 1024,
      ...(env ? { env } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (result.code !== 0) throw classifyYtdlpFailure(result.stderrTail, result.code);

    try {
      parsed = JSON.parse(result.stdout) as YtdlpInfo;
    } catch (cause) {
      throw seraError('PROVIDER_UNAVAILABLE', {
        detail: 'yt-dlp produced unparseable JSON',
        cause,
      });
    }
  }
  assertNotDrmProtected(parsed);
  if (!options.flatPlaylist) {
    const compacted = compactInfoJson(parsed);
    if (compacted !== undefined) {
      return { ...parsed, _rawJson: compacted };
    }
  }
  return parsed;
}

function isTruthyDrmValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    return Boolean(lower) && !['none', 'false', 'no', 'na', 'null', '0'].includes(lower);
  }
  return Boolean(value);
}

export function assertNotDrmProtected(info: YtdlpInfo): void {
  const raw = info as Record<string, unknown>;
  if (isTruthyDrmValue(raw.drm)) {
    throw seraError('DRM_PROTECTED', { detail: `drm: ${String(raw.drm)}` });
  }
  const formats = info.formats ?? [];
  const mediaFormats = formats.filter((f) => f.ext !== 'mhtml' && f.protocol !== 'mhtml');
  if (
    mediaFormats.length > 0 &&
    mediaFormats.every((f) => isTruthyDrmValue((f as Record<string, unknown>).drm))
  ) {
    throw seraError('DRM_PROTECTED', { detail: 'all formats are DRM protected' });
  }
}

export async function download(request: DownloadRequest): Promise<void> {
  assertHttpUrl(request.url);
  const args = baseArgs(request);

  if (request.playlistItem !== undefined) {
    const index = args.indexOf('--no-playlist');
    if (index >= 0) args.splice(index, 1);
    args.push('--yes-playlist', '--playlist-items', String(request.playlistItem));
  }

  const concurrentFragments = Math.max(
    1,
    Math.min(16, Math.trunc(request.concurrentFragments ?? 8)),
  );

  args.push(
    '--newline',
    '--progress',
    '--progress-template',
    DOWNLOAD_TEMPLATE,
    '--progress-template',
    POSTPROCESS_TEMPLATE,
    '--concurrent-fragments',
    String(concurrentFragments),
    '--buffer-size',
    '256K',
    '--http-chunk-size',
    '10M',
    '--paths',
    `temp:${request.workdir}`,
    '--paths',
    `home:${request.workdir}`,
    '--output',
    request.outputTemplate,
    '--format',
    confineToHttp(request.format),
    '--downloader-args',
    'ffmpeg_i:-protocol_whitelist http,https,tls,tcp,httpproxy',
    '--no-overwrites',
    '--no-post-overwrites',
  );
  if (request.sections) args.push(...sectionArgs(request.sections));
  if (request.subtitles) {
    args.push(...subtitleArgs(request.subtitles), '--embed-subs');
  }
  if (request.mergeContainer) args.push('--merge-output-format', request.mergeContainer);
  if (request.remuxContainer) args.push('--remux-video', request.remuxContainer);
  if (request.audioFormat) {
    args.push('--extract-audio', '--audio-format', request.audioFormat);
    args.push('--audio-quality', request.audioQuality ?? '0');
  }
  if (request.maxFilesizeBytes) args.push('--max-filesize', String(request.maxFilesizeBytes));

  if (request.loadInfoJsonPath) {
    args.push('--load-info-json', request.loadInfoJsonPath);
  } else {
    args.push('--', request.url);
  }

  const bytesByFormat = new Map<string, number>();
  const totalsByFormat = new Map<string, number>();
  let lastPercent = 0;
  let sizeExceeded = false;
  const sizeAbort = new AbortController();
  const combinedSignal = request.signal
    ? AbortSignal.any([request.signal, sizeAbort.signal])
    : sizeAbort.signal;

  const emit = (line: string): void => {
    if (line.startsWith(POSTPROCESS_PREFIX)) {
      const [, status, name] = line.split(SEP);
      if (status === 'started' && name && name !== 'NA') {
        request.onProgress?.({
          percent: lastPercent,
          bytesDownloaded: sum(bytesByFormat),
          postprocessor: name,
        });
      }
      return;
    }
    if (!line.startsWith(PROGRESS_PREFIX)) return;

    const [, status, downloaded, total, totalEstimate, speed, eta, formatId] = line.split(SEP);
    const rawDone = parseNumeric(downloaded);
    if (rawDone === undefined) return;
    const done = Math.round(rawDone);

    const streamKey = formatId && formatId !== 'NA' ? formatId : 'default';
    bytesByFormat.set(streamKey, done);
    const bytesDownloaded = Math.round(sum(bytesByFormat));
    if (request.maxFilesizeBytes !== undefined && bytesDownloaded > request.maxFilesizeBytes) {
      sizeExceeded = true;
      sizeAbort.abort();
      return;
    }

    const rawTotalForStream = parseNumeric(total) ?? parseNumeric(totalEstimate);
    if (rawTotalForStream !== undefined) {
      totalsByFormat.set(streamKey, Math.max(done, Math.round(rawTotalForStream)));
    }
    const rawBytesTotal =
      request.expectedTotalBytes ??
      (totalsByFormat.size === bytesByFormat.size && totalsByFormat.size > 0
        ? sum(totalsByFormat)
        : undefined);
    const bytesTotal = rawBytesTotal !== undefined ? Math.round(rawBytesTotal) : undefined;

    if (bytesTotal && bytesTotal > 0) {
      lastPercent = Math.max(lastPercent, Math.min(99.5, (bytesDownloaded / bytesTotal) * 100));
    } else if (status === 'finished' && !request.mergeContainer) {
      lastPercent = Math.max(lastPercent, 99);
    }

    const progress: {
      percent: number;
      bytesDownloaded: number;
      bytesTotal?: number;
      speedBytesPerSecond?: number;
      etaSeconds?: number;
    } = { percent: lastPercent, bytesDownloaded };
    if (bytesTotal !== undefined) progress.bytesTotal = bytesTotal;
    const speedValue = parseNumeric(speed);
    if (speedValue !== undefined) progress.speedBytesPerSecond = speedValue;
    const etaValue = parseNumeric(eta);
    if (etaValue !== undefined) progress.etaSeconds = etaValue;
    request.onProgress?.(progress);
  };

  let result;
  const env = ytdlpEnv(request);
  try {
    result = await run(request.binary, {
      args,
      cwd: request.workdir,
      timeoutMs: request.timeoutMs,
      onStdoutLine: emit,
      ...(env ? { env } : {}),
      signal: combinedSignal,
    });
  } catch (error) {
    if (sizeExceeded) {
      throw seraError('TOO_LARGE', {
        detail: `yt-dlp download exceeded ${String(request.maxFilesizeBytes)} bytes`,
      });
    }
    throw error;
  }

  if (sizeExceeded) {
    throw seraError('TOO_LARGE', {
      detail: `yt-dlp download exceeded ${String(request.maxFilesizeBytes)} bytes`,
    });
  }
  if (result.code !== 0) throw classifyYtdlpFailure(result.stderrTail, result.code);
}

export function subtitleArgs(track: { readonly lang: string; readonly auto: boolean }): string[] {
  return [track.auto ? '--write-auto-subs' : '--write-subs', '--sub-langs', track.lang];
}

interface SubtitleDownloadRequest extends YtdlpOptions {
  readonly url: string;
  readonly workdir: string;
  readonly lang: string;
  readonly auto: boolean;
  readonly format: 'srt' | 'vtt';
  readonly playlistItem?: number;
  readonly loadInfoJsonPath?: string;
}

export async function downloadSubtitles(request: SubtitleDownloadRequest): Promise<string> {
  assertHttpUrl(request.url);
  const args = baseArgs(request);
  if (request.playlistItem !== undefined) {
    const index = args.indexOf('--no-playlist');
    if (index >= 0) args.splice(index, 1);
    args.push('--yes-playlist', '--playlist-items', String(request.playlistItem));
  }
  args.push(
    '--skip-download',
    ...subtitleArgs(request),
    '--sub-format',
    `${request.format}/best`,
    '--convert-subs',
    request.format,
    '--paths',
    `temp:${request.workdir}`,
    '--paths',
    `home:${request.workdir}`,
    '--output',
    'subtitle.%(ext)s',
  );
  if (request.loadInfoJsonPath) {
    args.push('--load-info-json', request.loadInfoJsonPath);
  } else {
    args.push('--', request.url);
  }

  const env = ytdlpEnv(request);
  const result = await run(request.binary, {
    args,
    cwd: request.workdir,
    timeoutMs: request.timeoutMs,
    ...(env ? { env } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  if (result.code !== 0) throw classifyYtdlpFailure(result.stderrTail, result.code);

  const written = (await readdir(request.workdir)).find((name) =>
    name.endsWith(`.${request.format}`),
  );
  if (!written) {
    throw seraError('MEDIA_UNAVAILABLE', {
      message: 'Those subtitles are not available any more.',
      detail: `no .${request.format} written for ${request.lang}`,
    });
  }
  return join(request.workdir, written);
}

function sum(map: Map<string, number>): number {
  let total = 0;
  for (const value of map.values()) total += value;
  return total;
}

function parseNumeric(value: string | undefined): number | undefined {
  if (!value || value === 'NA') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const versionCache = new Map<string, { version: string; expiresAt: number }>();
const versionInFlight = new Map<string, Promise<string>>();
const VERSION_CACHE_TTL_MS = 10 * 60_000;

function refreshVersion(binary: string, timeoutMs: number): Promise<string> {
  const existing = versionInFlight.get(binary);
  if (existing) return existing;
  const pending = run(binary, { args: ['--version'], timeoutMs, captureStdout: true })
    .then((result) => {
      if (result.code !== 0) {
        throw seraError('INTERNAL', { detail: `yt-dlp --version exited ${result.code}` });
      }
      const resolved = result.stdout.trim();
      versionCache.set(binary, { version: resolved, expiresAt: Date.now() + VERSION_CACHE_TTL_MS });
      return resolved;
    })
    .finally(() => {
      versionInFlight.delete(binary);
    });
  versionInFlight.set(binary, pending);
  return pending;
}

export async function version(binary: string, timeoutMs = 10_000): Promise<string> {
  const cached = versionCache.get(binary);
  if (cached) {
    if (Date.now() >= cached.expiresAt) {
      void refreshVersion(binary, timeoutMs).catch(() => undefined);
    }
    return cached.version;
  }
  return refreshVersion(binary, timeoutMs);
}

export function peekVersion(binary: string, timeoutMs = 10_000): string | undefined {
  const cached = versionCache.get(binary);
  if (cached) {
    if (Date.now() >= cached.expiresAt) {
      void refreshVersion(binary, timeoutMs).catch(() => undefined);
    }
    return cached.version;
  }
  void refreshVersion(binary, timeoutMs).catch(() => undefined);
  return undefined;
}

export function resetVersionCache(): void {
  versionCache.clear();
  versionInFlight.clear();
}

export function classifyYtdlpFailure(stderr: string, exitCode: number): SeraError {
  const errorLines = stderr.split(/\r?\n/).filter((line) => /^\s*error:/i.test(line));
  const text = (errorLines.length ? errorLines.join('\n') : stderr).toLowerCase();
  const detail = `yt-dlp exit ${exitCode}: ${scrubCredentials(stderr).slice(-600)}`;

  const has = (...needles: string[]): boolean => needles.some((n) => text.includes(n));

  if (has('is private', 'private video', 'private account', 'this post is private')) {
    return seraError('PRIVATE_CONTENT', { detail });
  }
  if (
    has(
      'sign in to confirm your age',
      'age-restricted',
      'age restricted',
      'inappropriate for some users',
    )
  ) {
    return seraError('AGE_RESTRICTED', { detail });
  }
  if (
    has(
      'protected by widevine',
      'widevine',
      'fairplay',
      'playready',
      'clearkey',
      'drm protected',
      'drm_protected',
      'is encrypted',
      'encrypted media',
      'encrypted_media',
      'sample-aes',
      'this video is drm protected',
      'known to use drm',
    )
  ) {
    return seraError('DRM_PROTECTED', { detail });
  }
  if (
    has(
      'paywall',
      'subscription required',
      'subscribers only',
      'premium only',
      'requires a subscription',
      'paid content',
      'members-only',
      'members only',
    )
  ) {
    return seraError('PROVIDER_AUTH_REQUIRED', { detail });
  }
  if (
    has(
      "you're not a bot",
      'you’re not a bot',
      'not a bot',
      'confirm you are not a bot',
      'unusual traffic',
      'suspicious activity',
      'your ip may be blocked',
      'ip is blocked',
      'blocked by cloudflare',
    ) ||
    (has('http error 403') && has('impersonate', 'cloudflare', 'blocked', 'access denied'))
  ) {
    return seraError('SOURCE_BLOCKED', { detail });
  }
  if (
    has(
      'sign in to confirm',
      'login required',
      'requires authentication',
      'use --cookies',
      'account is required',
      "you're not signed in",
      'only available for registered users',
      'use --username',
      'provide account credentials',
      'you need to log in',
      'please log in',
      'login is required',
    )
  ) {
    return seraError('LOGIN_REQUIRED', { detail });
  }
  if (
    has(
      'not available in your country',
      'available in your country',
      'not available from your location',
      'geo restricted',
      'geo-restricted',
      'geo restriction',
      'blocked in your country',
      'blocked it in your country',
    )
  ) {
    return seraError('GEO_RESTRICTED', { detail });
  }
  if (
    has('live event will begin', 'is not yet available', 'premieres in', 'live stream is offline')
  ) {
    return seraError('LIVE_IN_PROGRESS', { detail });
  }
  if (has('http error 429', 'too many requests', 'rate-limit', 'rate limit')) {
    return seraError('RATE_LIMITED', { detail });
  }
  if (
    has(
      'no video could be found',
      'there is no video in this post',
      'no media found',
      'unable to find any media',
    )
  ) {
    return seraError('UNSUPPORTED_SOURCE', {
      detail: detail ? `no extractable video: ${detail}` : 'no extractable video',
    });
  }
  if (has('primarily used for piracy')) {
    return seraError('UNSUPPORTED_SOURCE', {
      message: "This site isn't supported.",
      hint: 'Try the link on the site that published the video.',
      detail,
    });
  }
  if (
    has(
      'unsupported url',
      'no suitable inforextractor',
      'no suitable extractor',
      'is not a valid url',
      'this channel does not have a',
    )
  ) {
    return seraError('UNSUPPORTED_SOURCE', { detail });
  }
  if (
    has(
      'video unavailable',
      'this video is not available',
      'has been removed',
      'no longer available',
      'page does not exist',
      'account has been suspended',
    ) ||
    (!has('fragment') && has('http error 404', 'not found'))
  ) {
    return seraError('MEDIA_UNAVAILABLE', { detail });
  }
  if (has('requested format is not available', 'no video formats found', 'no formats found')) {
    return seraError('MEDIA_UNAVAILABLE', {
      message: 'The requested quality is no longer available.',
      hint: 'Analyze the link again to refresh the format list.',
      detail,
    });
  }
  if (has('file is larger than max-filesize', 'exceeds --max-filesize')) {
    return seraError('TOO_LARGE', { detail });
  }
  if (
    has(
      'unable to download webpage',
      'connection reset',
      'connection refused',
      'temporary failure in name resolution',
      'timed out',
      'unable to connect',
      'ssl',
    )
  ) {
    return seraError('NETWORK_ERROR', { detail });
  }
  if (has('unable to extract', 'failed to parse', 'unable to recognize', 'extractor')) {
    return seraError('PROVIDER_UNAVAILABLE', {
      hint: 'This usually clears once the extractor is updated.',
      detail,
    });
  }
  return seraError('PROVIDER_UNAVAILABLE', { detail });
}
