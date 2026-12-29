import { SeraError, seraError } from '../errors.js';
import {
  hostMatches,
  hostMatchesAny,
  parseUserUrl,
  stripWww,
  urlExtension,
} from '../security/url.js';
import { AUDIO_EXTENSIONS } from '../util/media-constants.js';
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
    readonly timeoutMs?: number;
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
  readonly timeoutMs?: number;
  readonly concurrency?: number;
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
const DEFAULT_EMBED_TIMEOUT_MS = 8_000;
const DEFAULT_EMBED_CONCURRENCY = 3;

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

const AUDIO_EXTS = AUDIO_EXTENSIONS;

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
  const budgetMs = Math.max(500, options.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS);
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? DEFAULT_EMBED_CONCURRENCY));
  const deadline = Date.now() + budgetMs;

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

  const remainingMs = (): number => Math.max(0, deadline - Date.now());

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

  interface FetchTask {
    readonly candidate: DiscoveredEmbed;
    readonly validatedUrl: URL;
    readonly key: string;
    readonly isOembed: boolean;
  }

  interface FetchOutcome {
    readonly media: DiscoveredMedia[];
    readonly delegated: {
      readonly classification: EmbedClassification;
      readonly originalUrl: string;
      readonly source: DiscoveredEmbedSource;
      readonly parentUrl: URL;
      readonly title?: string;
    }[];
    readonly nextCandidates?: {
      readonly embeds: readonly DiscoveredEmbed[];
      readonly parentUrl: URL;
    };
    readonly drmProtected: boolean;
    readonly title?: string;
    readonly author?: string;
    readonly thumbnail?: string;
  }

  const runFetchTask = async (
    task: FetchTask,
    parentUrl: URL,
  ): Promise<FetchOutcome | undefined> => {
    if (options.signal?.aborted) throw seraError('CANCELLED');
    const leftMs = remainingMs();
    if (leftMs <= 0) return undefined;

    if (options.checkRobots) {
      try {
        await options.checkRobots(task.validatedUrl);
      } catch (error) {
        if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
        return undefined;
      }
    }

    if (options.signal?.aborted) throw seraError('CANCELLED');
    if (fetchCount >= maxTotalFetches) return undefined;
    const fetchLeftMs = remainingMs();
    if (fetchLeftMs <= 0) return undefined;

    fetchCount += 1;
    visitedUrls.push(task.validatedUrl.toString());

    const parentReferer = sanitizeReferer(parentUrl);
    let response: { body: string; url: string };
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fetchPromise = options.fetchText(task.validatedUrl, maxBytes, {
        headers: { referer: parentReferer },
        timeoutMs: fetchLeftMs,
      });
      const raced = await Promise.race([
        fetchPromise.then((value) => ({ timedOut: false as const, value })),
        new Promise<{ readonly timedOut: true }>((resolve) => {
          capTimer = setTimeout(() => resolve({ timedOut: true }), fetchLeftMs);
          capTimer.unref();
        }),
      ]);
      if (raced.timedOut) {
        void fetchPromise.catch(() => undefined);
        return undefined;
      }
      response = raced.value;
    } catch (error) {
      if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
      return undefined;
    } finally {
      if (capTimer) clearTimeout(capTimer);
    }

    const finalUrl = validateEmbedUrl(response.url || task.validatedUrl, options);
    if (!finalUrl) return undefined;

    if (
      options.checkRobots &&
      (finalUrl.origin !== task.validatedUrl.origin ||
        finalUrl.pathname !== task.validatedUrl.pathname ||
        finalUrl.search !== task.validatedUrl.search)
    ) {
      try {
        await options.checkRobots(finalUrl);
      } catch (error) {
        if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
        return undefined;
      }
    }

    const finalKey = normalizeVisitedKey(finalUrl);
    if (finalKey !== task.key) {
      if (visited.has(finalKey)) return undefined;
      visited.add(finalKey);
    }

    if (task.isOembed) {
      const parsedOembed = parseOembedJson(response.body, finalUrl, parentUrl);
      if (!parsedOembed) return undefined;
      return {
        media: [...parsedOembed.media],
        delegated: [],
        drmProtected: false,
        ...(parsedOembed.title ? { title: parsedOembed.title } : {}),
        ...(parsedOembed.author ? { author: parsedOembed.author } : {}),
        ...(parsedOembed.thumbnail ? { thumbnail: parsedOembed.thumbnail } : {}),
        ...(parsedOembed.embeds.length > 0
          ? { nextCandidates: { embeds: parsedOembed.embeds, parentUrl } }
          : {}),
      };
    }

    const classifiedAfterRedirect = classifyEmbedUrl(finalUrl);
    if (classifiedAfterRedirect.kind !== 'generic') {
      return {
        media: [],
        delegated: [
          {
            classification: classifiedAfterRedirect,
            originalUrl: finalUrl.toString(),
            source: task.candidate.source,
            parentUrl,
            ...(task.candidate.title ? { title: task.candidate.title } : {}),
          },
        ],
        drmProtected: false,
      };
    }

    const discovered = discoverMedia(response.body, finalUrl);
    const iframeReferer = sanitizeReferer(finalUrl);
    const iframeHeaders: DiscoveredHeaders = { referer: iframeReferer };
    const media: DiscoveredMedia[] = [];
    for (const item of discovered.media) {
      if (item.kind === 'video' || item.kind === 'audio' || item.kind === 'gif') {
        media.push({
          ...item,
          source: 'iframe',
          referer: iframeReferer,
          headers: iframeHeaders,
        });
      }
    }
    return {
      media,
      delegated: [],
      drmProtected: Boolean(discovered.drmProtected),
      ...(discovered.title ? { title: discovered.title } : {}),
      ...(discovered.author && discovered.author !== finalUrl.hostname
        ? { author: discovered.author }
        : {}),
      ...(discovered.thumbnail ? { thumbnail: discovered.thumbnail } : {}),
      ...(discovered.embeds.length > 0
        ? { nextCandidates: { embeds: discovered.embeds, parentUrl: finalUrl } }
        : {}),
    };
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
    const fetchTasks: FetchTask[] = [];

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

      if (depth >= maxDepth || fetchCount >= maxTotalFetches || remainingMs() <= 0) {
        continue;
      }

      visited.add(key);
      processedAtLevel += 1;
      fetchTasks.push({ candidate, validatedUrl, key, isOembed });
    }

    if (!fetchTasks.length) return;

    const outcomes = new Array<FetchOutcome | undefined>(fetchTasks.length);
    const originLocks = new Map<string, Promise<void>>();
    const withOriginLock = async <T>(origin: string, fn: () => Promise<T>): Promise<T> => {
      const previous = originLocks.get(origin) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => next);
      originLocks.set(origin, tail);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (originLocks.get(origin) === tail) {
          originLocks.delete(origin);
        }
      }
    };
    let cursor = 0;
    let firstFatal: unknown;
    const workerCount = Math.min(concurrency, fetchTasks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          if (firstFatal !== undefined) return;
          const idx = cursor;
          cursor += 1;
          if (idx >= fetchTasks.length) return;
          const task = fetchTasks[idx]!;
          try {
            outcomes[idx] = await withOriginLock(task.validatedUrl.origin, () =>
              runFetchTask(task, parentUrl),
            );
          } catch (error) {
            firstFatal ??= error;
            return;
          }
        }
      }),
    );
    if (firstFatal !== undefined) {
      throw firstFatal instanceof Error ? firstFatal : SeraError.from(firstFatal);
    }

    const nestedRounds: { readonly embeds: readonly DiscoveredEmbed[]; readonly parentUrl: URL }[] =
      [];
    for (const outcome of outcomes) {
      if (!outcome) continue;
      if (!title && outcome.title) title = outcome.title;
      if (!author && outcome.author) author = outcome.author;
      if (!thumbnail && outcome.thumbnail) {
        const validThumb = validateEmbedUrl(outcome.thumbnail, options);
        if (validThumb) thumbnail = validThumb.toString();
      }
      if (outcome.drmProtected) sawDrm = true;
      for (const item of outcome.media) addMedia(item);
      for (const entry of outcome.delegated) {
        addDelegated(
          entry.classification,
          entry.originalUrl,
          entry.source,
          entry.parentUrl,
          entry.title,
        );
      }
      if (outcome.nextCandidates) nestedRounds.push(outcome.nextCandidates);
    }

    for (const round of nestedRounds) {
      if (remainingMs() <= 0) break;
      await processCandidates(round.embeds, round.parentUrl, depth + 1);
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
