import { SeraError, seraError } from '../errors.js';
import {
  hostMatches,
  hostMatchesAny,
  parseUserUrl,
  stripWww,
  urlExtension,
} from '../security/url.js';
import {
  discoverMedia,
  type DiscoveredEmbed,
  type DiscoveredEmbedSource,
  type DiscoveredHeaders,
  type DiscoveredMedia,
} from './html.js';

export interface EmbedClassification {
  readonly kind: 'builtin-provider' | 'ytdlp-host' | 'generic';
  readonly providerId?: string;
  readonly canonicalUrl: string;
  readonly host: string;
}

export interface DelegatedEmbed {
  readonly url: string;
  readonly originalUrl: string;
  readonly kind: 'builtin-provider' | 'ytdlp-host';
  readonly providerId: string;
  readonly source: DiscoveredEmbedSource;
  readonly referer: string;
  readonly headers: DiscoveredHeaders;
  readonly title?: string;
}

export type EmbedFetchText = (
  url: URL,
  maxBytes?: number,
  options?: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly keepCookies?: boolean;
  },
) => Promise<{ body: string; url: string }>;

export interface ResolveEmbedsOptions {
  readonly fetchText: EmbedFetchText;
  readonly allowUrl?: (url: string | URL) => URL;
  readonly checkRobots?: (url: URL) => Promise<void>;
  readonly allowPrivateAddresses?: boolean;
  readonly blockedHosts?: readonly string[];
  readonly maxDepth?: number;
  readonly maxEmbedsPerPage?: number;
  readonly maxTotalFetches?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface ResolvedEmbedMedia {
  readonly media: readonly DiscoveredMedia[];
  readonly delegatedEmbeds: readonly DelegatedEmbed[];
  readonly drmProtected: boolean;
  readonly title?: string;
  readonly author?: string;
  readonly thumbnail?: string;
  readonly visitedUrls: readonly string[];
}

export interface ParsedOembed {
  readonly type?: string;
  readonly title?: string;
  readonly author?: string;
  readonly thumbnail?: string;
  readonly media: readonly DiscoveredMedia[];
  readonly embeds: readonly DiscoveredEmbed[];
}

interface ProviderRule {
  readonly kind: 'builtin-provider' | 'ytdlp-host';
  readonly providerId: string;
  readonly hosts: readonly string[];
  readonly match?: (url: URL, host: string) => boolean;
  readonly canonicalize?: (url: URL, host: string) => string;
}

const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_EMBEDS_PER_PAGE = 5;
const DEFAULT_MAX_TOTAL_FETCHES = 10;
const DEFAULT_MAX_BYTES = 1024 * 1024;

const DIRECT_EMBED_MEDIA_EXTS = new Set([
  'm3u8',
  'mpd',
  'mp4',
  'webm',
  'm4v',
  'mov',
  'mp3',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'wav',
  'flac',
]);

const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac']);

function unwrapHostParam(
  url: URL,
  paramName: string,
  allowedHosts: readonly string[],
): string | undefined {
  const raw = url.searchParams.get(paramName);
  if (!raw) return undefined;
  try {
    const inner = new URL(raw);
    if (inner.protocol !== 'http:' && inner.protocol !== 'https:') return undefined;
    if (inner.username || inner.password) return undefined;
    if (!hostMatchesAny(inner.hostname, allowedHosts)) return undefined;
    return inner.toString();
  } catch {
    return undefined;
  }
}

const PROVIDER_RULES: readonly ProviderRule[] = [
  {
    kind: 'builtin-provider',
    providerId: 'youtube',
    hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'music.youtube.com'],
    canonicalize: (url, host) => {
      if (host === 'youtu.be') {
        const id = url.pathname.split('/').find(Boolean);
        if (id) {
          const out = new URL('https://www.youtube.com/watch');
          out.searchParams.set('v', id);
          const list = url.searchParams.get('list');
          if (list) out.searchParams.set('list', list);
          return out.toString();
        }
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'embed' && segments[1] === 'videoseries') {
        const list = url.searchParams.get('list');
        if (list) {
          const out = new URL('https://www.youtube.com/playlist');
          out.searchParams.set('list', list);
          return out.toString();
        }
      }
      if (
        segments.length >= 2 &&
        ['embed', 'v', 'shorts', 'live'].includes(segments[0]!.toLowerCase()) &&
        segments[1]
      ) {
        const out = new URL('https://www.youtube.com/watch');
        out.searchParams.set('v', segments[1]);
        const list = url.searchParams.get('list');
        if (list) out.searchParams.set('list', list);
        return out.toString();
      }
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'vimeo',
    hosts: ['vimeo.com', 'player.vimeo.com'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'dailymotion',
    hosts: ['dailymotion.com', 'dai.ly', 'geo.dailymotion.com'],
    canonicalize: (url, host) => {
      if (host === 'dai.ly') {
        const id = url.pathname.split('/').find(Boolean);
        if (id) return `https://www.dailymotion.com/video/${encodeURIComponent(id)}`;
      }
      if (host === 'geo.dailymotion.com') {
        const id = url.searchParams.get('video');
        if (id) return `https://www.dailymotion.com/video/${encodeURIComponent(id)}`;
      }
      const embedMatch = /^\/embed\/video\/([a-z0-9]+)/i.exec(url.pathname);
      if (embedMatch?.[1]) {
        return `https://www.dailymotion.com/video/${encodeURIComponent(embedMatch[1])}`;
      }
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'twitch',
    hosts: ['twitch.tv', 'player.twitch.tv', 'clips.twitch.tv', 'm.twitch.tv'],
    canonicalize: (url, host) => {
      if (host === 'player.twitch.tv') {
        const video = url.searchParams.get('video');
        if (video) {
          const cleanId = video.replace(/^v/i, '');
          if (/^\d+$/.test(cleanId)) return `https://www.twitch.tv/videos/${cleanId}`;
        }
        const collection = url.searchParams.get('collection');
        if (collection) {
          return `https://www.twitch.tv/collections/${encodeURIComponent(collection)}`;
        }
      }
      if (host === 'clips.twitch.tv' && url.pathname.toLowerCase().startsWith('/embed')) {
        const clip = url.searchParams.get('clip');
        if (clip) return `https://clips.twitch.tv/${encodeURIComponent(clip)}`;
      }
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'tiktok',
    hosts: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'm.tiktok.com'],
    canonicalize: (url) => {
      const match = /^\/embed\/(?:v\d+\/)?(\d{6,})\/?$/i.exec(url.pathname);
      if (match?.[1]) return `https://www.tiktok.com/video/${match[1]}`;
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'twitter',
    hosts: [
      'x.com',
      'twitter.com',
      'mobile.twitter.com',
      'platform.twitter.com',
      'vxtwitter.com',
      'fxtwitter.com',
    ],
    canonicalize: (url, host) => {
      if (host === 'platform.twitter.com') {
        const id = url.searchParams.get('id');
        if (id && /^\d+$/.test(id)) return `https://x.com/i/status/${id}`;
      }
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'reddit',
    hosts: ['reddit.com', 'redd.it', 'v.redd.it', 'old.reddit.com', 'embed.reddit.com'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'facebook',
    hosts: ['facebook.com', 'fb.watch', 'fb.com', 'm.facebook.com', 'web.facebook.com'],
    canonicalize: (url) => {
      if (url.pathname.toLowerCase().startsWith('/plugins/video.php')) {
        const unwrapped = unwrapHostParam(url, 'href', ['facebook.com', 'fb.watch', 'fb.com']);
        if (unwrapped) return unwrapped;
      }
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'instagram',
    hosts: ['instagram.com', 'instagr.am'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'soundcloud',
    hosts: [
      'soundcloud.com',
      'w.soundcloud.com',
      'snd.sc',
      'm.soundcloud.com',
      'on.soundcloud.com',
    ],
    canonicalize: (url, host) => {
      if (host === 'w.soundcloud.com') {
        const unwrapped = unwrapHostParam(url, 'url', [
          'soundcloud.com',
          'api.soundcloud.com',
          'snd.sc',
        ]);
        if (unwrapped) return unwrapped;
      }
      return url.toString();
    },
  },
  {
    kind: 'builtin-provider',
    providerId: 'bandcamp',
    hosts: ['bandcamp.com'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'bluesky',
    hosts: ['bsky.app', 'embed.bsky.app'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'threads',
    hosts: ['threads.net', 'threads.com'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'tumblr',
    hosts: ['tumblr.com'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'pinterest',
    hosts: ['pinterest.com', 'pin.it'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'snapchat',
    hosts: ['snapchat.com', 't.snapchat.com'],
  },
  {
    kind: 'builtin-provider',
    providerId: 'gdrive',
    hosts: ['drive.google.com'],
    match: (url) => /\/file\/d\/[a-zA-Z0-9_-]+/.test(url.pathname),
    canonicalize: (url) => {
      const match = /\/file\/d\/([a-zA-Z0-9_-]+)/.exec(url.pathname);
      if (match?.[1]) return `https://drive.google.com/file/d/${match[1]}/view`;
      return url.toString();
    },
  },
  {
    kind: 'ytdlp-host',
    providerId: 'streamable',
    hosts: ['streamable.com'],
    canonicalize: (url) => {
      const match = /^\/(?:e|o|s)\/([a-z0-9]+)/i.exec(url.pathname);
      if (match?.[1]) return `https://streamable.com/${match[1]}`;
      return url.toString();
    },
  },
  {
    kind: 'ytdlp-host',
    providerId: 'wistia',
    hosts: ['wistia.com', 'wistia.net', 'fast.wistia.com', 'fast.wistia.net'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'loom',
    hosts: ['loom.com'],
    canonicalize: (url) => {
      const match = /^\/embed\/([a-z0-9]+)/i.exec(url.pathname);
      if (match?.[1]) return `https://www.loom.com/share/${match[1]}`;
      return url.toString();
    },
  },
  {
    kind: 'ytdlp-host',
    providerId: 'rumble',
    hosts: ['rumble.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'cloudflarestream',
    hosts: ['cloudflarestream.com', 'videodelivery.net'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'mux',
    hosts: ['stream.mux.com', 'player.mux.com', 'mux.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'bunny',
    hosts: ['iframe.mediadelivery.net', 'mediadelivery.net', 'video.bunnycdn.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'jwplatform',
    hosts: ['jwplatform.com', 'jwplayer.com', 'content.jwplatform.com', 'cdn.jwplayer.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'brightcove',
    hosts: ['players.brightcove.net', 'bcove.video'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'bilibili',
    hosts: ['bilibili.com', 'player.bilibili.com', 'b23.tv'],
    canonicalize: (url, host) => {
      if (host === 'player.bilibili.com') {
        const bvid = url.searchParams.get('bvid');
        if (bvid && /^BV[a-zA-Z0-9]+$/.test(bvid)) {
          return `https://www.bilibili.com/video/${bvid}`;
        }
        const aid = url.searchParams.get('aid');
        if (aid && /^\d+$/.test(aid)) {
          return `https://www.bilibili.com/video/av${aid}`;
        }
      }
      return url.toString();
    },
  },
  {
    kind: 'ytdlp-host',
    providerId: 'kick',
    hosts: ['kick.com', 'player.kick.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'odysee',
    hosts: ['odysee.com', 'lbry.tv'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'vidyard',
    hosts: ['vidyard.com', 'play.vidyard.com', 'share.vidyard.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'sproutvideo',
    hosts: ['sproutvideo.com', 'videos.sproutvideo.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'archive',
    hosts: ['archive.org'],
    match: (url) => /^\/(?:embed|details)\/[^/]+/i.test(url.pathname),
    canonicalize: (url) => {
      const match = /^\/embed\/([^/?#]+)/i.exec(url.pathname);
      if (match?.[1]) return `https://archive.org/details/${match[1]}`;
      return url.toString();
    },
  },
  {
    kind: 'ytdlp-host',
    providerId: 'ted',
    hosts: ['ted.com', 'embed.ted.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'vk',
    hosts: ['vk.com', 'vkvideo.ru'],
    match: (url) => /^\/(?:video_ext\.php|video-?\d+)/i.test(url.pathname),
  },
  {
    kind: 'ytdlp-host',
    providerId: 'okru',
    hosts: ['ok.ru'],
    match: (url) => /^\/(?:videoembed|video)\/\d+/i.test(url.pathname),
  },
  {
    kind: 'ytdlp-host',
    providerId: 'bitchute',
    hosts: ['bitchute.com'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'medal',
    hosts: ['medal.tv'],
  },
  {
    kind: 'ytdlp-host',
    providerId: 'kaltura',
    hosts: ['cdnapisec.kaltura.com'],
  },
];

const PEERTUBE_EMBED_PATTERN = /^\/videos\/embed\/([a-z0-9-]{6,64})\/?$/i;

export function classifyEmbedUrl(rawUrl: string | URL): EmbedClassification {
  let url: URL;
  try {
    url = typeof rawUrl === 'string' ? new URL(rawUrl) : new URL(rawUrl.toString());
  } catch {
    return {
      kind: 'generic',
      canonicalUrl: typeof rawUrl === 'string' ? rawUrl : rawUrl.toString(),
      host: '',
    };
  }

  const host = stripWww(url.hostname.toLowerCase());
  for (const rule of PROVIDER_RULES) {
    if (!rule.hosts.some((domain) => hostMatches(host, domain))) continue;
    if (rule.match && !rule.match(url, host)) continue;
    const canonicalUrl = rule.canonicalize ? rule.canonicalize(url, host) : url.toString();
    return {
      kind: rule.kind,
      providerId: rule.providerId,
      canonicalUrl,
      host,
    };
  }

  const peertubeMatch = PEERTUBE_EMBED_PATTERN.exec(url.pathname);
  if (peertubeMatch?.[1]) {
    const watch = new URL(url.toString());
    watch.pathname = `/videos/watch/${peertubeMatch[1]}`;
    watch.search = '';
    return {
      kind: 'ytdlp-host',
      providerId: 'peertube',
      canonicalUrl: watch.toString(),
      host,
    };
  }

  return {
    kind: 'generic',
    canonicalUrl: url.toString(),
    host,
  };
}

function sanitizeReferer(url: URL): string {
  const clean = new URL(url.toString());
  clean.username = '';
  clean.password = '';
  clean.hash = '';
  return clean.toString().replace(/[\r\n\0]/g, '');
}

function normalizeVisitedKey(url: URL): string {
  const clean = new URL(url.toString());
  clean.hash = '';
  return clean.toString();
}

function resolveOembedCandidateUrl(raw: unknown, base: URL): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed, base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function parseOembedJson(
  rawJson: string,
  oembedUrl: URL,
  parentPageUrl: URL,
): ParsedOembed | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;

  const data = parsed as Record<string, unknown>;
  const type = typeof data.type === 'string' && data.type.trim() ? data.type.trim() : undefined;
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : undefined;
  const author =
    typeof data.author_name === 'string' && data.author_name.trim()
      ? data.author_name.trim()
      : undefined;
  const thumbnail = resolveOembedCandidateUrl(data.thumbnail_url, oembedUrl);
  const width =
    typeof data.width === 'number' && Number.isFinite(data.width) && data.width > 0
      ? Math.round(data.width)
      : undefined;
  const height =
    typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0
      ? Math.round(data.height)
      : undefined;

  const referer = sanitizeReferer(parentPageUrl);
  const headers: DiscoveredHeaders = { referer };
  const media: DiscoveredMedia[] = [];
  const seenMedia = new Set<string>();
  const embeds: DiscoveredEmbed[] = [];
  const seenEmbeds = new Set<string>();

  const pushMedia = (item: DiscoveredMedia): void => {
    if (seenMedia.has(item.url)) return;
    seenMedia.add(item.url);
    media.push(item);
  };

  const pushEmbed = (embed: DiscoveredEmbed): void => {
    if (seenEmbeds.has(embed.url)) return;
    seenEmbeds.add(embed.url);
    embeds.push(embed);
  };

  const videoUrl = resolveOembedCandidateUrl(data.video_url, oembedUrl);
  if (videoUrl) {
    pushMedia({
      url: videoUrl,
      kind: 'video',
      source: 'oembed',
      referer,
      headers,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });
  }

  const directUrl = resolveOembedCandidateUrl(data.url, oembedUrl);
  if (directUrl) {
    const ext = urlExtension(new URL(directUrl));
    if (ext && DIRECT_EMBED_MEDIA_EXTS.has(ext)) {
      pushMedia({
        url: directUrl,
        kind: AUDIO_EXTS.has(ext) ? 'audio' : 'video',
        source: 'oembed',
        referer,
        headers,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
      });
    } else if (type === 'video' || classifyEmbedUrl(directUrl).kind !== 'generic') {
      pushEmbed({
        url: directUrl,
        source: 'iframe',
        referer,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(title ? { title } : {}),
      });
    }
  }

  if (typeof data.html === 'string' && data.html.trim()) {
    const snippet = discoverMedia(data.html, oembedUrl);
    for (const item of snippet.media) {
      if (item.kind === 'video' || item.kind === 'audio' || item.kind === 'gif') {
        pushMedia({
          ...item,
          source: 'oembed',
          referer,
          headers,
        });
      }
    }
    for (const embed of snippet.embeds) {
      pushEmbed({
        ...embed,
        source: embed.isOembed ? 'oembed' : 'iframe',
        referer,
        ...(embed.title ? {} : title ? { title } : {}),
      });
    }
  }

  return {
    ...(type ? { type } : {}),
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    media,
    embeds,
  };
}

function validateEmbedUrl(raw: string | URL, options: ResolveEmbedsOptions): URL | undefined {
  try {
    const parsed = parseUserUrl(typeof raw === 'string' ? raw : raw.toString(), {
      allowPrivateAddresses: options.allowPrivateAddresses,
    });
    if (options.blockedHosts?.length && hostMatchesAny(parsed.url.hostname, options.blockedHosts)) {
      return undefined;
    }
    if (options.allowUrl) {
      return options.allowUrl(parsed.url);
    }
    return parsed.url;
  } catch {
    return undefined;
  }
}

function prioritizeEmbeds(embeds: readonly DiscoveredEmbed[]): DiscoveredEmbed[] {
  const rank = (embed: DiscoveredEmbed): number => {
    if (embed.isOembed || embed.source === 'oembed') return 2;
    const classified = classifyEmbedUrl(embed.url);
    if (classified.kind === 'builtin-provider') return 0;
    if (classified.kind === 'ytdlp-host') return 1;
    return 3;
  };
  return [...embeds].sort((a, b) => rank(a) - rank(b));
}

export async function resolveEmbeddedMedia(
  embeds: readonly DiscoveredEmbed[],
  pageUrl: URL,
  options: ResolveEmbedsOptions,
): Promise<ResolvedEmbedMedia> {
  const maxDepth = Math.max(0, options.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxEmbedsPerPage = Math.max(1, options.maxEmbedsPerPage ?? DEFAULT_MAX_EMBEDS_PER_PAGE);
  const maxTotalFetches = Math.max(0, options.maxTotalFetches ?? DEFAULT_MAX_TOTAL_FETCHES);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const visited = new Set<string>([normalizeVisitedKey(pageUrl)]);
  const visitedUrls: string[] = [];
  const collectedMedia: DiscoveredMedia[] = [];
  const seenMedia = new Set<string>();
  const delegatedEmbeds: DelegatedEmbed[] = [];
  const seenDelegated = new Set<string>();

  let fetchCount = 0;
  let sawDrm = false;
  let title: string | undefined;
  let author: string | undefined;
  let thumbnail: string | undefined;

  const addMedia = (item: DiscoveredMedia): void => {
    const validated = validateEmbedUrl(item.url, options);
    if (!validated) return;
    const url = validated.toString();
    if (seenMedia.has(url)) return;
    seenMedia.add(url);
    collectedMedia.push({ ...item, url });
  };

  const addDelegated = (
    classification: EmbedClassification,
    originalUrl: string,
    source: DiscoveredEmbedSource,
    parentUrl: URL,
    embedTitle?: string,
  ): void => {
    if (classification.kind === 'generic' || !classification.providerId) return;
    const validatedCanonical = validateEmbedUrl(classification.canonicalUrl, options);
    if (!validatedCanonical) return;
    const canonical = validatedCanonical.toString();
    if (seenDelegated.has(canonical)) return;
    seenDelegated.add(canonical);
    const referer = sanitizeReferer(parentUrl);
    delegatedEmbeds.push({
      url: canonical,
      originalUrl,
      kind: classification.kind,
      providerId: classification.providerId,
      source,
      referer,
      headers: { referer },
      ...(embedTitle ? { title: embedTitle } : {}),
    });
  };

  const processCandidates = async (
    candidates: readonly DiscoveredEmbed[],
    parentUrl: URL,
    depth: number,
  ): Promise<void> => {
    if (options.signal?.aborted) {
      throw seraError('CANCELLED');
    }

    const ordered = prioritizeEmbeds(candidates);
    let processedAtLevel = 0;

    for (const candidate of ordered) {
      if (processedAtLevel >= maxEmbedsPerPage) break;
      if (options.signal?.aborted) {
        throw seraError('CANCELLED');
      }

      const validatedUrl = validateEmbedUrl(candidate.url, options);
      if (!validatedUrl) continue;

      const key = normalizeVisitedKey(validatedUrl);
      if (visited.has(key)) continue;

      const isOembed = (candidate.isOembed ?? false) || candidate.source === 'oembed';
      if (!isOembed) {
        const directExt = urlExtension(validatedUrl);
        if (directExt && DIRECT_EMBED_MEDIA_EXTS.has(directExt)) {
          visited.add(key);
          processedAtLevel += 1;
          const referer = sanitizeReferer(parentUrl);
          addMedia({
            url: validatedUrl.toString(),
            kind: AUDIO_EXTS.has(directExt) ? 'audio' : 'video',
            source: 'iframe',
            referer,
            headers: { referer },
            ...(directExt === 'm3u8'
              ? { mimeType: 'application/vnd.apple.mpegurl' }
              : directExt === 'mpd'
                ? { mimeType: 'application/dash+xml' }
                : {}),
            ...(candidate.width ? { width: candidate.width } : {}),
            ...(candidate.height ? { height: candidate.height } : {}),
          });
          continue;
        }

        const classified = classifyEmbedUrl(validatedUrl);
        if (classified.kind !== 'generic') {
          visited.add(key);
          processedAtLevel += 1;
          addDelegated(
            classified,
            validatedUrl.toString(),
            candidate.source,
            parentUrl,
            candidate.title,
          );
          continue;
        }
      }

      if (depth >= maxDepth || fetchCount >= maxTotalFetches) {
        continue;
      }

      visited.add(key);
      processedAtLevel += 1;

      if (options.checkRobots) {
        try {
          await options.checkRobots(validatedUrl);
        } catch (error) {
          if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
          continue;
        }
      }

      fetchCount += 1;
      visitedUrls.push(validatedUrl.toString());

      const parentReferer = sanitizeReferer(parentUrl);
      let response: { body: string; url: string };
      try {
        response = await options.fetchText(validatedUrl, maxBytes, {
          headers: { referer: parentReferer },
        });
      } catch (error) {
        if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
        continue;
      }

      const finalUrl = validateEmbedUrl(response.url || validatedUrl, options);
      if (!finalUrl) continue;

      if (
        options.checkRobots &&
        (finalUrl.origin !== validatedUrl.origin ||
          finalUrl.pathname !== validatedUrl.pathname ||
          finalUrl.search !== validatedUrl.search)
      ) {
        try {
          await options.checkRobots(finalUrl);
        } catch (error) {
          if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
          continue;
        }
      }

      const finalKey = normalizeVisitedKey(finalUrl);
      if (finalKey !== key) {
        if (visited.has(finalKey)) continue;
        visited.add(finalKey);
      }

      if (isOembed) {
        const parsedOembed = parseOembedJson(response.body, finalUrl, parentUrl);
        if (!parsedOembed) continue;
        if (!title && parsedOembed.title) title = parsedOembed.title;
        if (!author && parsedOembed.author) author = parsedOembed.author;
        if (!thumbnail && parsedOembed.thumbnail) {
          const validThumb = validateEmbedUrl(parsedOembed.thumbnail, options);
          if (validThumb) thumbnail = validThumb.toString();
        }
        for (const item of parsedOembed.media) {
          addMedia(item);
        }
        if (parsedOembed.embeds.length > 0) {
          await processCandidates(parsedOembed.embeds, parentUrl, depth + 1);
        }
        continue;
      }

      const classifiedAfterRedirect = classifyEmbedUrl(finalUrl);
      if (classifiedAfterRedirect.kind !== 'generic') {
        addDelegated(
          classifiedAfterRedirect,
          finalUrl.toString(),
          candidate.source,
          parentUrl,
          candidate.title,
        );
        continue;
      }

      const discovered = discoverMedia(response.body, finalUrl);
      if (!title && discovered.title) title = discovered.title;
      if (!author && discovered.author && discovered.author !== finalUrl.hostname) {
        author = discovered.author;
      }
      if (!thumbnail && discovered.thumbnail) {
        const validThumb = validateEmbedUrl(discovered.thumbnail, options);
        if (validThumb) thumbnail = validThumb.toString();
      }
      if (discovered.drmProtected) sawDrm = true;

      const iframeReferer = sanitizeReferer(finalUrl);
      const iframeHeaders: DiscoveredHeaders = { referer: iframeReferer };
      for (const item of discovered.media) {
        if (item.kind === 'video' || item.kind === 'audio' || item.kind === 'gif') {
          addMedia({
            ...item,
            source: 'iframe',
            referer: iframeReferer,
            headers: iframeHeaders,
          });
        }
      }

      if (discovered.embeds.length > 0) {
        await processCandidates(discovered.embeds, finalUrl, depth + 1);
      }
    }
  };

  await processCandidates(embeds, pageUrl, 0);

  return {
    media: collectedMedia,
    delegatedEmbeds,
    drmProtected: sawDrm && collectedMedia.length === 0 && delegatedEmbeds.length === 0,
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    visitedUrls,
  };
}
