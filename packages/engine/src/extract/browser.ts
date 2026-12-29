import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { Readable } from 'node:stream';
import type { MediaKind } from '@sera/contracts/types';
import { SeraError, seraError } from '../errors.js';
import { hostMatchesAny, urlExtension, validateProviderUrl } from '../security/url.js';

export interface BrowserRequestHeaders {
  readonly referer?: string;
  readonly origin?: string;
  readonly userAgent?: string;
}

export type BrowserMediaFormat = 'hls' | 'dash' | 'progressive' | 'audio';

export interface BrowserSniffedMedia {
  readonly url: string;
  readonly kind: Extract<MediaKind, 'video' | 'audio'>;
  readonly format: BrowserMediaFormat;
  readonly mimeType?: string;
  readonly contentLength?: number;
  readonly width?: number;
  readonly height?: number;
  readonly headers?: BrowserRequestHeaders;
  readonly source: 'network' | 'dom';
}

export interface BrowserSniffedEmbed {
  readonly url: string;
  readonly source: 'iframe';
}

export interface BrowserSniffResult {
  readonly title?: string;
  readonly thumbnail?: string;
  readonly drmProtected: boolean;
  readonly media: readonly BrowserSniffedMedia[];
  readonly embeds: readonly BrowserSniffedEmbed[];
  readonly unavailableReason?: 'disabled' | 'no-binary';
}

export interface CdpClient {
  readonly pageSessionId?: string;
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, listener: (params: Record<string, unknown>, sessionId?: string) => void): void;
  off(event: string, listener: (params: Record<string, unknown>, sessionId?: string) => void): void;
  close(): Promise<void>;
}

export interface BrowserSession {
  readonly cdp: CdpClient;
  readonly close: () => Promise<void>;
}

export interface BrowserLaunchRequest {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly userDataDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type BrowserLauncher = (request: BrowserLaunchRequest) => Promise<BrowserSession>;

export interface BrowserSniffOptions {
  readonly proxyUrl: string;
  readonly executablePath?: string;
  readonly enabled?: boolean;
  readonly timeoutMs?: number;
  readonly settleMs?: number;
  readonly maxConcurrent?: number;
  readonly noSandbox?: boolean;
  readonly allowPrivateAddresses?: boolean;
  readonly allowUrl?: (url: string | URL) => URL;
  readonly signal?: AbortSignal;
  readonly launcher?: BrowserLauncher;
}

export interface FindBrowserOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly exists?: (candidatePath: string) => boolean;
  readonly readdir?: (dirPath: string) => readonly string[];
}

export interface BuildChromiumArgsOptions {
  readonly proxyUrl: string;
  readonly userDataDir: string;
  readonly noSandbox?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly isRoot?: boolean;
}

interface TrackedRequest {
  url: string;
  method: string;
  resourceType?: string;
  headers?: BrowserRequestHeaders;
}

interface CandidateRecord {
  url: string;
  kind: Extract<MediaKind, 'video' | 'audio'>;
  format: BrowserMediaFormat;
  mimeType?: string;
  contentLength?: number;
  width?: number;
  height?: number;
  headers?: BrowserRequestHeaders;
  source: 'network' | 'dom';
  order: number;
}

interface DomSnapshot {
  readonly pageUrl?: string;
  readonly title?: string;
  readonly thumbnail?: string;
  readonly userAgent?: string;
  readonly drmObserved: boolean;
  readonly media: readonly {
    readonly url: string;
    readonly kind: 'video' | 'audio';
    readonly mimeType?: string;
    readonly width?: number;
    readonly height?: number;
  }[];
  readonly embeds: readonly string[];
}

interface ValidatedProxy {
  readonly normalized: string;
  readonly host: string;
}

interface SemaphoreWaiter {
  readonly limit: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONCURRENT = 2;
const MAX_CONCURRENT_CAP = 8;
const MIN_PROGRESSIVE_BYTES = 1_024;
const MAX_TRACKED_REQUESTS = 2_000;
const MAX_RETURNED_MEDIA = 25;
const MAX_RETURNED_EMBEDS = 15;
const CDP_COMMAND_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;
const MEDIA_FOUND_GRACE_MS = 350;

const PROGRESSIVE_VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'm4v', 'mov', 'ogv', 'mkv']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac']);
const SEGMENT_EXTENSIONS = new Set([
  'm4s',
  'm4f',
  'cmfv',
  'cmfa',
  'ts',
  'm2ts',
  'vtt',
  'srt',
  'ttml',
  'key',
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'svg',
  'ico',
  'css',
  'js',
  'mjs',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'json',
  'html',
  'htm',
]);

const AD_TRACKER_HOSTS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'imasdk.googleapis.com',
  '2mdn.net',
  'adnxs.com',
  'adsrvr.org',
  'taboola.com',
  'outbrain.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'criteo.com',
  'scorecardresearch.com',
  'quantserve.com',
  'moatads.com',
  'amazon-adsystem.com',
  'facebook.net',
  'bat.bing.com',
  'adsystem.com',
  'springserve.com',
  'spotxchange.com',
  'teads.tv',
  'innovid.com',
  'flashtalking.com',
  'adsafeprotected.com',
  'doubleverify.com',
  'sentry.io',
  'newrelic.com',
  'datadoghq.com',
];

const CAPTCHA_EMBED_HOSTS = [
  'recaptcha.net',
  'hcaptcha.com',
  'challenges.cloudflare.com',
  'arkoselabs.com',
  'funcaptcha.com',
  'geetest.com',
];

const AD_HOST_PREFIX_RE =
  /^(?:ads?|adservice|pixel|telemetry|analytics|metrics|beacon|tracking|tracker)\./i;

const SEGMENT_PATH_RE =
  /(?:^|[/._-])(?:init|initialization|seg|segment|chunk|frag|fragment)[-_]?\d*\.(?:mp4|m4v|m4a|webm)$/i;

const BEACON_PATH_RE = /(?:^|\/)(?:pixel|beacon|spacer|blank|1x1)\.[a-z0-9]+$/i;

const MASTER_MANIFEST_RE = /(?:^|[/._-])(?:master|manifest|index|playlist)(?:[/._-]|$)/i;
const SUB_MANIFEST_RE =
  /(?:^|[/._-])(?:chunklist|media[-_]?\d*|audio[-_]?\d*|sub[-_]?\d*|iframe|trickplay|tracks-)(?:[/._-]|$)/i;
const PREVIEW_MEDIA_RE = /(?:^|[/._-])(?:preview|teaser|thumb|hover|sprite)(?:[/._-]|$)/i;

const DRM_URL_MARKER_RE =
  /(?:widevine|playready|fairplay|drmtoday|ezdrm|vudrm|axinom|irdeto|nagra|verimatrix|buydrm|buy-drm|keydelivery\.mediaservices\.windows\.net|cwip-shaka-proxy)/i;
const DRM_LICENSE_PATH_RE = /(?:\/|^)(?:license|getlicense|drm\/license|eme\/license)(?:\/|\?|$)/i;

const BLOCKED_ASSET_PATTERNS = [
  '*://*.doubleclick.net/*',
  '*://*.googlesyndication.com/*',
  '*://*.googleadservices.com/*',
  '*://*.google-analytics.com/*',
  '*://*.googletagmanager.com/*',
  '*://*.imasdk.googleapis.com/*',
  '*://*.adnxs.com/*',
  '*://*.taboola.com/*',
  '*://*.outbrain.com/*',
  '*://*.scorecardresearch.com/*',
  '*://*.quantserve.com/*',
  '*.woff',
  '*.woff2',
  '*.ttf',
  '*.otf',
];

const DRM_OBSERVER_SCRIPT = `(() => {
  try {
    const flag = '__seraDrmObserved';
    if (Object.prototype.hasOwnProperty.call(window, flag)) return;
    Object.defineProperty(window, flag, {
      value: false,
      writable: true,
      configurable: false,
      enumerable: false,
    });
    const report = (reason) => {
      window[flag] = true;
      try {
        if (typeof window.__seraReportDrm === 'function') {
          window.__seraReportDrm(String(reason || 'eme'));
        }
      } catch {}
    };
    const isDrmKeySystem = (keySystem) => {
      const ks = String(keySystem || '').toLowerCase();
      return (
        ks.includes('widevine') ||
        ks.includes('playready') ||
        ks.includes('fairplay') ||
        ks.includes('com.apple.fps') ||
        ks.includes('clearkey') ||
        ks.includes('primetime') ||
        ks.includes('marlin')
      );
    };
    const nav = navigator;
    if (nav && typeof nav.requestMediaKeySystemAccess === 'function') {
      const original = nav.requestMediaKeySystemAccess.bind(nav);
      const observed = function requestMediaKeySystemAccess(keySystem, configs) {
        try {
          if (isDrmKeySystem(keySystem)) report(keySystem);
        } catch {}
        return original(keySystem, configs);
      };
      try {
        Object.defineProperty(nav, 'requestMediaKeySystemAccess', {
          value: observed,
          configurable: true,
        });
      } catch {}
    }
    const proto = typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : undefined;
    if (proto && typeof proto.setMediaKeys === 'function') {
      const originalSet = proto.setMediaKeys;
      proto.setMediaKeys = function setMediaKeys(mediaKeys) {
        try {
          if (mediaKeys) report('setMediaKeys');
        } catch {}
        return originalSet.call(this, mediaKeys);
      };
    }
  } catch {}
})();`;

const SAFE_PLAY_TRIGGER_SCRIPT = `(() => {
  try {
    const unsafeRe = /captcha|recaptcha|hcaptcha|turnstile|cookie|consent|accept|agree|login|sign[\\s_-]?in|subscribe|paywall|advert|sponsor/i;
    const isSafeElement = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      if (el.closest('a[href]')) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) return false;
      const label = [
        el.id || '',
        typeof el.className === 'string' ? el.className : '',
        el.getAttribute('aria-label') || '',
        el.getAttribute('title') || '',
        (el.textContent || '').slice(0, 80),
      ].join(' ');
      if (unsafeRe.test(label)) return false;
      return true;
    };
    const videos = Array.from(document.querySelectorAll('video'));
    for (const video of videos) {
      if (typeof video.play === 'function') {
        try {
          video.muted = true;
          const p = video.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
          return 'video-play';
        } catch {}
      }
    }
    const selectors = [
      '.vjs-big-play-button',
      '.plyr__control--overlaid',
      '.jw-icon-display',
      '.shaka-play-button',
      '.fp-play',
      '[data-testid="play-button"]',
      'button[aria-label="Play"]',
      'button[title="Play"]',
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el && isSafeElement(el) && typeof el.click === 'function') {
        el.click();
        return 'button-click';
      }
    }
    for (const video of videos) {
      if (isSafeElement(video) && typeof video.click === 'function') {
        video.click();
        return 'video-click';
      }
    }
  } catch {}
  return 'none';
})();`;

const DOM_INSPECT_SCRIPT = `(() => {
  const clean = (value) => (typeof value === 'string' ? value.trim() : '');
  const meta = (name) => {
    const el =
      document.querySelector('meta[property="' + name + '"]') ||
      document.querySelector('meta[name="' + name + '"]');
    return el ? clean(el.getAttribute('content')) : '';
  };
  const validHttp = (raw) => {
    const text = clean(raw);
    if (!text || text.startsWith('blob:') || text.startsWith('data:') || text.startsWith('javascript:')) {
      return '';
    }
    try {
      const parsed = new URL(text, location.href);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
    } catch {
      return '';
    }
  };
  const media = [];
  const seenMedia = new Set();
  const addMedia = (rawUrl, kind, mimeType, width, height) => {
    const url = validHttp(rawUrl);
    if (!url || seenMedia.has(url)) return;
    seenMedia.add(url);
    media.push({
      url,
      kind,
      ...(mimeType ? { mimeType } : {}),
      ...(Number.isFinite(width) && width > 0 ? { width: Math.round(width) } : {}),
      ...(Number.isFinite(height) && height > 0 ? { height: Math.round(height) } : {}),
    });
  };
  let poster = '';
  for (const video of Array.from(document.querySelectorAll('video'))) {
    if (!poster) poster = validHttp(video.poster || video.getAttribute('poster'));
    const width = video.videoWidth || Number(video.getAttribute('width')) || 0;
    const height = video.videoHeight || Number(video.getAttribute('height')) || 0;
    addMedia(video.currentSrc, 'video', '', width, height);
    addMedia(video.src || video.getAttribute('src'), 'video', '', width, height);
    for (const source of Array.from(video.querySelectorAll('source'))) {
      addMedia(
        source.src || source.getAttribute('src'),
        'video',
        clean(source.type || source.getAttribute('type')),
        width,
        height,
      );
    }
  }
  for (const audio of Array.from(document.querySelectorAll('audio'))) {
    addMedia(audio.currentSrc, 'audio', '', 0, 0);
    addMedia(audio.src || audio.getAttribute('src'), 'audio', '', 0, 0);
    for (const source of Array.from(audio.querySelectorAll('source'))) {
      addMedia(
        source.src || source.getAttribute('src'),
        'audio',
        clean(source.type || source.getAttribute('type')),
        0,
        0,
      );
    }
  }
  const embeds = [];
  const seenEmbeds = new Set();
  for (const frame of Array.from(document.querySelectorAll('iframe'))) {
    const raw = frame.src || frame.getAttribute('src') || frame.getAttribute('data-src');
    const resolved = validHttp(raw);
    if (!resolved || seenEmbeds.has(resolved)) continue;
    seenEmbeds.add(resolved);
    embeds.push(resolved);
  }
  const title = meta('og:title') || clean(document.title);
  const thumbnail = poster || validHttp(meta('og:image:secure_url')) || validHttp(meta('og:image'));
  return {
    pageUrl: location.href,
    title: title || undefined,
    thumbnail: thumbnail || undefined,
    userAgent: typeof navigator !== 'undefined' ? clean(navigator.userAgent) || undefined : undefined,
    drmObserved: Boolean(window.__seraDrmObserved),
    media,
    embeds,
  };
})();`;

class BrowserSemaphore {
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  acquire(limit: number, timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(seraError('CANCELLED'));
    }
    const effectiveLimit = clampInt(limit, 1, MAX_CONCURRENT_CAP);
    if (this.active < effectiveLimit) {
      this.active += 1;
      return Promise.resolve(() => this.release());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.remove(waiter);
        waiter.cleanup();
        reject(seraError('TIMEOUT', { detail: 'browser: concurrency slot timed out' }));
      }, timeoutMs);
      timer.unref();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.remove(waiter);
        waiter.cleanup();
        reject(seraError('CANCELLED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const waiter: SemaphoreWaiter = {
        limit: effectiveLimit,
        resolve: () => {
          if (settled) return;
          settled = true;
          waiter.cleanup();
          resolve(() => this.release());
        },
        reject: (error: Error) => {
          if (settled) return;
          settled = true;
          waiter.cleanup();
          reject(error);
        },
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      this.queue.push(waiter);
    });
  }

  private remove(waiter: SemaphoreWaiter): void {
    const index = this.queue.indexOf(waiter);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    for (let i = 0; i < this.queue.length; i += 1) {
      const waiter = this.queue[i];
      if (!waiter) continue;
      if (this.active < waiter.limit) {
        this.queue.splice(i, 1);
        this.active += 1;
        waiter.resolve();
        return;
      }
    }
  }
}

const browserSemaphore = new BrowserSemaphore();

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function unbracket(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function sanitizeHeaderValue(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

function sanitizeUrlHeader(
  raw: unknown,
  options: {
    readonly allowPrivateAddresses?: boolean;
    readonly allowUrl?: (url: string | URL) => URL;
  },
  originOnly = false,
): string | undefined {
  const clean = sanitizeHeaderValue(raw, 2_048);
  if (!clean) return undefined;
  const valid = validateProviderUrl(clean, {
    ...(options.allowPrivateAddresses !== undefined
      ? { allowPrivateAddresses: options.allowPrivateAddresses }
      : {}),
    ...(options.allowUrl ? { allowUrl: options.allowUrl } : {}),
  });
  if (!valid) return undefined;
  if (!originOnly) return valid;
  try {
    return new URL(valid).origin;
  } catch {
    return undefined;
  }
}

function extractRequestHeaders(
  rawHeaders: unknown,
  options: {
    readonly allowPrivateAddresses?: boolean;
    readonly allowUrl?: (url: string | URL) => URL;
  },
): BrowserRequestHeaders | undefined {
  if (!isRecord(rawHeaders)) return undefined;
  let referer: string | undefined;
  let origin: string | undefined;
  let userAgent: string | undefined;

  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'referer' && !referer) {
      referer = sanitizeUrlHeader(value, options, false);
    } else if (lower === 'origin' && !origin) {
      origin = sanitizeUrlHeader(value, options, true);
    } else if (lower === 'user-agent' && !userAgent) {
      userAgent = sanitizeHeaderValue(value, 512);
    }
  }

  if (!referer && !origin && !userAgent) return undefined;
  return {
    ...(referer ? { referer } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

function lookupResponseHeader(headers: unknown, target: string): string | undefined {
  if (!isRecord(headers)) return undefined;
  const needle = target.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle && typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function parseContentRangeTotal(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /\/(\d+)\s*$/i.exec(value.trim());
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseResponseLength(headers: unknown, status: number): number | undefined {
  const rangeTotal = parseContentRangeTotal(lookupResponseHeader(headers, 'content-range'));
  if (rangeTotal !== undefined) return rangeTotal;
  const rawLength = lookupResponseHeader(headers, 'content-length');
  if (!rawLength) return undefined;
  const parsed = Number(rawLength.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  if (status === 206 && parsed === 0) return undefined;
  return parsed;
}

function validateProxyUrl(raw: string): ValidatedProxy {
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrSpace(trimmed) || trimmed.includes(';') || trimmed.includes(',')) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: valid egress proxy URL is required' });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: invalid egress proxy URL' });
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: egress proxy must use http or https' });
  }
  if (parsed.username || parsed.password) {
    throw seraError('BLOCKED_ADDRESS', {
      detail: 'browser: egress proxy must not contain credentials',
    });
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw seraError('BLOCKED_ADDRESS', {
      detail: 'browser: egress proxy must not contain a path or query',
    });
  }
  const host = unbracket(parsed.hostname);
  if (!/^[a-z0-9.:-]+$/i.test(host)) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: invalid egress proxy host' });
  }
  return { normalized: parsed.origin, host };
}

function isAdOrTrackerHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.+$/, '');
  return AD_HOST_PREFIX_RE.test(clean) || hostMatchesAny(clean, AD_TRACKER_HOSTS);
}

function isBlockedEmbedHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.+$/, '');
  return isAdOrTrackerHost(clean) || hostMatchesAny(clean, CAPTCHA_EMBED_HOSTS);
}

const NON_DRM_RESOURCE_TYPES = new Set(['Document', 'Stylesheet', 'Image', 'Font', 'Script']);

function isDrmLicenseRequest(
  url: URL,
  method?: string,
  mimeType?: string,
  resourceType?: string,
): boolean {
  if (resourceType && NON_DRM_RESOURCE_TYPES.has(resourceType)) return false;
  const cleanMime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    cleanMime === 'text/html' ||
    cleanMime === 'text/css' ||
    cleanMime.startsWith('image/') ||
    cleanMime === 'application/javascript' ||
    cleanMime === 'text/javascript'
  ) {
    return false;
  }
  if (
    cleanMime.includes('vnd.ms-playready') ||
    cleanMime.includes('vnd.apple.fairplay') ||
    cleanMime.includes('widevine')
  ) {
    return true;
  }
  const hostAndPath = `${url.hostname}${url.pathname}`.toLowerCase();
  const upperMethod = (method ?? '').toUpperCase();
  if (DRM_URL_MARKER_RE.test(hostAndPath)) {
    return (
      upperMethod === 'POST' || resourceType === 'XHR' || resourceType === 'Fetch' || !resourceType
    );
  }
  if (
    upperMethod === 'POST' &&
    DRM_LICENSE_PATH_RE.test(url.pathname.toLowerCase()) &&
    (cleanMime === '' ||
      cleanMime === 'application/octet-stream' ||
      cleanMime === 'text/xml' ||
      cleanMime === 'application/soap+xml' ||
      cleanMime === 'application/json')
  ) {
    return true;
  }
  return false;
}

function classifyMediaCandidate(
  url: URL,
  mimeType: string | undefined,
  contentLength: number | undefined,
  status: number | undefined,
): { readonly kind: 'video' | 'audio'; readonly format: BrowserMediaFormat } | undefined {
  if (isAdOrTrackerHost(url.hostname)) return undefined;
  if (BEACON_PATH_RE.test(url.pathname)) return undefined;

  const cleanMime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const ext = urlExtension(url);

  if (
    ext === 'm3u8' ||
    cleanMime === 'application/vnd.apple.mpegurl' ||
    cleanMime === 'application/x-mpegurl' ||
    cleanMime === 'audio/mpegurl' ||
    cleanMime === 'audio/x-mpegurl'
  ) {
    return { kind: 'video', format: 'hls' };
  }

  if (
    ext === 'mpd' ||
    cleanMime === 'application/dash+xml' ||
    cleanMime === 'video/vnd.mpeg.dash.mpd'
  ) {
    return { kind: 'video', format: 'dash' };
  }

  if (
    cleanMime === 'video/mp2t' ||
    cleanMime === 'video/iso.segment' ||
    cleanMime === 'audio/iso.segment'
  ) {
    return undefined;
  }
  if (ext && SEGMENT_EXTENSIONS.has(ext)) return undefined;
  if (SEGMENT_PATH_RE.test(url.pathname)) return undefined;

  const isNonMediaMime =
    cleanMime.startsWith('text/') ||
    cleanMime.startsWith('image/') ||
    cleanMime === 'application/json' ||
    cleanMime === 'application/javascript' ||
    cleanMime === 'application/xhtml+xml';
  if (isNonMediaMime) return undefined;

  const isSmallNonRange =
    contentLength !== undefined && contentLength < MIN_PROGRESSIVE_BYTES && status !== 206;

  if (cleanMime.startsWith('video/') || (ext && PROGRESSIVE_VIDEO_EXTENSIONS.has(ext))) {
    if (isSmallNonRange) return undefined;
    return { kind: 'video', format: 'progressive' };
  }

  if (cleanMime.startsWith('audio/') || (ext && AUDIO_EXTENSIONS.has(ext))) {
    if (isSmallNonRange) return undefined;
    return { kind: 'audio', format: 'audio' };
  }

  return undefined;
}

function mediaFormatTier(candidate: CandidateRecord): number {
  if (candidate.format === 'hls' || candidate.format === 'dash') {
    let pathname = '';
    try {
      pathname = new URL(candidate.url).pathname.toLowerCase();
    } catch {}
    if (SUB_MANIFEST_RE.test(pathname)) return 1;
    if (MASTER_MANIFEST_RE.test(pathname)) return 0;
    return 0;
  }
  if (candidate.format === 'progressive') return 2;
  return 3;
}

function mediaPathBonus(url: string): number {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (MASTER_MANIFEST_RE.test(pathname)) return 2;
    if (PREVIEW_MEDIA_RE.test(pathname)) return -2;
    if (SUB_MANIFEST_RE.test(pathname)) return -1;
  } catch {}
  return 0;
}

function rankCandidates(candidates: Iterable<CandidateRecord>): BrowserSniffedMedia[] {
  const sorted = [...candidates].sort((a, b) => {
    const tierDiff = mediaFormatTier(a) - mediaFormatTier(b);
    if (tierDiff !== 0) return tierDiff;

    const bonusDiff = mediaPathBonus(b.url) - mediaPathBonus(a.url);
    if (bonusDiff !== 0) return bonusDiff;

    const sourceDiff = (a.source === 'network' ? 0 : 1) - (b.source === 'network' ? 0 : 1);
    if (sourceDiff !== 0) return sourceDiff;

    const lenDiff = (b.contentLength ?? 0) - (a.contentLength ?? 0);
    if (lenDiff !== 0) return lenDiff;

    const areaA = (a.width ?? 0) * (a.height ?? 0);
    const areaB = (b.width ?? 0) * (b.height ?? 0);
    if (areaB !== areaA) return areaB - areaA;

    return a.order - b.order;
  });

  return sorted.slice(0, MAX_RETURNED_MEDIA).map((entry) => ({
    url: entry.url,
    kind: entry.kind,
    format: entry.format,
    ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
    ...(entry.contentLength !== undefined ? { contentLength: entry.contentLength } : {}),
    ...(entry.width ? { width: entry.width } : {}),
    ...(entry.height ? { height: entry.height } : {}),
    ...(entry.headers ? { headers: entry.headers } : {}),
    source: entry.source,
  }));
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}

function searchPath(
  names: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exists: (candidatePath: string) => boolean,
): string | undefined {
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = env.PATH ?? env.Path ?? '';
  const dirs = rawPath.split(pathSep).filter(Boolean);
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = joinForPlatform(
          platform,
          dir,
          name.endsWith(ext) ? name : `${name}${ext}`,
        );
        if (exists(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function playwrightCacheCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
  exists: (candidatePath: string) => boolean,
  readdir: (dirPath: string) => readonly string[],
): string | undefined {
  const roots: string[] = [];
  const customRoot = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (customRoot && customRoot !== '0') roots.push(customRoot);

  if (platform === 'win32') {
    if (env.LOCALAPPDATA) roots.push(joinForPlatform(platform, env.LOCALAPPDATA, 'ms-playwright'));
  } else if (platform === 'darwin') {
    roots.push(joinForPlatform(platform, home, 'Library', 'Caches', 'ms-playwright'));
    roots.push(joinForPlatform(platform, home, '.cache', 'ms-playwright'));
  } else {
    roots.push(joinForPlatform(platform, home, '.cache', 'ms-playwright'));
  }

  for (const root of roots) {
    if (!exists(root)) continue;
    let entries: readonly string[];
    try {
      entries = readdir(root);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((entry) => /^chromium-\d+$/i.test(entry))
      .sort((a, b) => {
        const revA = Number(a.slice('chromium-'.length));
        const revB = Number(b.slice('chromium-'.length));
        return revB - revA;
      });
    for (const dir of chromiumDirs) {
      const subpaths =
        platform === 'win32'
          ? [
              joinForPlatform(platform, root, dir, 'chrome-win64', 'chrome.exe'),
              joinForPlatform(platform, root, dir, 'chrome-win', 'chrome.exe'),
            ]
          : platform === 'darwin'
            ? [
                joinForPlatform(
                  platform,
                  root,
                  dir,
                  'chrome-mac-arm64',
                  'Google Chrome for Testing.app',
                  'Contents',
                  'MacOS',
                  'Google Chrome for Testing',
                ),
                joinForPlatform(
                  platform,
                  root,
                  dir,
                  'chrome-mac-x64',
                  'Google Chrome for Testing.app',
                  'Contents',
                  'MacOS',
                  'Google Chrome for Testing',
                ),
                joinForPlatform(
                  platform,
                  root,
                  dir,
                  'chrome-mac',
                  'Chromium.app',
                  'Contents',
                  'MacOS',
                  'Chromium',
                ),
              ]
            : [
                joinForPlatform(platform, root, dir, 'chrome-linux64', 'chrome'),
                joinForPlatform(platform, root, dir, 'chrome-linux', 'chrome'),
              ];
      for (const candidate of subpaths) {
        if (exists(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export function findBrowserExecutable(
  configuredPath?: string,
  options: FindBrowserOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const exists = options.exists ?? existsSync;
  const readdir =
    options.readdir ??
    ((dirPath: string) => {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    });

  const explicit = configuredPath?.trim();
  if (explicit) {
    if (exists(explicit)) return explicit;
    if (!explicit.includes('/') && !explicit.includes('\\')) {
      return searchPath([explicit], platform, env, exists);
    }
    return undefined;
  }

  const fixedCandidates: string[] = [];
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? '';
    fixedCandidates.push(
      joinForPlatform(platform, programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      joinForPlatform(platform, programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData
        ? [joinForPlatform(platform, localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : []),
      joinForPlatform(platform, programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      joinForPlatform(platform, programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData
        ? [
            joinForPlatform(
              platform,
              localAppData,
              'Microsoft',
              'Edge',
              'Application',
              'msedge.exe',
            ),
          ]
        : []),
      joinForPlatform(
        platform,
        programFiles,
        'BraveSoftware',
        'Brave-Browser',
        'Application',
        'brave.exe',
      ),
      ...(localAppData
        ? [joinForPlatform(platform, localAppData, 'Chromium', 'Application', 'chrome.exe')]
        : []),
    );
  } else if (platform === 'darwin') {
    fixedCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      joinForPlatform(
        platform,
        home,
        'Applications',
        'Google Chrome.app',
        'Contents',
        'MacOS',
        'Google Chrome',
      ),
    );
  } else {
    fixedCandidates.push(
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/brave-browser',
      '/snap/bin/chromium',
    );
  }

  for (const candidate of fixedCandidates) {
    if (exists(candidate)) return candidate;
  }

  const pathNames =
    platform === 'win32'
      ? ['chrome', 'msedge', 'chromium', 'brave']
      : [
          'chromium',
          'chromium-browser',
          'google-chrome',
          'google-chrome-stable',
          'microsoft-edge',
          'brave-browser',
        ];

  const fromPath = searchPath(pathNames, platform, env, exists);
  if (fromPath) return fromPath;

  return playwrightCacheCandidates(platform, env, home, exists, readdir);
}

export function buildChromiumArgs(options: BuildChromiumArgsOptions): string[] {
  const proxy = validateProxyUrl(options.proxyUrl);
  const platform = options.platform ?? process.platform;
  const isRoot = options.isRoot ?? isRootUser();
  const useNoSandbox =
    options.noSandbox === true || (options.noSandbox !== false && platform === 'linux' && isRoot);

  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--disable-breakpad',
    '--safebrowsing-disable-auto-update',
    '--metrics-recording-only',
    '--no-pings',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--password-store=basic',
    '--use-mock-keychain',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check',
    `--proxy-server=${proxy.normalized}`,
    '--proxy-bypass-list=<-loopback>',
    `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${proxy.host}`,
    `--user-data-dir=${options.userDataDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--window-size=1280,720',
  ];

  if (useNoSandbox) {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  args.push('about:blank');
  return args;
}

type PipedChild = ChildProcessByStdio<null, Readable, Readable>;

function browserChildEnv(userDataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
    HOME: process.env.HOME ?? userDataDir,
  };
  if (process.platform === 'win32') {
    env.SYSTEMROOT = process.env.SYSTEMROOT ?? '';
    env.WINDIR = process.env.WINDIR ?? '';
    env.USERPROFILE = process.env.USERPROFILE ?? userDataDir;
    env.LOCALAPPDATA = process.env.LOCALAPPDATA ?? userDataDir;
    env.APPDATA = process.env.APPDATA ?? userDataDir;
    env.PATHEXT = process.env.PATHEXT ?? '';
  } else {
    env.XDG_CONFIG_HOME = userDataDir;
    env.XDG_CACHE_HOME = userDataDir;
    if (process.env.DISPLAY) env.DISPLAY = process.env.DISPLAY;
  }
  return env;
}

function signalProcessTree(child: PipedChild, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    }).on('error', () => {
      try {
        child.kill(signal);
      } catch {}
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

async function waitForExit(child: PipedChild, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.once('exit', onExit);
  });
}

async function terminateBrowserProcess(child: PipedChild): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    signalProcessTree(child, 'SIGTERM');
    const exited = await waitForExit(child, KILL_GRACE_MS);
    if (!exited && child.exitCode === null && child.signalCode === null) {
      signalProcessTree(child, 'SIGKILL');
      await waitForExit(child, 500);
    }
  }
  child.stdout.destroy();
  child.stderr.destroy();
}

export function waitForDevToolsWsUrl(
  child: PipedChild,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let stderrBuffer = '';

    const finish = (error?: Error, wsUrl?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.off('data', onStderr);
      child.stderr.resume();
      child.off('error', onError);
      child.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(wsUrl ?? '');
    };

    const onStderr = (chunk: Buffer) => {
      stderrBuffer = `${stderrBuffer}${chunk.toString('utf8')}`.slice(-8_192);
      const match =
        /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)[\r\n]/i.exec(
          stderrBuffer,
        );
      if (match?.[1]) {
        finish(undefined, match[1]);
      }
    };

    const onError = (cause: Error) => {
      finish(seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to spawn', cause }));
    };

    const onExit = (code: number | null) => {
      finish(
        seraError('PROVIDER_UNAVAILABLE', {
          detail: `browser: exited before DevTools ready (code ${String(code)})`,
        }),
      );
    };

    const onAbort = () => {
      finish(seraError('CANCELLED'));
    };

    const timer = setTimeout(() => {
      finish(seraError('TIMEOUT', { detail: 'browser: DevTools startup timed out' }));
    }, timeoutMs);
    timer.unref();

    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.resume();
  });
}

class WebSocketCdpConnection {
  private nextId = 0;
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (result: Record<string, unknown>) => void;
      readonly reject: (error: Error) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();
  private readonly eventListeners = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >();

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      this.handleMessage(event.data);
    });
    ws.addEventListener('close', () => {
      this.rejectAll(new Error('CDP WebSocket closed'));
    });
    ws.addEventListener('error', () => {
      this.rejectAll(new Error('CDP WebSocket error'));
    });
  }

  static async connect(
    wsUrl: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WebSocketCdpConnection> {
    if (signal?.aborted) throw seraError('CANCELLED');
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) {
          try {
            ws.close();
          } catch {}
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => {
        done(seraError('TIMEOUT', { detail: 'browser: CDP WebSocket connect timed out' }));
      }, timeoutMs);
      timer.unref();
      const onAbort = () => done(seraError('CANCELLED'));
      signal?.addEventListener('abort', onAbort, { once: true });
      ws.addEventListener('open', () => done(), { once: true });
      ws.addEventListener(
        'error',
        () => done(seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: CDP WebSocket failed' })),
        { once: true },
      );
    });
    return new WebSocketCdpConnection(ws);
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = CDP_COMMAND_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error('CDP connection closed'));
    }
    const id = ++this.nextId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }),
        );
      } catch (cause) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  on(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void,
  ): void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
  }

  off(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void,
  ): void {
    this.eventListeners.get(method)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.rejectAll(new Error('CDP connection closed'));
    try {
      this.ws.close();
    } catch {}
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const id = asNumber(parsed.id);
    if (id !== undefined) {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (isRecord(parsed.error)) {
        const message = asString(parsed.error.message) ?? 'CDP error';
        entry.reject(new Error(message));
      } else {
        entry.resolve(isRecord(parsed.result) ? parsed.result : {});
      }
      return;
    }

    const method = asString(parsed.method);
    if (!method) return;
    const listeners = this.eventListeners.get(method);
    if (!listeners?.size) return;
    const params = isRecord(parsed.params) ? parsed.params : {};
    const sessionId = asString(parsed.sessionId);
    for (const listener of [...listeners]) {
      listener(params, sessionId);
    }
  }

  private rejectAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}

export async function launchChromiumSession(
  request: BrowserLaunchRequest,
): Promise<BrowserSession> {
  if (request.signal?.aborted) {
    throw seraError('CANCELLED');
  }
  const child = spawn(request.executablePath, [...request.args], {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: browserChildEnv(request.userDataDir),
  });

  let connection: WebSocketCdpConnection | undefined;
  let browserContextId: string | undefined;
  let closingPromise: Promise<void> | undefined;

  const closeSession = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      if (connection) {
        if (browserContextId) {
          await connection
            .send('Target.disposeBrowserContext', { browserContextId }, undefined, 1_000)
            .catch(() => undefined);
        }
        await connection.send('Browser.close', {}, undefined, 1_500).catch(() => undefined);
        connection.close();
      }
      await waitForExit(child, 500);
      await terminateBrowserProcess(child);
    })();
    return closingPromise;
  };

  const onLaunchAbort = () => {
    void closeSession().catch(() => undefined);
  };
  request.signal?.addEventListener('abort', onLaunchAbort, { once: true });

  try {
    const startDeadline = Date.now() + request.timeoutMs;
    const remaining = () => Math.max(50, startDeadline - Date.now());
    const wsUrl = await waitForDevToolsWsUrl(child, remaining(), request.signal);
    connection = await WebSocketCdpConnection.connect(wsUrl, remaining(), request.signal);
    if (closingPromise !== undefined) {
      connection.close();
      throw seraError('CANCELLED');
    }

    try {
      const ctxRes = await connection.send(
        'Target.createBrowserContext',
        { disposeOnDetach: true },
        undefined,
        remaining(),
      );
      browserContextId = asString(ctxRes.browserContextId);
    } catch {}

    const targetRes = await connection.send(
      'Target.createTarget',
      {
        url: 'about:blank',
        ...(browserContextId ? { browserContextId } : {}),
      },
      undefined,
      remaining(),
    );
    const targetId = asString(targetRes.targetId);
    if (!targetId) {
      throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to create target' });
    }

    const attachRes = await connection.send(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      remaining(),
    );
    const pageSessionId = asString(attachRes.sessionId);
    if (!pageSessionId) {
      throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to attach target' });
    }

    const activeSessions = new Set<string>([pageSessionId]);
    const listenerWrappers = new Map<
      (params: Record<string, unknown>, sessionId?: string) => void,
      Map<string, (params: Record<string, unknown>, sessionId?: string) => void>
    >();

    connection.on('Target.attachedToTarget', (params) => {
      const childSessionId = asString(params.sessionId);
      const targetInfo = isRecord(params.targetInfo) ? params.targetInfo : undefined;
      const targetType = targetInfo ? asString(targetInfo.type) : undefined;
      if (!childSessionId || (targetType !== 'iframe' && targetType !== 'page')) return;
      activeSessions.add(childSessionId);
      void connection
        ?.send('Network.enable', { maxTotalBufferSize: 524_288 }, childSessionId)
        .catch(() => undefined);
      void connection?.send('Page.enable', {}, childSessionId).catch(() => undefined);
      void connection
        ?.send('Runtime.addBinding', { name: '__seraReportDrm' }, childSessionId)
        .catch(() => undefined);
      void connection
        ?.send(
          'Page.addScriptToEvaluateOnNewDocument',
          { source: DRM_OBSERVER_SCRIPT },
          childSessionId,
        )
        .catch(() => undefined);
    });

    await connection
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        pageSessionId,
        2_000,
      )
      .catch(() => undefined);

    const conn = connection;
    const cdp: CdpClient = {
      pageSessionId,
      send: (method, params) => conn.send(method, params, pageSessionId),
      on: (event, listener) => {
        let byEvent = listenerWrappers.get(listener);
        if (!byEvent) {
          byEvent = new Map();
          listenerWrappers.set(listener, byEvent);
        }
        const wrapped = (params: Record<string, unknown>, sessionId?: string) => {
          if (sessionId === undefined || activeSessions.has(sessionId)) {
            listener(params, sessionId);
          }
        };
        byEvent.set(event, wrapped);
        conn.on(event, wrapped);
      },
      off: (event, listener) => {
        const byEvent = listenerWrappers.get(listener);
        const wrapped = byEvent?.get(event);
        if (!wrapped) return;
        conn.off(event, wrapped);
        byEvent?.delete(event);
      },
      close: closeSession,
    };

    request.signal?.removeEventListener('abort', onLaunchAbort);
    return { cdp, close: closeSession };
  } catch (error) {
    request.signal?.removeEventListener('abort', onLaunchAbort);
    if (closingPromise !== undefined && connection) {
      connection.close();
    }
    await closeSession();
    if (request.signal?.aborted) throw seraError('CANCELLED');
    throw error;
  }
}

interface AbortableSleep {
  readonly promise: Promise<void>;
  readonly cancel: () => void;
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  if (signal?.aborted) {
    void promise.catch(() => undefined);
    throw seraError('CANCELLED');
  }
  const safePromise = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const sleep = sleepAbortable(ms, signal);
  const timerPromise = sleep.promise.then(() => ({ timedOut: true as const }));
  try {
    const outcome = await Promise.race([
      safePromise.then((res) => ({ timedOut: false as const, res })),
      timerPromise,
    ]);
    if (outcome.timedOut) {
      return { timedOut: true };
    }
    if (!outcome.res.ok) {
      throw outcome.res.error;
    }
    return { timedOut: false, value: outcome.res.value };
  } finally {
    sleep.cancel();
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): AbortableSleep {
  if (signal?.aborted) {
    const promise = Promise.reject(seraError('CANCELLED'));
    return {
      promise,
      cancel: () => {
        void promise.catch(() => undefined);
      },
    };
  }
  if (ms <= 0) {
    return { promise: Promise.resolve(), cancel: () => undefined };
  }
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let resolveSleep: (() => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolveSleep = resolve;
    onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      reject(seraError('CANCELLED'));
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const cancel = () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    resolveSleep?.();
  };
  return { promise, cancel };
}

async function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  const sleep = sleepAbortable(ms, signal);
  try {
    await sleep.promise;
  } finally {
    sleep.cancel();
  }
}

function parseDomSnapshot(value: unknown): DomSnapshot {
  if (!isRecord(value)) {
    return { drmObserved: false, media: [], embeds: [] };
  }
  const media: {
    readonly url: string;
    readonly kind: 'video' | 'audio';
    readonly mimeType?: string;
    readonly width?: number;
    readonly height?: number;
  }[] = [];
  if (Array.isArray(value.media)) {
    for (const item of value.media) {
      if (!isRecord(item)) continue;
      const url = asString(item.url);
      const kind = item.kind === 'audio' ? 'audio' : item.kind === 'video' ? 'video' : undefined;
      if (!url || !kind) continue;
      const mimeType = asString(item.mimeType);
      const width = asNumber(item.width);
      const height = asNumber(item.height);
      media.push({
        url,
        kind,
        ...(mimeType ? { mimeType } : {}),
        ...(width && width > 0 ? { width } : {}),
        ...(height && height > 0 ? { height } : {}),
      });
    }
  }
  const embeds: string[] = [];
  if (Array.isArray(value.embeds)) {
    for (const entry of value.embeds) {
      if (typeof entry === 'string' && entry.trim()) embeds.push(entry.trim());
    }
  }
  return {
    ...(asString(value.pageUrl) ? { pageUrl: asString(value.pageUrl)! } : {}),
    ...(asString(value.title) ? { title: asString(value.title)! } : {}),
    ...(asString(value.thumbnail) ? { thumbnail: asString(value.thumbnail)! } : {}),
    ...(asString(value.userAgent) ? { userAgent: asString(value.userAgent)! } : {}),
    drmObserved: value.drmObserved === true,
    media,
    embeds,
  };
}

function mergeCandidate(
  map: Map<string, CandidateRecord>,
  next: Omit<CandidateRecord, 'order'>,
  orderCounter: () => number,
): void {
  const existing = map.get(next.url);
  if (!existing) {
    map.set(next.url, { ...next, order: orderCounter() });
    return;
  }
  if (existing.source === 'dom' && next.source === 'network') {
    existing.source = 'network';
  }
  if (
    (existing.format === 'progressive' || existing.format === 'audio') &&
    (next.format === 'hls' || next.format === 'dash')
  ) {
    existing.format = next.format;
    existing.kind = next.kind;
  }
  if (!existing.mimeType && next.mimeType) existing.mimeType = next.mimeType;
  if (
    next.contentLength !== undefined &&
    (existing.contentLength === undefined || next.contentLength > existing.contentLength)
  ) {
    existing.contentLength = next.contentLength;
  }
  if (!existing.width && next.width) existing.width = next.width;
  if (!existing.height && next.height) existing.height = next.height;
  if (next.headers) {
    if (existing.source === 'network' && next.source === 'dom') {
      existing.headers = {
        ...next.headers,
        ...(existing.headers ?? {}),
      };
    } else {
      existing.headers = {
        ...(existing.headers ?? {}),
        ...next.headers,
      };
    }
  }
}

export async function sniffPageMedia(
  url: URL,
  options: BrowserSniffOptions,
): Promise<BrowserSniffResult> {
  if (options.signal?.aborted) {
    throw seraError('CANCELLED');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw seraError('BLOCKED_ADDRESS', { detail: `browser: protocol ${url.protocol}` });
  }

  const urlPolicy = {
    ...(options.allowPrivateAddresses !== undefined
      ? { allowPrivateAddresses: options.allowPrivateAddresses }
      : {}),
    ...(options.allowUrl ? { allowUrl: options.allowUrl } : {}),
  };

  const validatedTarget = validateProviderUrl(url.toString(), urlPolicy);
  if (!validatedTarget) {
    throw seraError('BLOCKED_ADDRESS', { detail: `browser: blocked target ${url.hostname}` });
  }

  const validatedProxy = validateProxyUrl(options.proxyUrl);

  if (options.enabled === false) {
    return {
      drmProtected: false,
      media: [],
      embeds: [],
      unavailableReason: 'disabled',
    };
  }

  let executablePath: string;
  if (!options.launcher) {
    const found = findBrowserExecutable(options.executablePath);
    if (!found) {
      return {
        drmProtected: false,
        media: [],
        embeds: [],
        unavailableReason: 'no-binary',
      };
    }
    executablePath = found;
  } else {
    executablePath = options.executablePath ?? 'mock-browser';
  }

  const timeoutMs = clampInt(
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const settleMs = clampInt(
    options.settleMs ?? Math.min(3_500, Math.floor(timeoutMs * 0.35)),
    20,
    Math.max(20, timeoutMs - 50),
  );
  const maxConcurrent = clampInt(
    options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    1,
    MAX_CONCURRENT_CAP,
  );
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  const releaseSlot = await browserSemaphore.acquire(maxConcurrent, timeoutMs, options.signal);
  let userDataDir: string | undefined;
  let session: BrowserSession | undefined;

  const onAbortKill = () => {
    if (session) {
      void session.close().catch(() => undefined);
    }
  };
  options.signal?.addEventListener('abort', onAbortKill, { once: true });

  try {
    if (options.signal?.aborted) throw seraError('CANCELLED');
    if (remainingMs() <= 0) {
      throw seraError('TIMEOUT', { detail: `browser: exceeded ${timeoutMs}ms` });
    }

    userDataDir = await mkdtemp(join(tmpdir(), 'sera-browser-'));
    const args = buildChromiumArgs({
      proxyUrl: validatedProxy.normalized,
      userDataDir,
      ...(options.noSandbox !== undefined ? { noSandbox: options.noSandbox } : {}),
    });

    const launcher = options.launcher ?? launchChromiumSession;
    const launchAbort = new AbortController();
    const onOuterLaunchAbort = () => launchAbort.abort();
    if (options.signal?.aborted) {
      launchAbort.abort();
    } else {
      options.signal?.addEventListener('abort', onOuterLaunchAbort, { once: true });
    }

    let launchPromise: Promise<BrowserSession> | undefined;
    let launchOutcome:
      { readonly timedOut: false; readonly value: BrowserSession } | { readonly timedOut: true };
    try {
      launchPromise = launcher({
        executablePath,
        args,
        userDataDir,
        timeoutMs: remainingMs(),
        signal: launchAbort.signal,
      });
      launchOutcome = await raceWithTimeout(launchPromise, remainingMs(), options.signal);
    } catch (error) {
      launchAbort.abort();
      if (launchPromise) {
        const cleanup = launchPromise.then(
          (lateSession) => lateSession.close().catch(() => undefined),
          () => undefined,
        );
        await raceWithTimeout(cleanup, KILL_GRACE_MS + 1_000).catch(() => undefined);
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onOuterLaunchAbort);
    }

    if (launchOutcome.timedOut) {
      launchAbort.abort();
      const cleanup = launchPromise.then(
        (lateSession) => lateSession.close().catch(() => undefined),
        () => undefined,
      );
      await raceWithTimeout(cleanup, KILL_GRACE_MS + 1_000).catch(() => undefined);
      throw seraError('TIMEOUT', { detail: `browser: launch exceeded ${timeoutMs}ms` });
    }
    session = launchOutcome.value;

    if (options.signal?.aborted) throw seraError('CANCELLED');

    const { cdp } = session;
    const trackedRequests = new Map<string, TrackedRequest>();
    const requestToCandidateUrl = new Map<string, string>();
    const candidates = new Map<string, CandidateRecord>();
    const requestKey = (requestId: string, sessionId?: string): string =>
      `${sessionId ?? cdp.pageSessionId ?? ''}:${requestId}`;
    let order = 0;
    const nextOrder = () => {
      order += 1;
      return order;
    };

    let drmDetected = false;
    let loadFired = false;
    let domLoaded = false;
    let resolveLoadWaiter: (() => void) | undefined;
    let resolveMediaWaiter: (() => void) | undefined;

    const notifyMedia = () => {
      if (resolveMediaWaiter) {
        const fn = resolveMediaWaiter;
        resolveMediaWaiter = undefined;
        fn();
      }
    };

    const hasHighConfidenceMedia = () => {
      for (const candidate of candidates.values()) {
        if (
          candidate.format === 'hls' ||
          candidate.format === 'dash' ||
          candidate.format === 'progressive'
        ) {
          return true;
        }
      }
      return false;
    };

    const onRequestWillBeSent = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      const req = isRecord(params.request) ? params.request : undefined;
      const reqUrl = req ? asString(req.url) : undefined;
      if (!requestId || !reqUrl) return;

      const key = requestKey(requestId, sessionId);
      const method = asString(req?.method) ?? 'GET';
      const resourceType = asString(params.type);
      const headers = extractRequestHeaders(req?.headers, urlPolicy);

      if (trackedRequests.size >= MAX_TRACKED_REQUESTS) {
        const oldest = trackedRequests.keys().next().value;
        if (oldest !== undefined) trackedRequests.delete(oldest);
      }

      const previous = trackedRequests.get(key);
      trackedRequests.set(key, {
        url: reqUrl,
        method,
        ...(resourceType ? { resourceType } : {}),
        ...(headers ? { headers } : previous?.headers ? { headers: previous.headers } : {}),
      });

      try {
        const parsed = new URL(reqUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          const contentType = lookupResponseHeader(req?.headers, 'content-type');
          if (isDrmLicenseRequest(parsed, method, contentType, resourceType)) {
            drmDetected = true;
          }
        }
      } catch {}
    };

    const onRequestWillBeSentExtraInfo = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      if (!requestId) return;
      const extraHeaders = extractRequestHeaders(params.headers, urlPolicy);
      if (!extraHeaders) return;
      const key = requestKey(requestId, sessionId);
      const tracked = trackedRequests.get(key);
      if (tracked) {
        tracked.headers = {
          ...(tracked.headers ?? {}),
          ...extraHeaders,
        };
      }
      const candidateUrl = requestToCandidateUrl.get(key);
      if (candidateUrl) {
        const candidate = candidates.get(candidateUrl);
        if (candidate) {
          candidate.headers = {
            ...(candidate.headers ?? {}),
            ...extraHeaders,
          };
        }
      }
    };

    const onResponseReceived = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      const response = isRecord(params.response) ? params.response : undefined;
      const resUrl = response ? asString(response.url) : undefined;
      if (!resUrl) return;

      const key = requestId ? requestKey(requestId, sessionId) : undefined;
      const status = asNumber(response?.status);
      const tracked = key ? trackedRequests.get(key) : undefined;
      const responseType = asString(params.type) ?? tracked?.resourceType;
      const headerContentType = lookupResponseHeader(response?.headers, 'content-type');
      const mimeType = headerContentType ?? asString(response?.mimeType);

      try {
        const parsedRaw = new URL(resUrl);
        if (isDrmLicenseRequest(parsedRaw, tracked?.method, mimeType, responseType)) {
          drmDetected = true;
        }
      } catch {}

      if (status !== undefined && (status < 200 || status >= 300)) return;

      const safeUrl = validateProviderUrl(resUrl, urlPolicy);
      if (!safeUrl) return;

      let parsed: URL;
      try {
        parsed = new URL(safeUrl);
      } catch {
        return;
      }

      const contentLength = parseResponseLength(response?.headers, status ?? 200);
      const classification = classifyMediaCandidate(parsed, mimeType, contentLength, status);
      if (!classification) return;

      const cleanMime = mimeType ? mimeType.split(';')[0]?.trim().toLowerCase() : undefined;
      mergeCandidate(
        candidates,
        {
          url: safeUrl,
          kind: classification.kind,
          format: classification.format,
          ...(cleanMime ? { mimeType: cleanMime } : {}),
          ...(contentLength !== undefined ? { contentLength } : {}),
          ...(tracked?.headers ? { headers: tracked.headers } : {}),
          source: 'network',
        },
        nextOrder,
      );
      if (key) requestToCandidateUrl.set(key, safeUrl);
      if (hasHighConfidenceMedia()) notifyMedia();
    };

    const onLoadingFinished = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      const encodedDataLength = asNumber(params.encodedDataLength);
      if (!requestId || encodedDataLength === undefined || encodedDataLength <= 0) return;
      const candidateUrl = requestToCandidateUrl.get(requestKey(requestId, sessionId));
      if (!candidateUrl) return;
      const candidate = candidates.get(candidateUrl);
      if (!candidate) return;
      if (candidate.contentLength === undefined || encodedDataLength > candidate.contentLength) {
        candidate.contentLength = Math.round(encodedDataLength);
      }
    };

    const onBindingCalled = (params: Record<string, unknown>) => {
      if (asString(params.name) === '__seraReportDrm') {
        drmDetected = true;
      }
    };

    const onLoadEvent = (_params: Record<string, unknown>, sessionId?: string) => {
      if (cdp.pageSessionId && sessionId !== cdp.pageSessionId) return;
      loadFired = true;
      if (resolveLoadWaiter) {
        const fn = resolveLoadWaiter;
        resolveLoadWaiter = undefined;
        fn();
      }
    };

    const onDomContentEvent = (_params: Record<string, unknown>, sessionId?: string) => {
      if (cdp.pageSessionId && sessionId !== cdp.pageSessionId) return;
      domLoaded = true;
    };

    cdp.on('Network.requestWillBeSent', onRequestWillBeSent);
    cdp.on('Network.requestWillBeSentExtraInfo', onRequestWillBeSentExtraInfo);
    cdp.on('Network.responseReceived', onResponseReceived);
    cdp.on('Network.loadingFinished', onLoadingFinished);
    cdp.on('Runtime.bindingCalled', onBindingCalled);
    cdp.on('Page.loadEventFired', onLoadEvent);
    cdp.on('Page.domContentEventFired', onDomContentEvent);

    try {
      await Promise.all([
        cdp.send('Page.enable'),
        cdp.send('Network.enable', {
          maxTotalBufferSize: 1_048_576,
          maxResourceBufferSize: 524_288,
        }),
        cdp.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => undefined),
        cdp.send('Network.setBlockedURLs', { urls: BLOCKED_ASSET_PATTERNS }).catch(() => undefined),
        cdp.send('Runtime.addBinding', { name: '__seraReportDrm' }).catch(() => undefined),
        cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: DRM_OBSERVER_SCRIPT }),
      ]);

      const navBudget = Math.max(
        50,
        Math.min(remainingMs(), remainingMs() - Math.min(settleMs, Math.floor(timeoutMs * 0.25))),
      );
      const navOutcome = await raceWithTimeout(
        cdp.send('Page.navigate', { url: validatedTarget }),
        navBudget,
        options.signal,
      );
      const navTimedOut = navOutcome.timedOut;
      const navResult = navOutcome.timedOut ? {} : navOutcome.value;

      if (options.signal?.aborted) throw seraError('CANCELLED');

      const navError = asString(navResult.errorText);
      if (navTimedOut && !domLoaded && !loadFired && candidates.size === 0 && !drmDetected) {
        throw seraError('TIMEOUT', { detail: `browser: navigation exceeded ${timeoutMs}ms` });
      }

      if (!navError && !loadFired && remainingMs() > 300) {
        const loadCap = hasHighConfidenceMedia()
          ? Math.min(1_200, Math.max(400, Math.floor(timeoutMs * 0.4)))
          : Math.max(400, Math.floor(timeoutMs * 0.4));
        const loadWaitMs = Math.min(remainingMs() - 250, loadCap);
        if (loadWaitMs > 0) {
          const sleep = sleepAbortable(loadWaitMs, options.signal);
          try {
            await Promise.race([
              new Promise<void>((resolve) => {
                resolveLoadWaiter = resolve;
              }),
              sleep.promise,
            ]);
          } finally {
            resolveLoadWaiter = undefined;
            sleep.cancel();
          }
        }
      }

      if (options.signal?.aborted) throw seraError('CANCELLED');

      if (!navError && remainingMs() > 200) {
        if (hasHighConfidenceMedia()) {
          await delayAbortable(
            Math.min(MEDIA_FOUND_GRACE_MS, settleMs, remainingMs()),
            options.signal,
          );
        } else {
          const initialWait = Math.min(Math.floor(settleMs * 0.35), remainingMs());
          if (initialWait > 0) {
            const sleep = sleepAbortable(initialWait, options.signal);
            try {
              await Promise.race([
                new Promise<void>((resolve) => {
                  resolveMediaWaiter = resolve;
                }),
                sleep.promise,
              ]);
            } finally {
              resolveMediaWaiter = undefined;
              sleep.cancel();
            }
          }

          if (!hasHighConfidenceMedia() && !drmDetected && remainingMs() > 300) {
            await cdp
              .send('Runtime.evaluate', {
                expression: SAFE_PLAY_TRIGGER_SCRIPT,
                returnByValue: true,
              })
              .catch(() => undefined);

            const restWait = Math.min(Math.ceil(settleMs * 0.65), remainingMs());
            if (restWait > 0) {
              const sleep = sleepAbortable(restWait, options.signal);
              try {
                await Promise.race([
                  new Promise<void>((resolve) => {
                    resolveMediaWaiter = resolve;
                  }),
                  sleep.promise,
                ]);
              } finally {
                resolveMediaWaiter = undefined;
                sleep.cancel();
              }
            }
          }

          if (hasHighConfidenceMedia() && remainingMs() > 50) {
            await delayAbortable(Math.min(MEDIA_FOUND_GRACE_MS, remainingMs()), options.signal);
          }
        }
      }

      if (options.signal?.aborted) throw seraError('CANCELLED');

      let dom: DomSnapshot = { drmObserved: false, media: [], embeds: [] };
      const evalTimeout = Math.min(2_000, Math.max(300, remainingMs()));
      try {
        const evalOutcome = await raceWithTimeout(
          cdp.send('Runtime.evaluate', {
            expression: DOM_INSPECT_SCRIPT,
            returnByValue: true,
          }),
          evalTimeout,
          options.signal,
        );
        if (!evalOutcome.timedOut && isRecord(evalOutcome.value.result)) {
          dom = parseDomSnapshot(evalOutcome.value.result.value);
        }
      } catch (error) {
        if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
      }

      if (dom.drmObserved) drmDetected = true;

      const safePageReferer = sanitizeUrlHeader(dom.pageUrl ?? validatedTarget, urlPolicy, false);
      const safePageOrigin = sanitizeUrlHeader(dom.pageUrl ?? validatedTarget, urlPolicy, true);
      const safeDomUa = sanitizeHeaderValue(dom.userAgent, 512);
      const domHeaders: BrowserRequestHeaders | undefined =
        safePageReferer || safePageOrigin || safeDomUa
          ? {
              ...(safePageReferer ? { referer: safePageReferer } : {}),
              ...(safePageOrigin ? { origin: safePageOrigin } : {}),
              ...(safeDomUa ? { userAgent: safeDomUa } : {}),
            }
          : undefined;

      for (const domMedia of dom.media) {
        const safeUrl = validateProviderUrl(domMedia.url, urlPolicy);
        if (!safeUrl) continue;
        let parsed: URL;
        try {
          parsed = new URL(safeUrl);
        } catch {
          continue;
        }
        const classified =
          classifyMediaCandidate(parsed, domMedia.mimeType, undefined, undefined) ??
          (isAdOrTrackerHost(parsed.hostname) ||
          SEGMENT_PATH_RE.test(parsed.pathname) ||
          BEACON_PATH_RE.test(parsed.pathname)
            ? undefined
            : {
                kind: domMedia.kind,
                format: (domMedia.kind === 'audio' ? 'audio' : 'progressive') as BrowserMediaFormat,
              });
        if (!classified) continue;

        mergeCandidate(
          candidates,
          {
            url: safeUrl,
            kind: classified.kind,
            format: classified.format,
            ...(domMedia.mimeType ? { mimeType: domMedia.mimeType.toLowerCase() } : {}),
            ...(domMedia.width ? { width: domMedia.width } : {}),
            ...(domMedia.height ? { height: domMedia.height } : {}),
            ...(domHeaders ? { headers: domHeaders } : {}),
            source: 'dom',
          },
          nextOrder,
        );
      }

      const validEmbeds: BrowserSniffedEmbed[] = [];
      const seenEmbeds = new Set<string>([validatedTarget]);
      if (dom.pageUrl) seenEmbeds.add(dom.pageUrl);
      for (const rawEmbed of dom.embeds) {
        const safeEmbed = validateProviderUrl(rawEmbed, urlPolicy);
        if (!safeEmbed || seenEmbeds.has(safeEmbed)) continue;
        try {
          const parsedEmbed = new URL(safeEmbed);
          if (isBlockedEmbedHost(parsedEmbed.hostname)) continue;
        } catch {
          continue;
        }
        seenEmbeds.add(safeEmbed);
        validEmbeds.push({ url: safeEmbed, source: 'iframe' });
        if (validEmbeds.length >= MAX_RETURNED_EMBEDS) break;
      }

      const safeThumbnail = dom.thumbnail
        ? validateProviderUrl(dom.thumbnail, urlPolicy)
        : undefined;
      const rankedMedia = rankCandidates(candidates.values());

      return {
        ...(dom.title ? { title: dom.title } : {}),
        ...(safeThumbnail ? { thumbnail: safeThumbnail } : {}),
        drmProtected: drmDetected,
        media: rankedMedia,
        embeds: validEmbeds,
      };
    } finally {
      cdp.off('Network.requestWillBeSent', onRequestWillBeSent);
      cdp.off('Network.requestWillBeSentExtraInfo', onRequestWillBeSentExtraInfo);
      cdp.off('Network.responseReceived', onResponseReceived);
      cdp.off('Network.loadingFinished', onLoadingFinished);
      cdp.off('Runtime.bindingCalled', onBindingCalled);
      cdp.off('Page.loadEventFired', onLoadEvent);
      cdp.off('Page.domContentEventFired', onDomContentEvent);
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbortKill);
    if (session) {
      await session.close().catch(() => undefined);
    }
    if (userDataDir) {
      await rm(userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
    }
    releaseSlot();
  }
}
