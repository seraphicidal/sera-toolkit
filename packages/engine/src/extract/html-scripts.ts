import type { MediaKind } from '@sera/contracts/types';
import { hostMatchesAny, MEDIA_EXTENSIONS, urlExtension } from '../security/url.js';
import { decodeHtmlEntities } from '../util/format.js';
import { AUDIO_EXTENSIONS, IMAGE_EXTENSIONS } from '../util/media-constants.js';

const HTML_IMAGE_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, 'svg', 'ico']);

const SCRIPT_VIDEO_EXTENSIONS = new Set(['m3u8', 'mpd', 'mp4', 'webm', 'm4v', 'mov', 'mkv', 'ogv']);

export const OG_VIDEO_MEDIA_EXTENSIONS = new Set([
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

export const MEDIA_CONFIG_KEY_NAMES = new Set([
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

export const EMBED_CONFIG_KEY_NAMES = new Set([
  'embedurl',
  'embed_url',
  'iframeurl',
  'iframe_url',
  'playerurl',
  'player_url',
]);

export const JSON_LD_MEDIA_TYPES = new Set([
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

export const SKIPPED_SCRIPT_TYPES = new Set([
  'application/ld+json',
  'text/css',
  'text/html',
  'importmap',
  'speculationrules',
  'text/template',
  'text/x-template',
]);

export const KEYED_SCRIPT_MEDIA_REGEX =
  /\b(file|src|source|hls|hlsUrl|hls_url|dash|dashUrl|dash_url|stream|streamUrl|stream_url|playbackUrl|playback_url|videoUrl|video_url|videoSrc|video_src|contentUrl|content_url|manifestUrl|manifest_url|playlistUrl|playlist_url|m3u8|m3u8Url|m3u8_url|mpd|mpdUrl|mpd_url|mp4|mp4Url|mp4_url|webm|webmUrl|webm_url|audioUrl|audio_url|mediaUrl|media_url)\b["']?\s*[:=]\s*(["'])([^"'\r\n<>]{4,2048})\2/gi;

export const KEYED_SCRIPT_EMBED_REGEX =
  /\b(embedUrl|embed_url|iframeUrl|iframe_url|playerUrl|player_url)\b["']?\s*[:=]\s*(["'])(https?(?::|\\u003[aA])(?:\\\\\/|\\\/|\/|\\u002[fF]|\\x2[fF]){2}[^"'\r\n<>]{4,2048})\2/gi;

export const UNKEYED_SCRIPT_URL_REGEX =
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

export const DYNAMIC_PLAYER_HINT_REGEX =
  /\b(?:hls\.js|dash\.js|shaka|videojs|video\.js|jwplayer|plyr|clappr|bitmovin|flowplayer|mediasource|requestmediakeysystemaccess|m3u8|mpd|videoplayer|audioplayer)\b/i;

export interface ScriptCandidate {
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

export function absoluteUrl(candidate: string | undefined, base: URL): string | undefined {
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

export function kindFromUrl(url: string, hint: MediaKind, mimeType?: string): MediaKind {
  let extension: string | undefined;
  try {
    extension = urlExtension(new URL(url));
  } catch {
    extension = undefined;
  }
  if (extension && MEDIA_EXTENSIONS.has(extension)) {
    if (extension === 'gif') return 'gif';
    if (HTML_IMAGE_EXTENSIONS.has(extension)) return 'image';
    if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
    return 'video';
  }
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

export function parsePositiveInt(value: unknown): number | undefined {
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

export function unescapeScriptUrl(raw: string): string {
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

export function looksLikeMediaAttrValue(raw: string, strictValue: boolean): boolean {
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

export function isJunkEmbedUrl(urlStr: string): boolean {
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

export function evaluateScriptUrl(
  rawCandidate: string,
  key: string | undefined,
  pageUrl: URL,
  explicitMime?: string,
): ScriptCandidate | undefined {
  const unescaped = unescapeScriptUrl(rawCandidate);
  if (!unescaped || /\s/.test(unescaped)) return undefined;
  if (!key && !/^https?:\/\//i.test(unescaped)) return undefined;
  const resolved = absoluteUrl(unescaped, pageUrl);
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

export function normalizeSchemaType(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const stripped = item.replace(/^https?:\/\/schema\.org\//i, '').trim();
    if (stripped) out.push(stripped);
  }
  return out;
}

export function extractStringList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

export function extractThumbnailFromLd(value: unknown): string | undefined {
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

export function extractAuthorFromLd(value: unknown): string | undefined {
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

export function detectStaticDrm(scripts: readonly string[]): boolean {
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
      let parsed: URL | undefined;
      try {
        parsed = new URL(candidate);
      } catch {
        parsed = undefined;
      }
      if (parsed && !hostMatchesAny(parsed.hostname, NON_DRM_LICENSE_HOSTS)) {
        return true;
      }
    }
  }
  return false;
}
