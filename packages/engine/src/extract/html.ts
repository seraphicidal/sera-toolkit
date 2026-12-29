import * as cheerio from 'cheerio';
import type { MediaKind } from '@sera/contracts/types';
import { urlExtension } from '../security/url.js';
import { nonEmpty } from '../util/format.js';
import {
  absoluteUrl,
  detectStaticDrm,
  DYNAMIC_PLAYER_HINT_REGEX,
  EMBED_CONFIG_KEY_NAMES,
  evaluateScriptUrl,
  extractAuthorFromLd,
  extractStringList,
  extractThumbnailFromLd,
  isJunkEmbedUrl,
  JSON_LD_MEDIA_TYPES,
  KEYED_SCRIPT_EMBED_REGEX,
  KEYED_SCRIPT_MEDIA_REGEX,
  kindFromUrl,
  looksLikeMediaAttrValue,
  MEDIA_CONFIG_KEY_NAMES,
  normalizeSchemaType,
  OG_VIDEO_MEDIA_EXTENSIONS,
  parsePositiveInt,
  SKIPPED_SCRIPT_TYPES,
  unescapeScriptUrl,
  UNKEYED_SCRIPT_URL_REGEX,
  type ScriptCandidate,
} from './html-scripts.js';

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
  readonly isPlainImageArticle?: boolean;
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
    const resolved = absoluteUrl(raw, pageUrl);
    if (resolved) fallbackThumbnail = resolved;
  };

  const add = (
    rawUrl: string | undefined,
    source: DiscoveredMediaSource,
    hint: MediaKind,
    extra: { width?: number; height?: number; mimeType?: string } = {},
  ): void => {
    const url = absoluteUrl(rawUrl, pageUrl);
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
    const url = absoluteUrl(rawUrl, pageUrl);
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
      const resolved = absoluteUrl(candidateUrl, pageUrl);
      if (!resolved) continue;
      let ext: string | undefined;
      try {
        ext = urlExtension(new URL(resolved));
      } catch {
        ext = undefined;
      }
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    for (const node of Array.isArray(parsed) ? parsed : [parsed]) {
      if (node && typeof node === 'object') jsonLd.push(node as JsonLdNode);
    }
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
  const externalScriptSrcs: string[] = [];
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
    const node = $(element);
    const srcAttr = node.attr('src');
    if (srcAttr) {
      externalScriptSrcs.push(srcAttr);
      return;
    }
    if (totalScriptBytes >= MAX_TOTAL_SCRIPT_BYTES) return;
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
      let parsed: unknown;
      let validJson: boolean;
      try {
        parsed = JSON.parse(text);
        validJson = true;
      } catch {
        validJson = false;
      }
      if (validJson) {
        walkJsonPayload(parsed);
        return;
      }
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
    absoluteUrl(meta('og:image:secure_url') ?? meta('og:image'), pageUrl) ?? fallbackThumbnail;

  const hasPlayableMedia = found.some((item) => item.kind === 'video' || item.kind === 'audio');
  const hasStaticImages = found.some((item) => item.kind === 'image' || item.kind === 'gif');
  const drmProtected = !hasPlayableMedia && detectStaticDrm(inlineScripts);
  const ogType = (meta('og:type') ?? '').trim().toLowerCase();
  const hasSpaMount =
    $('#root, #app, #__next, #__nuxt, [data-reactroot], [ng-app], app-root').length > 0;
  const hasMediaElements = $('video, audio, video-js, canvas').length > 0;
  const hasPlayerHints =
    inlineScripts.some((script) => DYNAMIC_PLAYER_HINT_REGEX.test(script)) ||
    externalScriptSrcs.some((src) => DYNAMIC_PLAYER_HINT_REGEX.test(src));
  const hasNoScripts = inlineScripts.length === 0 && externalScriptSrcs.length === 0;
  const articleTextLen = $('article, main, p').text().trim().length;
  const isPlainImageArticle =
    hasStaticImages &&
    !hasPlayableMedia &&
    embeds.length === 0 &&
    !drmProtected &&
    !hasSpaMount &&
    !hasMediaElements &&
    !hasPlayerHints &&
    !ogType.startsWith('video') &&
    !ogType.startsWith('music') &&
    (hasNoScripts || (ogType === 'article' && articleTextLen >= 120));

  const finalTitle = title ?? ldTitle;
  return {
    ...(finalTitle ? { title: finalTitle.trim() } : {}),
    ...(description ? { description: description.trim() } : {}),
    ...(siteName ? { siteName } : {}),
    ...(author ? { author } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    ...(drmProtected ? { drmProtected: true } : {}),
    ...(isPlainImageArticle ? { isPlainImageArticle: true } : {}),
    media: found.sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]),
    embeds: embeds.sort((a, b) => EMBED_SOURCE_RANK[a.source] - EMBED_SOURCE_RANK[b.source]),
  };
}
