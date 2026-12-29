import { hostMatchesAny, urlExtension, validateProviderUrl } from '../security/url.js';
import { AUDIO_EXTENSIONS, IMAGE_EXTENSIONS } from '../util/media-constants.js';
import type {
  BrowserMediaFormat,
  BrowserRequestHeaders,
  BrowserSniffedMedia,
  CandidateRecord,
  DomSnapshot,
  UrlPolicy,
} from './browser-types.js';

const MIN_PROGRESSIVE_BYTES = 1_024;
const MAX_RETURNED_MEDIA = 25;
export const MAX_RETURNED_EMBEDS = 15;

const PROGRESSIVE_VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'm4v', 'mov', 'ogv', 'mkv']);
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
  ...IMAGE_EXTENSIONS,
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

export const SEGMENT_PATH_RE =
  /(?:^|[/._-])(?:init|initialization|seg|segment|chunk|frag|fragment)[-_]?\d*\.(?:mp4|m4v|m4a|webm)$/i;

export const BEACON_PATH_RE = /(?:^|\/)(?:pixel|beacon|spacer|blank|1x1)\.[a-z0-9]+$/i;

const MASTER_MANIFEST_RE = /(?:^|[/._-])(?:master|manifest|index|playlist)(?:[/._-]|$)/i;
const SUB_MANIFEST_RE =
  /(?:^|[/._-])(?:chunklist|media[-_]?\d*|audio[-_]?\d*|sub[-_]?\d*|iframe|trickplay|tracks-)(?:[/._-]|$)/i;
const PREVIEW_MEDIA_RE = /(?:^|[/._-])(?:preview|teaser|thumb|hover|sprite)(?:[/._-]|$)/i;

const DRM_URL_MARKER_RE =
  /(?:widevine|playready|fairplay|drmtoday|ezdrm|vudrm|axinom|irdeto|nagra|verimatrix|buydrm|buy-drm|keydelivery\.mediaservices\.windows\.net|cwip-shaka-proxy)/i;
const DRM_LICENSE_PATH_RE = /(?:\/|^)(?:license|getlicense|drm\/license|eme\/license)(?:\/|\?|$)/i;

export const BLOCKED_ASSET_PATTERNS = [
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

export const DRM_OBSERVER_SCRIPT = `(() => {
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
      } catch (_err) {
        return;
      }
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
        } catch (_err) {
          void 0;
        }
        return original(keySystem, configs);
      };
      try {
        Object.defineProperty(nav, 'requestMediaKeySystemAccess', {
          value: observed,
          configurable: true,
        });
      } catch (_err) {
        void 0;
      }
    }
    const proto = typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : undefined;
    if (proto && typeof proto.setMediaKeys === 'function') {
      const originalSet = proto.setMediaKeys;
      proto.setMediaKeys = function setMediaKeys(mediaKeys) {
        try {
          if (mediaKeys) report('setMediaKeys');
        } catch (_err) {
          void 0;
        }
        return originalSet.call(this, mediaKeys);
      };
    }
  } catch (_err) {
    return;
  }
})();`;

export const SAFE_PLAY_TRIGGER_SCRIPT = `(() => {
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
          if (p && typeof p.catch === 'function') p.catch(() => undefined);
          return 'video-play';
        } catch (_err) {
          continue;
        }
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
  } catch (_err) {
    return 'none';
  }
  return 'none';
})();`;

export const DOM_INSPECT_SCRIPT = `(() => {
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
    } catch (_err) {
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

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function sanitizeHeaderValue(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

export function sanitizeUrlHeader(
  raw: unknown,
  options: UrlPolicy,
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

export function extractRequestHeaders(
  rawHeaders: unknown,
  options: UrlPolicy,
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

export function lookupResponseHeader(headers: unknown, target: string): string | undefined {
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

export function parseResponseLength(headers: unknown, status: number): number | undefined {
  const rangeTotal = parseContentRangeTotal(lookupResponseHeader(headers, 'content-range'));
  if (rangeTotal !== undefined) return rangeTotal;
  const rawLength = lookupResponseHeader(headers, 'content-length');
  if (!rawLength) return undefined;
  const parsed = Number(rawLength.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  if (status === 206 && parsed === 0) return undefined;
  return parsed;
}

export function isAdOrTrackerHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.+$/, '');
  return AD_HOST_PREFIX_RE.test(clean) || hostMatchesAny(clean, AD_TRACKER_HOSTS);
}

export function isBlockedEmbedHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.+$/, '');
  return isAdOrTrackerHost(clean) || hostMatchesAny(clean, CAPTCHA_EMBED_HOSTS);
}

const NON_DRM_RESOURCE_TYPES = new Set(['Document', 'Stylesheet', 'Image', 'Font', 'Script']);

export function isDrmLicenseRequest(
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

export function classifyMediaCandidate(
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

function safeLowerPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname.toLowerCase();
  } catch {
    return '';
  }
}

function mediaFormatTier(candidate: CandidateRecord): number {
  if (candidate.format === 'hls' || candidate.format === 'dash') {
    const pathname = safeLowerPathname(candidate.url);
    if (SUB_MANIFEST_RE.test(pathname)) return 1;
    if (MASTER_MANIFEST_RE.test(pathname)) return 0;
    return 0;
  }
  if (candidate.format === 'progressive') return 2;
  return 3;
}

function mediaPathBonus(url: string): number {
  const pathname = safeLowerPathname(url);
  if (!pathname) return 0;
  if (MASTER_MANIFEST_RE.test(pathname)) return 2;
  if (PREVIEW_MEDIA_RE.test(pathname)) return -2;
  if (SUB_MANIFEST_RE.test(pathname)) return -1;
  return 0;
}

export function rankCandidates(candidates: Iterable<CandidateRecord>): BrowserSniffedMedia[] {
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

export function parseDomSnapshot(value: unknown): DomSnapshot {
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
  const pageUrl = asString(value.pageUrl);
  const title = asString(value.title);
  const thumbnail = asString(value.thumbnail);
  const userAgent = asString(value.userAgent);
  return {
    ...(pageUrl ? { pageUrl } : {}),
    ...(title ? { title } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    ...(userAgent ? { userAgent } : {}),
    drmObserved: value.drmObserved === true,
    media,
    embeds,
  };
}

export function mergeCandidate(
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
