import * as cheerio from 'cheerio';
import type { MediaKind } from '@sera/contracts/types';
import { hostMatchesAny, MEDIA_EXTENSIONS, urlExtension } from '../security/url.js';
import { decodeHtmlEntities, nonEmpty } from '../util/format.js';

export interface DiscoveredHeaders {
  readonly referer?: string;
  readonly origin?: string;
  readonly userAgent?: string;
}

export type DiscoveredMediaSource =
  | 'og:video'
  | 'twitter:player'
  | 'video'
  | 'audio'
  | 'data-attr'
  | 'json-ld'
  | 'script'
  | 'iframe'
  | 'oembed'
  | 'og:image'
  | 'link';

export interface DiscoveredMedia {
  readonly url: string;
  readonly kind: MediaKind;
  readonly source: DiscoveredMediaSource;
  readonly width?: number;
  readonly height?: number;
  readonly mimeType?: string;
  readonly referer?: string;
  readonly headers?: DiscoveredHeaders;
}

export type DiscoveredEmbedSource =
  'iframe' | 'embed' | 'object' | 'json-ld' | 'twitter:player' | 'og:video' | 'oembed';

export interface DiscoveredEmbed {
  readonly url: string;
  readonly source: DiscoveredEmbedSource;
  readonly isOembed?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly title?: string;
  readonly referer?: string;
}

export interface PageMedia {
  readonly title?: string;
  readonly description?: string;
  readonly siteName?: string;
  readonly author?: string;
  readonly thumbnail?: string;
  readonly drmProtected?: boolean;
  readonly media: readonly DiscoveredMedia[];
  readonly embeds: readonly DiscoveredEmbed[];
}

const SOURCE_RANK: Record<DiscoveredMediaSource, number> = {
  'og:video': 0,
  'twitter:player': 1,
  video: 2,
  audio: 3,
  'data-attr': 4,
  'json-ld': 5,
  script: 6,
  iframe: 7,
  oembed: 8,
  'og:image': 9,
  link: 10,
};

const EMBED_SOURCE_RANK: Record<DiscoveredEmbedSource, number> = {
  oembed: 0,
  'json-ld': 1,
  'twitter:player': 2,
  'og:video': 3,
  iframe: 4,
  embed: 5,
  object: 6,
};

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'avif',
  'bmp',
  'tif',
  'tiff',
  'heic',
  'svg',
  'ico',
]);

const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'opus', 'ogg', 'oga', 'wav', 'flac', 'wma']);

const SCRIPT_VIDEO_EXTENSIONS = new Set(['m3u8', 'mpd', 'mp4', 'webm', 'm4v', 'mov', 'mkv', 'ogv']);

const OG_VIDEO_MEDIA_EXTENSIONS = new Set([
  ...SCRIPT_VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  'avi',
  'flv',
]);

const SCRIPT_MANIFEST_EXTENSIONS = new Set(['m3u8', 'mpd']);

const NON_MEDIA_EXTENSIONS = new Set([
  'js',
  'mjs',
  'cjs',
  'css',
  'html',
  'htm',
  'xhtml',
  'php',
  'asp',
  'aspx',
  'jsp',
  'json',
  'xml',
  'txt',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'map',
  'swf',
  'pdf',
  'zip',
  'gz',
  'tar',
  'rar',
  '7z',
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'svg',
  'ico',
  'bmp',
]);

const JUNK_MEDIA_HOSTS = new Set([
  'schema.org',
  'w3.org',
  'google-analytics.com',
  'googletagmanager.com',
  'googlesyndication.com',
  'doubleclick.net',
  'googleadservices.com',
  'imasdk.googleapis.com',
  'connect.facebook.net',
  'facebook.net',
  'scorecardresearch.com',
  'quantserve.com',
  'adnxs.com',
  'adsrvr.org',
  'taboola.com',
  'outbrain.com',
  'criteo.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'amazon-adsystem.com',
  'moatads.com',
  'omtrdc.net',
  'demdex.net',
  'newrelic.com',
  'nr-data.net',
  'sentry.io',
  'hotjar.com',
  'segment.io',
  'segment.com',
  'mixpanel.com',
  'amplitude.com',
  'branch.io',
  'chartbeat.com',
  'parsely.com',
  'cookielaw.org',
  'onetrust.com',
]);

const JUNK_EMBED_HOSTS = new Set([
  ...JUNK_MEDIA_HOSTS,
  'recaptcha.net',
  'hcaptcha.com',
  'challenges.cloudflare.com',
  'disqus.com',
  'stripe.com',
  'js.stripe.com',
  'paypal.com',
  'accounts.google.com',
  'cookiebot.com',
  'consent.cookiebot.com',
  'intercom.io',
  'widget.intercom.io',
  'zendesk.com',
  'drift.com',
  'tawk.to',
  'crisp.chat',
]);

const JUNK_PATH_PATTERN =
  /(?:^|\/)(?:ads?|adserver|advert|preroll|midroll|postroll|vast|vpaid|beacon|pixel|analytics|telemetry|metrics|tracking|collect|spacer|blank|thumb|thumbnail|thumbnails|poster|posters|sprite|sprites|storyboard|favicon)(?:\/|\.|\?|-|_|$)/i;

const JUNK_EMBED_PATH_PATTERN =
  /(?:^|\/)(?:recaptcha|hcaptcha|turnstile|captcha|cookie|consent|gdpr|privacy|login|signin|oauth|checkout|payment|chat|support|like\.php|share_button|follow_button|tr)(?:\/|\.|\?|$)/i;

const LAZY_MEDIA_ATTRS: readonly {
  readonly attr: string;
  readonly mimeType?: string;
  readonly strictValue?: boolean;
}[] = [
  { attr: 'data-src' },
  { attr: 'data-video', strictValue: true },
  { attr: 'data-video-url' },
  { attr: 'data-video-src' },
  { attr: 'data-hls', mimeType: 'application/vnd.apple.mpegurl' },
  { attr: 'data-m3u8', mimeType: 'application/vnd.apple.mpegurl' },
  { attr: 'data-dash', mimeType: 'application/dash+xml' },
  { attr: 'data-mpd', mimeType: 'application/dash+xml' },
  { attr: 'data-stream', strictValue: true },
  { attr: 'data-stream-url' },
  { attr: 'data-file', strictValue: true },
  { attr: 'data-mp4', mimeType: 'video/mp4' },
  { attr: 'data-webm', mimeType: 'video/webm' },
];

const GENERIC_ELEMENT_MEDIA_ATTRS = LAZY_MEDIA_ATTRS.filter((entry) => entry.attr !== 'data-src');

const GENERIC_ELEMENT_SELECTOR = GENERIC_ELEMENT_MEDIA_ATTRS.map((entry) => `[${entry.attr}]`).join(
  ',',
);

const IFRAME_SRC_ATTRS = [
  'src',
  'data-src',
  'data-lazy-src',
  'data-embed-src',
  'data-iframe-src',
] as const;

const MANIFEST_KEY_NAMES = new Set([
  'hls',
  'hlsurl',
  'hls_url',
  'm3u8',
  'm3u8url',
  'm3u8_url',
  'dash',
  'dashurl',
  'dash_url',
  'mpd',
  'mpdurl',
  'mpd_url',
  'manifesturl',
  'manifest_url',
  'playlisturl',
  'playlist_url',
]);

const STREAM_KEY_NAMES = new Set([
  ...MANIFEST_KEY_NAMES,
  'stream',
  'streamurl',
  'stream_url',
  'playbackurl',
  'playback_url',
]);

const MEDIA_CONFIG_KEY_NAMES = new Set([
  ...STREAM_KEY_NAMES,
  'file',
  'src',
  'source',
  'sources',
  'videourl',
  'video_url',
  'videosrc',
  'video_src',
  'contenturl',
  'content_url',
  'mediaurl',
  'media_url',
  'mp4',
  'mp4url',
  'mp4_url',
  'webm',
  'webmurl',
  'webm_url',
  'audiourl',
  'audio_url',
]);

const EMBED_CONFIG_KEY_NAMES = new Set([
  'embedurl',
  'embed_url',
  'iframeurl',
  'iframe_url',
  'playerurl',
  'player_url',
]);

const JSON_LD_MEDIA_TYPES = new Set([
  'VideoObject',
  'AudioObject',
  'MediaObject',
  'Clip',
  'BroadcastEvent',
  'MusicVideoObject',
  'Movie',
  'Episode',
  'TVEpisode',
  'PodcastEpisode',
]);

const SKIPPED_SCRIPT_TYPES = new Set([
  'application/ld+json',
  'text/css',
  'text/html',
  'importmap',
  'speculationrules',
  'text/template',
  'text/x-template',
]);

const KEYED_SCRIPT_MEDIA_REGEX =
  /\b(file|src|source|hls|hlsUrl|hls_url|dash|dashUrl|dash_url|stream|streamUrl|stream_url|playbackUrl|playback_url|videoUrl|video_url|videoSrc|video_src|contentUrl|content_url|manifestUrl|manifest_url|playlistUrl|playlist_url|m3u8|m3u8Url|m3u8_url|mpd|mpdUrl|mpd_url|mp4|mp4Url|mp4_url|webm|webmUrl|webm_url|audioUrl|audio_url|mediaUrl|media_url)\b["']?\s*[:=]\s*(["'])([^"'\r\n<>]{4,2048})\2/gi;

const KEYED_SCRIPT_EMBED_REGEX =
  /\b(embedUrl|embed_url|iframeUrl|iframe_url|playerUrl|player_url)\b["']?\s*[:=]\s*(["'])(https?(?::|\\u003[aA])(?:\\\\\/|\\\/|\/|\\u002[fF]|\\x2[fF]){2}[^"'\r\n<>]{4,2048})\2/gi;

const UNKEYED_SCRIPT_URL_REGEX =
  /(["'])(https?(?::|\\u003[aA])(?:\\\\\/|\\\/|\/|\\u002[fF]|\\x2[fF]){2}[^"'\r\n<>]{4,2048})\1/gi;

const DRM_ACTIVE_EME_CALL_REGEX =
  /\brequestMediaKeySystemAccess\s*\(\s*["'](?:com\.widevine\.alpha|com\.microsoft\.playready(?:\.[a-z0-9._-]+)?|com\.apple\.fps(?:\.[a-z0-9._-]+)?|org\.w3\.clearkey)["']/i;

const DRM_SERVER_MAP_REGEX =
  /["'](?:com\.widevine\.alpha|com\.microsoft\.playready(?:\.[a-z0-9._-]+)?|com\.apple\.fps(?:\.[a-z0-9._-]+)?)["']\s*:\s*(?:["']https?:\/\/|\{)/i;

const DRM_FAIRPLAY_SKD_REGEX = /["']skd:\/\/[^"'\s<>]{3,512}["']/i;

const DRM_UUID_URN_REGEX =
  /["']urn:uuid:(?:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|9a04f079-9840-4286-ab92-e65be0885f95|94ce86fb-07ff-4f43-adb8-93d2fa968ca2)["']/i;

const DRM_EXPLICIT_LICENSE_CONFIG_REGEX =
  /["']?(?:licenseServer|laUrl|widevineLicenseUrl|playreadyLicenseUrl|fairplayCertificateUrl|drmLicenseUrl|drm_license_url)["']?\s*[:=]\s*["']https?:\/\//i;

const DRM_GENERIC_LICENSE_URL_REGEX =
  /["']?(?:licenseUrl|license_url)["']?\s*[:=]\s*["'](https?:\/\/[^"'\s<>]{4,512})["']/gi;

const NON_DRM_LICENSE_HOSTS = new Set([
  'creativecommons.org',
  'opensource.org',
  'spdx.org',
  'gnu.org',
  'apache.org',
  'choosealicense.com',
  'github.com',
  'mozilla.org',
  'wikipedia.org',
]);

const MAX_SCRIPT_LENGTH = 512 * 1024;
const MAX_JSON_SCRIPT_LENGTH = 1024 * 1024;
const MAX_TOTAL_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_SCRIPT_MEDIA = 20;
const MAX_DATA_SETUP_LENGTH = 64 * 1024;
const MAX_JSON_LD_NODES = 250;
const MAX_JSON_WALK_NODES = 5000;

interface JsonLdNode {
  '@type'?: unknown;
  contentUrl?: unknown;
  embedUrl?: unknown;
  encodingFormat?: unknown;
  thumbnailUrl?: unknown;
  name?: unknown;
  headline?: unknown;
  description?: unknown;
  author?: unknown;
  width?: unknown;
  height?: unknown;
  '@graph'?: unknown;
  video?: unknown;
  audio?: unknown;
  associatedMedia?: unknown;
  mainEntity?: unknown;
  mainEntityOfPage?: unknown;
  hasPart?: unknown;
  itemListElement?: unknown;
  item?: unknown;
  subjectOf?: unknown;
  workFeatured?: unknown;
  encoding?: unknown;
  trailer?: unknown;
}

interface ScriptCandidate {
  readonly url: string;
  readonly kind: MediaKind;
  readonly mimeType?: string;
  readonly score: number;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function hasControlOrTemplateChars(value: string): boolean {
  if (value.includes('${') || value.includes('{{') || value.includes('}}')) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
    if (value[i] === '<' || value[i] === '>' || value[i] === '"' || value[i] === "'") return true;
  }
  return false;
}

function absolute(candidate: string | undefined, base: URL): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || hasControlOrTemplateChars(trimmed)) return undefined;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('about:')
  ) {
    return undefined;
  }
  try {
    const resolved = new URL(trimmed, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
    if (resolved.username || resolved.password) return undefined;
    const isStandardPort =
      resolved.port === '' || resolved.port === '80' || resolved.port === '443';
    const isSamePort = resolved.port === base.port;
    const isLocalTestPair =
      base.port !== '' && isLoopbackHost(base.hostname) && isLoopbackHost(resolved.hostname);
    if (!isStandardPort && !isSamePort && !isLocalTestPair) {
      return undefined;
    }
    return resolved.toString();
  } catch {
    return undefined;
  }
}

function kindFromUrl(url: string, hint: MediaKind, mimeType?: string): MediaKind {
  try {
    const extension = urlExtension(new URL(url));
    if (extension && MEDIA_EXTENSIONS.has(extension)) {
      if (extension === 'gif') return 'gif';
      if (IMAGE_EXTENSIONS.has(extension)) return 'image';
      if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
      return 'video';
    }
  } catch {}
  if (mimeType) {
    const lower = mimeType.toLowerCase();
    if (lower.startsWith('audio/')) return 'audio';
    if (lower.startsWith('image/gif')) return 'gif';
    if (lower.startsWith('image/')) return 'image';
    if (lower.startsWith('video/') || lower.includes('mpegurl') || lower.includes('dash+xml')) {
      return 'video';
    }
  }
  return hint;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
  }
  if (typeof value === 'string') {
    const num = Number(value.trim());
    return Number.isFinite(num) && num > 0 ? Math.round(num) : undefined;
  }
  if (value && typeof value === 'object' && 'value' in value) {
    return parsePositiveInt((value as { value?: unknown }).value);
  }
  return undefined;
}

function unescapeScriptUrl(raw: string): string {
  const unescaped = raw
    .replace(/\\\\\//g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return decodeHtmlEntities(unescaped).trim();
}

function isPlayableExtension(ext: string | undefined): boolean {
  if (!ext) return false;
  return SCRIPT_VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext);
}

function looksLikeMediaAttrValue(raw: string, strictValue: boolean): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return false;
  const hasHttpPrefix =
    /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//') || trimmed.startsWith('/');
  const hasRelativePrefix = trimmed.startsWith('./') || trimmed.startsWith('../');
  const extMatch = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(trimmed);
  const ext = extMatch?.[1]?.toLowerCase();
  if (strictValue) {
    if (ext && NON_MEDIA_EXTENSIONS.has(ext)) return false;
    return isPlayableExtension(ext) || (/^https?:\/\//i.test(trimmed) && !ext);
  }
  if (ext && NON_MEDIA_EXTENSIONS.has(ext)) return false;
  return hasHttpPrefix || hasRelativePrefix || isPlayableExtension(ext);
}

function isJunkMediaUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (hostMatchesAny(parsed.hostname, JUNK_MEDIA_HOSTS)) return true;
    const ext = urlExtension(parsed);
    if (ext && NON_MEDIA_EXTENSIONS.has(ext)) return true;
    if (JUNK_PATH_PATTERN.test(parsed.pathname)) return true;
    return false;
  } catch {
    return true;
  }
}

function isJunkEmbedUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (hostMatchesAny(parsed.hostname, JUNK_EMBED_HOSTS)) return true;
    const ext = urlExtension(parsed);
    if (ext === 'swf') return true;
    if (JUNK_EMBED_PATH_PATTERN.test(parsed.pathname)) return true;
    return false;
  } catch {
    return true;
  }
}

function mimeHintForKey(key: string, ext: string | undefined): string | undefined {
  if (ext === 'm3u8') return 'application/vnd.apple.mpegurl';
  if (ext === 'mpd') return 'application/dash+xml';
  const lower = key.toLowerCase();
  if (lower.includes('hls') || lower.includes('m3u8')) return 'application/vnd.apple.mpegurl';
  if (lower.includes('dash') || lower.includes('mpd')) return 'application/dash+xml';
  if (lower.includes('mp4')) return 'video/mp4';
  if (lower.includes('webm')) return 'video/webm';
  return undefined;
}

function looksLikeStreamingPath(url: URL): boolean {
  const combined = `${url.pathname}${url.search}`.toLowerCase();
  return (
    combined.includes('/hls/') ||
    combined.includes('/dash/') ||
    combined.includes('format=m3u8') ||
    combined.includes('format=mpd') ||
    combined.includes('.ism/') ||
    combined.includes('/manifest') ||
    combined.includes('/playlist')
  );
}

function evaluateScriptUrl(
  rawCandidate: string,
  key: string | undefined,
  pageUrl: URL,
  explicitMime?: string,
): ScriptCandidate | undefined {
  const unescaped = unescapeScriptUrl(rawCandidate);
  if (!unescaped || /\s/.test(unescaped)) return undefined;
  if (!key && !/^https?:\/\//i.test(unescaped)) return undefined;
  const resolved = absolute(unescaped, pageUrl);
  if (!resolved || isJunkMediaUrl(resolved)) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(resolved);
  } catch {
    return undefined;
  }

  const ext = urlExtension(parsed);
  if (ext && NON_MEDIA_EXTENSIONS.has(ext)) return undefined;

  const lowerKey = key?.toLowerCase();
  const isManifestExt = Boolean(ext && SCRIPT_MANIFEST_EXTENSIONS.has(ext));
  const isVideoExt = Boolean(ext && SCRIPT_VIDEO_EXTENSIONS.has(ext));
  const isAudioExt = Boolean(ext && AUDIO_EXTENSIONS.has(ext));
  const hasMediaMime = Boolean(
    explicitMime &&
    (explicitMime.toLowerCase().startsWith('video/') ||
      explicitMime.toLowerCase().startsWith('audio/') ||
      explicitMime.toLowerCase().includes('mpegurl') ||
      explicitMime.toLowerCase().includes('dash+xml')),
  );

  if (lowerKey) {
    const isManifestKey = MANIFEST_KEY_NAMES.has(lowerKey);
    const isStreamKey = STREAM_KEY_NAMES.has(lowerKey);
    const acceptExtensionless =
      !ext && (isManifestKey || isStreamKey || hasMediaMime || looksLikeStreamingPath(parsed));
    if (!isVideoExt && !isAudioExt && !acceptExtensionless) return undefined;

    const mimeType = explicitMime ?? mimeHintForKey(lowerKey, ext);
    const hint: MediaKind =
      isAudioExt || lowerKey.includes('audio') ? 'audio' : kindFromUrl(resolved, 'video', mimeType);
    const score = isManifestExt || isManifestKey ? 0 : 1;
    return {
      url: resolved,
      kind: hint,
      ...(mimeType ? { mimeType } : {}),
      score,
    };
  }

  if (!isVideoExt && !isAudioExt) return undefined;
  const mimeType =
    ext === 'm3u8'
      ? 'application/vnd.apple.mpegurl'
      : ext === 'mpd'
        ? 'application/dash+xml'
        : undefined;
  return {
    url: resolved,
    kind: isAudioExt ? 'audio' : 'video',
    ...(mimeType ? { mimeType } : {}),
    score: isManifestExt ? 2 : 3,
  };
}

function normalizeSchemaType(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const stripped = item.replace(/^https?:\/\/schema\.org\//i, '').trim();
    if (stripped) out.push(stripped);
  }
  return out;
}

function extractStringList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

function extractThumbnailFromLd(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = extractThumbnailFromLd(entry);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    const obj = value as { url?: unknown; contentUrl?: unknown };
    if (typeof obj.url === 'string') return obj.url;
    if (typeof obj.contentUrl === 'string') return obj.contentUrl;
  }
  return undefined;
}

function extractAuthorFromLd(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = extractAuthorFromLd(entry);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object' && 'name' in value) {
    const name = (value as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return undefined;
}

function detectStaticDrm(scripts: readonly string[]): boolean {
  for (const text of scripts) {
    if (
      DRM_ACTIVE_EME_CALL_REGEX.test(text) ||
      DRM_SERVER_MAP_REGEX.test(text) ||
      DRM_FAIRPLAY_SKD_REGEX.test(text) ||
      DRM_UUID_URN_REGEX.test(text) ||
      DRM_EXPLICIT_LICENSE_CONFIG_REGEX.test(text)
    ) {
      return true;
    }
    DRM_GENERIC_LICENSE_URL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DRM_GENERIC_LICENSE_URL_REGEX.exec(text)) !== null) {
      const candidate = match[1];
      if (!candidate) continue;
      try {
        const parsed = new URL(candidate);
        if (!hostMatchesAny(parsed.hostname, NON_DRM_LICENSE_HOSTS)) {
          return true;
        }
      } catch {}
    }
  }
  return false;
}

export function discoverMedia(html: string, pageUrl: URL): PageMedia {
  const $ = cheerio.load(html);
  const found: DiscoveredMedia[] = [];
  const seen = new Set<string>();
  const embeds: DiscoveredEmbed[] = [];
  const seenEmbeds = new Set<string>();
  const pageReferer = pageUrl.toString();
  const pageHeaders: DiscoveredHeaders = { referer: pageReferer };
  let fallbackThumbnail: string | undefined;

  const setFallbackThumb = (raw: string | undefined): void => {
    if (fallbackThumbnail) return;
    const resolved = absolute(raw, pageUrl);
    if (resolved) fallbackThumbnail = resolved;
  };

  const add = (
    rawUrl: string | undefined,
    source: DiscoveredMediaSource,
    hint: MediaKind,
    extra: { width?: number; height?: number; mimeType?: string } = {},
  ): void => {
    const url = absolute(rawUrl, pageUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    found.push({
      url,
      kind: kindFromUrl(url, hint, extra.mimeType),
      source,
      referer: pageReferer,
      headers: pageHeaders,
      ...(extra.width ? { width: extra.width } : {}),
      ...(extra.height ? { height: extra.height } : {}),
      ...(extra.mimeType ? { mimeType: extra.mimeType } : {}),
    });
  };

  const addEmbed = (
    rawUrl: string | undefined,
    source: DiscoveredEmbedSource,
    extra: { width?: number; height?: number; title?: string; isOembed?: boolean } = {},
  ): void => {
    const url = absolute(rawUrl, pageUrl);
    if (!url || seenEmbeds.has(url)) return;
    if (!extra.isOembed && isJunkEmbedUrl(url)) return;
    seenEmbeds.add(url);
    embeds.push({
      url,
      source,
      referer: pageReferer,
      ...(extra.isOembed ? { isOembed: true } : {}),
      ...(extra.width ? { width: extra.width } : {}),
      ...(extra.height ? { height: extra.height } : {}),
      ...(extra.title ? { title: extra.title } : {}),
    });
  };

  const metaByProperty = new Map<string, string>();
  const metaByName = new Map<string, string>();

  const ogVideoBlocks: {
    urls: string[];
    type?: string;
    width?: number;
    height?: number;
  }[] = [];

  $('meta').each((_, element) => {
    const node = $(element);
    const rawProperty = node.attr('property');
    const rawName = node.attr('name');
    const rawContent = node.attr('content');
    if (rawContent !== undefined) {
      const propertyKey = rawProperty?.trim().toLowerCase();
      if (propertyKey && !metaByProperty.has(propertyKey)) {
        metaByProperty.set(propertyKey, rawContent);
      }
      const nameKey = rawName?.trim().toLowerCase();
      if (nameKey && !metaByName.has(nameKey)) {
        metaByName.set(nameKey, rawContent);
      }
    }

    const key = (rawProperty ?? rawName ?? '').trim().toLowerCase();
    const content = rawContent?.trim();
    if (!key.startsWith('og:video') || !content) return;

    if (key === 'og:video') {
      ogVideoBlocks.push({ urls: [content] });
      return;
    }

    let current = ogVideoBlocks.at(-1);
    if (!current) {
      current = { urls: [] };
      ogVideoBlocks.push(current);
    }

    if (key === 'og:video:secure_url') {
      current.urls.unshift(content);
    } else if (key === 'og:video:url') {
      current.urls.push(content);
    } else if (key === 'og:video:type') {
      current.type = content;
    } else if (key === 'og:video:width') {
      const w = parsePositiveInt(content);
      if (w) current.width = w;
    } else if (key === 'og:video:height') {
      const h = parsePositiveInt(content);
      if (h) current.height = h;
    }
  });

  const meta = (property: string): string | undefined => {
    const key = property.toLowerCase();
    return metaByProperty.get(key) ?? metaByName.get(key);
  };

  const numericMeta = (property: string): number | undefined => parsePositiveInt(meta(property));

  const fallbackOgWidth = numericMeta('og:video:width');
  const fallbackOgHeight = numericMeta('og:video:height');
  const fallbackOgType = meta('og:video:type');

  for (const block of ogVideoBlocks) {
    const rawType = block.type ?? (ogVideoBlocks.length === 1 ? fallbackOgType : undefined);
    const cleanType = (rawType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const width = block.width ?? (ogVideoBlocks.length === 1 ? fallbackOgWidth : undefined);
    const height = block.height ?? (ogVideoBlocks.length === 1 ? fallbackOgHeight : undefined);

    if (cleanType.includes('shockwave-flash')) continue;

    if (cleanType && (cleanType.startsWith('text/') || cleanType === 'application/xhtml+xml')) {
      for (const candidateUrl of block.urls) {
        addEmbed(candidateUrl, 'og:video', {
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        });
      }
      continue;
    }

    const hasExplicitMediaMime = Boolean(
      cleanType &&
      (cleanType.startsWith('video/') ||
        cleanType.startsWith('audio/') ||
        cleanType.includes('mpegurl') ||
        cleanType.includes('dash+xml') ||
        cleanType === 'application/mp4' ||
        cleanType === 'application/ogg'),
    );

    for (const candidateUrl of block.urls) {
      const resolved = absolute(candidateUrl, pageUrl);
      if (!resolved) continue;
      let ext: string | undefined;
      try {
        ext = urlExtension(new URL(resolved));
      } catch {}
      const hasMediaExt = Boolean(ext && OG_VIDEO_MEDIA_EXTENSIONS.has(ext));
      if (!hasExplicitMediaMime && !hasMediaExt) {
        addEmbed(resolved, 'og:video', {
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        });
        continue;
      }
      add(resolved, 'og:video', 'video', {
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(rawType ? { mimeType: rawType } : {}),
      });
    }
  }

  const twitterWidth = numericMeta('twitter:player:width');
  const twitterHeight = numericMeta('twitter:player:height');
  add(meta('twitter:player:stream'), 'twitter:player', 'video', {
    ...(twitterWidth ? { width: twitterWidth } : {}),
    ...(twitterHeight ? { height: twitterHeight } : {}),
    ...(meta('twitter:player:stream:content_type')
      ? { mimeType: meta('twitter:player:stream:content_type')! }
      : {}),
  });

  const twitterPlayer = meta('twitter:player');
  if (twitterPlayer) {
    addEmbed(twitterPlayer, 'twitter:player', {
      ...(twitterWidth ? { width: twitterWidth } : {}),
      ...(twitterHeight ? { height: twitterHeight } : {}),
    });
  }

  const parseDataSetup = (rawSetup: string | undefined, source: DiscoveredMediaSource): void => {
    if (!rawSetup || rawSetup.length > MAX_DATA_SETUP_LENGTH) return;
    const trimmed = rawSetup.trim();
    if (!trimmed.startsWith('{')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const config = parsed as Record<string, unknown>;
    const width = parsePositiveInt(config.width);
    const height = parsePositiveInt(config.height);
    if (typeof config.poster === 'string') setFallbackThumb(config.poster);

    const addSetupSource = (rawUrl: unknown, rawType?: unknown): void => {
      if (typeof rawUrl !== 'string') return;
      const mimeType = typeof rawType === 'string' && rawType.trim() ? rawType.trim() : undefined;
      add(rawUrl, source, 'video', {
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(mimeType ? { mimeType } : {}),
      });
    };

    addSetupSource(config.src, config.type);
    addSetupSource(config.file, config.type);
    if (typeof config.hls === 'string') {
      addSetupSource(config.hls, 'application/vnd.apple.mpegurl');
    } else if (config.hls && typeof config.hls === 'object') {
      const hlsObj = config.hls as Record<string, unknown>;
      addSetupSource(hlsObj.src ?? hlsObj.url, 'application/vnd.apple.mpegurl');
    }
    if (typeof config.dash === 'string') {
      addSetupSource(config.dash, 'application/dash+xml');
    } else if (config.dash && typeof config.dash === 'object') {
      const dashObj = config.dash as Record<string, unknown>;
      addSetupSource(dashObj.src ?? dashObj.url, 'application/dash+xml');
    }

    if (Array.isArray(config.sources)) {
      for (const entry of config.sources) {
        if (typeof entry === 'string') {
          addSetupSource(entry);
        } else if (entry && typeof entry === 'object') {
          const item = entry as Record<string, unknown>;
          addSetupSource(item.src ?? item.file ?? item.url, item.type);
        }
      }
    }
  };

  const readMediaElement = (
    element: Parameters<typeof $>[0],
    source: 'video' | 'audio',
    hint: MediaKind,
  ): void => {
    const node = $(element);
    const width = parsePositiveInt(node.attr('width'));
    const height = parsePositiveInt(node.attr('height'));
    setFallbackThumb(node.attr('poster'));
    add(node.attr('src'), source, hint, {
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });

    for (const spec of LAZY_MEDIA_ATTRS) {
      const value = node.attr(spec.attr);
      if (value && looksLikeMediaAttrValue(value, Boolean(spec.strictValue))) {
        add(value, source, hint, {
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(spec.mimeType ? { mimeType: spec.mimeType } : {}),
        });
      }
    }

    parseDataSetup(node.attr('data-setup'), source);

    node.find('source').each((_, sourceElement) => {
      const srcNode = $(sourceElement);
      const mimeType = srcNode.attr('type');
      add(srcNode.attr('src'), source, hint, {
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(mimeType ? { mimeType } : {}),
      });
      for (const spec of LAZY_MEDIA_ATTRS) {
        const value = srcNode.attr(spec.attr);
        if (value && looksLikeMediaAttrValue(value, Boolean(spec.strictValue))) {
          add(value, source, hint, {
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
            ...(mimeType ? { mimeType } : spec.mimeType ? { mimeType: spec.mimeType } : {}),
          });
        }
      }
    });
  };

  $('video, video-js').each((_, element) => readMediaElement(element, 'video', 'video'));
  $('audio').each((_, element) => readMediaElement(element, 'audio', 'audio'));

  $('[data-setup]').each((_, element) => {
    const tag = element.tagName?.toLowerCase();
    if (tag === 'video' || tag === 'video-js' || tag === 'audio') return;
    parseDataSetup($(element).attr('data-setup'), 'data-attr');
  });

  $(GENERIC_ELEMENT_SELECTOR).each((_, element) => {
    const tag =
      'tagName' in element && typeof element.tagName === 'string'
        ? element.tagName.toLowerCase()
        : '';
    if (
      tag === 'video' ||
      tag === 'video-js' ||
      tag === 'audio' ||
      tag === 'source' ||
      tag === 'iframe' ||
      tag === 'embed' ||
      tag === 'object'
    ) {
      return;
    }
    const node = $(element);
    for (const spec of GENERIC_ELEMENT_MEDIA_ATTRS) {
      const value = node.attr(spec.attr);
      if (value && looksLikeMediaAttrValue(value, Boolean(spec.strictValue))) {
        add(value, 'data-attr', 'video', {
          ...(spec.mimeType ? { mimeType: spec.mimeType } : {}),
        });
      }
    }
  });

  $('[itemprop="contentUrl"]').each((_, element) => {
    const node = $(element);
    const scopeType = (node.closest('[itemtype]').attr('itemtype') ?? '').toLowerCase();
    if (scopeType.includes('imageobject')) return;
    const value = node.attr('content') ?? node.attr('href') ?? node.attr('src');
    const hint: MediaKind = scopeType.includes('audioobject') ? 'audio' : 'video';
    add(value, 'data-attr', hint);
  });

  $('[itemprop="embedUrl"]').each((_, element) => {
    const node = $(element);
    const value = node.attr('content') ?? node.attr('href') ?? node.attr('src');
    addEmbed(value, 'json-ld');
  });

  $('[itemprop="thumbnailUrl"]').each((_, element) => {
    const node = $(element);
    setFallbackThumb(node.attr('content') ?? node.attr('href') ?? node.attr('src'));
  });

  const jsonLd: JsonLdNode[] = [];
  $('script[type="application/ld+json"]').each((_, element) => {
    const raw = $(element).contents().text();
    if (!raw || raw.length > MAX_SCRIPT_LENGTH) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      for (const node of Array.isArray(parsed) ? parsed : [parsed]) {
        if (node && typeof node === 'object') jsonLd.push(node as JsonLdNode);
      }
    } catch {}
  });

  let ldVisited = 0;
  let ldTitle: string | undefined;
  let ldAuthor: string | undefined;

  const visitLd = (value: unknown, depth = 0): void => {
    if (!value || typeof value !== 'object' || depth > 6 || ldVisited >= MAX_JSON_LD_NODES) return;
    if (Array.isArray(value)) {
      for (const item of value) visitLd(item, depth);
      return;
    }
    ldVisited += 1;
    const node = value as JsonLdNode;
    const types = normalizeSchemaType(node['@type']);
    const isImageOnly = types.length > 0 && types.every((t) => t === 'ImageObject');
    const isMediaType = types.some((t) => JSON_LD_MEDIA_TYPES.has(t));

    if (!ldTitle) {
      const rawName =
        typeof node.name === 'string' && node.name.trim()
          ? node.name.trim()
          : typeof node.headline === 'string' && node.headline.trim()
            ? node.headline.trim()
            : undefined;
      if (rawName) ldTitle = rawName;
    }

    ldAuthor ??= extractAuthorFromLd(node.author);

    setFallbackThumb(extractThumbnailFromLd(node.thumbnailUrl));

    if (isMediaType && !isImageOnly) {
      const hint: MediaKind = types.includes('AudioObject') ? 'audio' : 'video';
      const mimeType =
        typeof node.encodingFormat === 'string' && node.encodingFormat.trim()
          ? node.encodingFormat.trim()
          : undefined;
      const width = parsePositiveInt(node.width);
      const height = parsePositiveInt(node.height);

      for (const contentUrl of extractStringList(node.contentUrl)) {
        add(contentUrl, 'json-ld', hint, {
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(mimeType ? { mimeType } : {}),
        });
      }

      const title =
        typeof node.name === 'string' && node.name.trim() ? node.name.trim() : undefined;
      for (const embedUrl of extractStringList(node.embedUrl)) {
        addEmbed(embedUrl, 'json-ld', {
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(title ? { title } : {}),
        });
      }
    }

    const nestedFields = [
      node['@graph'],
      node.mainEntity,
      node.mainEntityOfPage,
      node.video,
      node.audio,
      node.associatedMedia,
      node.hasPart,
      node.itemListElement,
      node.item,
      node.subjectOf,
      node.workFeatured,
      node.encoding,
      node.trailer,
    ];
    for (const child of nestedFields) {
      if (child && typeof child === 'object') {
        visitLd(child, depth + 1);
      }
    }
  };
  for (const node of jsonLd) visitLd(node);

  const scriptCandidates: ScriptCandidate[] = [];
  const seenScriptUrls = new Set<string>();
  const inlineScripts: string[] = [];
  let totalScriptBytes = 0;

  const pushScriptCandidate = (candidate: ScriptCandidate | undefined): void => {
    if (!candidate) return;
    if (seenScriptUrls.has(candidate.url)) return;
    seenScriptUrls.add(candidate.url);
    scriptCandidates.push(candidate);
  };

  const walkJsonPayload = (root: unknown): void => {
    let nodes = 0;
    const visit = (value: unknown, parentKey: string | undefined, depth: number): void => {
      if (value === null || value === undefined || depth > 12 || nodes >= MAX_JSON_WALK_NODES) {
        return;
      }
      if (typeof value === 'string') {
        if (!parentKey) return;
        const lowerKey = parentKey.toLowerCase();
        if (EMBED_CONFIG_KEY_NAMES.has(lowerKey)) {
          addEmbed(unescapeScriptUrl(value), 'iframe');
          return;
        }
        if (MEDIA_CONFIG_KEY_NAMES.has(lowerKey)) {
          pushScriptCandidate(evaluateScriptUrl(value, lowerKey, pageUrl));
        }
        return;
      }
      if (typeof value !== 'object') return;
      nodes += 1;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (
            typeof item === 'string' &&
            parentKey &&
            MEDIA_CONFIG_KEY_NAMES.has(parentKey.toLowerCase())
          ) {
            pushScriptCandidate(evaluateScriptUrl(item, parentKey.toLowerCase(), pageUrl));
          } else if (item && typeof item === 'object') {
            const obj = item as Record<string, unknown>;
            const explicitMime =
              typeof obj.type === 'string'
                ? obj.type
                : typeof obj.mimeType === 'string'
                  ? obj.mimeType
                  : undefined;
            if (parentKey && MEDIA_CONFIG_KEY_NAMES.has(parentKey.toLowerCase())) {
              const directUrl = obj.src ?? obj.file ?? obj.url;
              if (typeof directUrl === 'string') {
                pushScriptCandidate(
                  evaluateScriptUrl(directUrl, parentKey.toLowerCase(), pageUrl, explicitMime),
                );
              }
            }
            visit(item, parentKey, depth + 1);
          }
        }
        return;
      }
      const record = value as Record<string, unknown>;
      const recordMime =
        typeof record.type === 'string'
          ? record.type
          : typeof record.mimeType === 'string'
            ? record.mimeType
            : undefined;
      for (const [k, v] of Object.entries(record)) {
        if (typeof v === 'string') {
          const lowerK = k.toLowerCase();
          if (EMBED_CONFIG_KEY_NAMES.has(lowerK)) {
            addEmbed(unescapeScriptUrl(v), 'iframe');
          } else if (MEDIA_CONFIG_KEY_NAMES.has(lowerK)) {
            pushScriptCandidate(evaluateScriptUrl(v, lowerK, pageUrl, recordMime));
          }
        } else if (v && typeof v === 'object') {
          visit(v, k, depth + 1);
        }
      }
    };
    visit(root, undefined, 0);
  };

  $('script').each((_, element) => {
    if (totalScriptBytes >= MAX_TOTAL_SCRIPT_BYTES) return;
    const node = $(element);
    if (node.attr('src')) return;
    const rawType = (node.attr('type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (rawType && SKIPPED_SCRIPT_TYPES.has(rawType)) return;
    const id = node.attr('id') ?? '';
    const isJsonScript =
      rawType === 'application/json' || id === '__NEXT_DATA__' || id === '__NUXT_DATA__';
    if (
      rawType &&
      !isJsonScript &&
      rawType !== 'text/javascript' &&
      rawType !== 'application/javascript' &&
      rawType !== 'module' &&
      rawType !== 'text/plain'
    ) {
      return;
    }

    const rawText = node.contents().text();
    if (!rawText) return;
    const cap = isJsonScript ? MAX_JSON_SCRIPT_LENGTH : MAX_SCRIPT_LENGTH;
    const remaining = MAX_TOTAL_SCRIPT_BYTES - totalScriptBytes;
    const text = rawText.slice(0, Math.min(cap, remaining));
    totalScriptBytes += text.length;
    inlineScripts.push(text);

    if (isJsonScript) {
      try {
        const parsed: unknown = JSON.parse(text);
        walkJsonPayload(parsed);
        return;
      } catch {}
    }

    KEYED_SCRIPT_MEDIA_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = KEYED_SCRIPT_MEDIA_REGEX.exec(text)) !== null) {
      const key = match[1];
      const value = match[3];
      if (key && value) {
        pushScriptCandidate(evaluateScriptUrl(value, key, pageUrl));
      }
    }

    KEYED_SCRIPT_EMBED_REGEX.lastIndex = 0;
    while ((match = KEYED_SCRIPT_EMBED_REGEX.exec(text)) !== null) {
      const value = match[3];
      if (value) addEmbed(unescapeScriptUrl(value), 'iframe');
    }

    UNKEYED_SCRIPT_URL_REGEX.lastIndex = 0;
    while ((match = UNKEYED_SCRIPT_URL_REGEX.exec(text)) !== null) {
      const value = match[2];
      if (value) {
        pushScriptCandidate(evaluateScriptUrl(value, undefined, pageUrl));
      }
    }
  });

  scriptCandidates.sort((a, b) => a.score - b.score);
  for (const candidate of scriptCandidates.slice(0, MAX_SCRIPT_MEDIA)) {
    add(candidate.url, 'script', candidate.kind, {
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
    });
  }

  $('iframe').each((_, element) => {
    const node = $(element);
    const rawW = node.attr('width');
    const rawH = node.attr('height');
    if (rawW === '0' || rawH === '0' || (rawW === '1' && rawH === '1')) return;
    const width = parsePositiveInt(rawW);
    const height = parsePositiveInt(rawH);
    const title = nonEmpty(node.attr('title'));
    for (const attr of IFRAME_SRC_ATTRS) {
      const raw = node.attr(attr);
      if (!raw) continue;
      if (attr !== 'src' && !looksLikeMediaAttrValue(raw, false)) continue;
      addEmbed(raw, 'iframe', {
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(title ? { title } : {}),
      });
      break;
    }
  });

  $('embed').each((_, element) => {
    const node = $(element);
    const type = (node.attr('type') ?? '').toLowerCase();
    if (type.includes('shockwave-flash')) return;
    const width = parsePositiveInt(node.attr('width'));
    const height = parsePositiveInt(node.attr('height'));
    addEmbed(node.attr('src'), 'embed', {
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });
  });

  $('object').each((_, element) => {
    const node = $(element);
    const type = (node.attr('type') ?? '').toLowerCase();
    if (type.includes('shockwave-flash')) return;
    const width = parsePositiveInt(node.attr('width'));
    const height = parsePositiveInt(node.attr('height'));
    const dataUrl = node.attr('data');
    if (dataUrl) {
      addEmbed(dataUrl, 'object', {
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
      });
    }
    node.find('param').each((__, paramElement) => {
      const param = $(paramElement);
      const name = (param.attr('name') ?? '').trim().toLowerCase();
      if (name === 'movie' || name === 'src' || name === 'url') {
        addEmbed(param.attr('value'), 'object', {
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        });
      }
    });
  });

  $('link').each((_, element) => {
    const node = $(element);
    const rel = (node.attr('rel') ?? '').toLowerCase().split(/\s+/);
    const type = (node.attr('type') ?? '').toLowerCase();
    if (rel.includes('alternate') && type.includes('json+oembed')) {
      addEmbed(node.attr('href'), 'oembed', {
        isOembed: true,
        ...(node.attr('title')?.trim() ? { title: node.attr('title')!.trim() } : {}),
      });
    }
  });

  add(meta('og:image:secure_url') ?? meta('og:image'), 'og:image', 'image', {
    ...(numericMeta('og:image:width') ? { width: numericMeta('og:image:width')! } : {}),
    ...(numericMeta('og:image:height') ? { height: numericMeta('og:image:height')! } : {}),
  });
  add($('link[rel="image_src"]').attr('href'), 'link', 'image');

  const title = meta('og:title') ?? ($('title').first().text().trim() || undefined);
  const description = meta('og:description') ?? meta('description');
  const siteName = meta('og:site_name');
  const author = meta('author') ?? ldAuthor ?? siteName ?? pageUrl.hostname;
  const thumbnail =
    absolute(meta('og:image:secure_url') ?? meta('og:image'), pageUrl) ?? fallbackThumbnail;

  const hasPlayableMedia = found.some((item) => item.kind === 'video' || item.kind === 'audio');
  const drmProtected = !hasPlayableMedia && detectStaticDrm(inlineScripts);

  const finalTitle = title ?? ldTitle;
  return {
    ...(finalTitle ? { title: finalTitle.trim() } : {}),
    ...(description ? { description: description.trim() } : {}),
    ...(siteName ? { siteName } : {}),
    ...(author ? { author } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    ...(drmProtected ? { drmProtected: true } : {}),
    media: found.sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]),
    embeds: embeds.sort((a, b) => EMBED_SOURCE_RANK[a.source] - EMBED_SOURCE_RANK[b.source]),
  };
}
