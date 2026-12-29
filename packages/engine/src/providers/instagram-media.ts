import * as cheerio from 'cheerio';
import { MAX_IMPORTED_ITEMS } from '@sera/contracts';
import type { ContainerFormat } from '@sera/contracts/types';
import { SeraError, seraError } from '../errors.js';
import { ensureRecommendations } from '../normalize/plans.js';
import { hostMatchesAny } from '../security/url.js';
import { decodeHtmlEntities, nonEmpty, truncate } from '../util/format.js';
import type { DownloadPlan, ResolvedItem, ResolvedMedia } from './types.js';

const APP_ID = '936619743392459';
export const INSTAGRAM_EMBED_AGENT = 'SERA.toolkit (+https://github.com/seraphicidal/sera-toolkit)';
export const INSTAGRAM_SHARE_AGENTS = [INSTAGRAM_EMBED_AGENT, 'curl/8.7.1'] as const;
export const INSTAGRAM_BROWSER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const LINK_TAG_REGEX = /<link\b[^>]*>/gi;
const META_TAG_REGEX = /<meta\b[^>]*>/gi;
const ATTR_REL_CANONICAL_REGEX = /\brel=["']canonical["']/i;
const ATTR_HREF_REGEX = /\bhref=["']([^"']+)["']/i;
const ATTR_OG_URL_REGEX = /\b(?:property|name)=["']og:url["']/i;
const ATTR_CONTENT_REGEX = /\bcontent=["']([^"']+)["']/i;
const META_REFRESH_URL_REGEX = /content=["']\d+;\s*url=([^"'>]+)["']/i;

export function extractShareRedirectFromHtml(html: string): string | undefined {
  for (const match of html.matchAll(LINK_TAG_REGEX)) {
    const tag = match[0];
    if (!ATTR_REL_CANONICAL_REGEX.test(tag)) continue;
    const href = ATTR_HREF_REGEX.exec(tag)?.[1];
    if (href) return decodeHtmlEntities(href.replace(/\\\//g, '/'));
  }
  for (const match of html.matchAll(META_TAG_REGEX)) {
    const tag = match[0];
    if (!ATTR_OG_URL_REGEX.test(tag)) continue;
    const content = ATTR_CONTENT_REGEX.exec(tag)?.[1];
    if (content) return decodeHtmlEntities(content.replace(/\\\//g, '/'));
  }
  const refresh = META_REFRESH_URL_REGEX.exec(html)?.[1];
  if (refresh) return decodeHtmlEntities(refresh.replace(/\\\//g, '/'));
  return undefined;
}

export interface InstagramCandidate {
  readonly url?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface InstagramNode {
  readonly id?: string;
  readonly code?: string;
  readonly media_type?: number;
  readonly carousel_media?: readonly InstagramNode[];
  readonly image_versions2?: { readonly candidates?: readonly InstagramCandidate[] };
  readonly video_versions?: readonly InstagramCandidate[];
  readonly video_duration?: number;
  readonly accessibility_caption?: string;
  readonly user?: { readonly username?: string; readonly full_name?: string };
  readonly caption?: { readonly text?: string };
}

export interface InstagramOembed {
  readonly title?: string;
  readonly author_name?: string;
  readonly author_url?: string;
  readonly media_id?: string;
  readonly thumbnail_url?: string;
  readonly thumbnail_width?: number;
  readonly thumbnail_height?: number;
}

export async function oembedFor(
  url: URL,
  fetchText: (url: URL, maxBytes?: number) => Promise<{ body: string }>,
): Promise<InstagramOembed> {
  const endpoint = new URL('https://www.instagram.com/api/v1/oembed/');
  endpoint.searchParams.set('url', url.toString());
  let body: string;
  try {
    ({ body } = await fetchText(endpoint, 256 * 1024));
  } catch (error) {
    const failure = SeraError.from(error);
    if (failure.code === 'TOO_LARGE') {
      throw seraError('PROVIDER_AUTH_REQUIRED', {
        detail: 'instagram: oembed endpoint returned oversized response',
        cause: failure,
      });
    }
    throw failure;
  }
  try {
    return JSON.parse(body) as InstagramOembed;
  } catch (cause) {
    throw seraError('PROVIDER_AUTH_REQUIRED', {
      detail: 'instagram: oembed endpoint did not return JSON',
      cause,
    });
  }
}

const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function mediaIdFromShortcode(shortcode: string): string {
  let id = 0n;
  for (const character of shortcode.slice(0, 11)) {
    const digit = SHORTCODE_ALPHABET.indexOf(character);
    if (digit < 0) throw seraError('UNSUPPORTED_SOURCE', { detail: 'instagram: bad shortcode' });
    id = id * 64n + BigInt(digit);
  }
  return id.toString();
}

export function coverItemFrom(oembed: InstagramOembed): ResolvedItem | undefined {
  const url = nonEmpty(oembed.thumbnail_url);
  if (!url || !isAllowedMediaUrl(url, INSTAGRAM_MEDIA_HOSTS)) return undefined;

  const width = oembed.thumbnail_width;
  const height = oembed.thumbnail_height;
  const container = containerFor(url, 'jpg');

  return {
    sourceId: nonEmpty(oembed.media_id) ?? 'cover',
    index: 0,
    kind: 'image',
    title: 'Cover image',
    thumbnailUrl: url,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    container,
    plans: ensureRecommendations([
      {
        kind: 'image',
        container,
        label: 'Cover image',
        detail: [
          container.toUpperCase(),
          width && height ? `${width} × ${height}` : undefined,
          'the preview Instagram publishes',
        ]
          .filter(Boolean)
          .join(' · '),
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        requiresConversion: false,
        recommended: true,
        fetch: { via: 'direct', url },
      },
    ]),
  };
}

export function sanitizeSessionId(raw: string): string {
  const trimmed = raw.trim().replace(/^sessionid=/i, '');
  const withoutTail = trimmed.split(';')[0] ?? '';
  return withoutTail.replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim();
}

export function sessionHeaders(sessionId: string): Record<string, string> {
  const clean = sanitizeSessionId(sessionId);
  return {
    'x-ig-app-id': APP_ID,
    'x-requested-with': 'XMLHttpRequest',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    cookie: `sessionid=${clean}`,
  };
}

function widest(
  candidates: readonly InstagramCandidate[] | undefined,
): InstagramCandidate | undefined {
  return [...(candidates ?? [])]
    .filter((candidate) => nonEmpty(candidate.url))
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
}

function thumbnailCandidate(
  candidates: readonly InstagramCandidate[] | undefined,
): InstagramCandidate | undefined {
  const valid = [...(candidates ?? [])].filter((candidate) => nonEmpty(candidate.url));
  if (!valid.length) return undefined;
  const compact = valid
    .filter((candidate) => (candidate.width ?? 0) > 0 && (candidate.width ?? 0) <= 1080)
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  if (compact.length) return compact[0];
  return [...valid].sort(
    (a, b) => (a.width ?? Number.MAX_SAFE_INTEGER) - (b.width ?? Number.MAX_SAFE_INTEGER),
  )[0];
}

function containerFor(url: string, fallback: ContainerFormat): ContainerFormat {
  let pathname = url;
  try {
    const parsed = new URL(url);
    pathname = parsed.pathname;
    const stp = parsed.searchParams.get('stp')?.toLowerCase() ?? '';
    if (stp.includes('dst-jpg') || stp.includes('dst-jpeg')) return 'jpg';
    if (stp.includes('dst-webp')) return 'webp';
    if (stp.includes('dst-png')) return 'png';
    if (stp.includes('dst-avif')) return 'avif';
  } catch {}
  const extension = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(pathname)?.[1]?.toLowerCase();
  if (extension === 'jpeg' || extension === 'jpg') return 'jpg';
  if (extension === 'png' || extension === 'webp' || extension === 'avif') return extension;
  if (extension === 'mp4') return 'mp4';
  return fallback;
}

export interface ImportedEntry {
  readonly s: string;
  readonly kind: 'image' | 'video';
  readonly url: string;
  readonly w?: number;
  readonly h?: number;
  readonly container: ContainerFormat;
  readonly d?: number;
}

export interface InstagramSlide {
  readonly entry: ImportedEntry;
  readonly title: string;
  readonly thumbnailUrl?: string;
}

function slideFrom(node: InstagramNode, position: number): InstagramSlide | undefined {
  const video = widest(node.video_versions);
  const image = widest(node.image_versions2?.candidates);
  const thumb = thumbnailCandidate(node.image_versions2?.candidates) ?? image;
  const alt = nonEmpty(node.accessibility_caption);
  const s = nonEmpty(node.id) ?? String(position);

  if (node.media_type === 2 && video?.url) {
    return {
      entry: {
        s,
        kind: 'video',
        url: video.url,
        ...(video.width ? { w: video.width } : {}),
        ...(video.height ? { h: video.height } : {}),
        container: containerFor(video.url, 'mp4'),
        ...(node.video_duration ? { d: node.video_duration } : {}),
      },
      title: alt ? truncate(alt, 120) : `Video ${position + 1}`,
      ...(thumb?.url ? { thumbnailUrl: thumb.url } : {}),
    };
  }

  if (!image?.url) return undefined;
  return {
    entry: {
      s,
      kind: 'image',
      url: image.url,
      ...(image.width ? { w: image.width } : {}),
      ...(image.height ? { h: image.height } : {}),
      container: containerFor(image.url, 'jpg'),
    },
    title: alt ? truncate(alt, 120) : `Image ${position + 1}`,
    thumbnailUrl: thumb?.url ?? image.url,
  };
}

export function slideCount(node: InstagramNode): number {
  return node.media_type === 8 && node.carousel_media?.length ? node.carousel_media.length : 1;
}

export function slidesFrom(node: InstagramNode, limit: number): InstagramSlide[] {
  const nodes = node.media_type === 8 && node.carousel_media?.length ? node.carousel_media : [node];
  return nodes
    .slice(0, limit)
    .map((slide, position) => slideFrom(slide, position))
    .filter((slide): slide is InstagramSlide => slide !== undefined);
}

export function itemFromEntry(entry: ImportedEntry, index: number): ResolvedItem {
  const dimensions = {
    ...(entry.w ? { width: entry.w } : {}),
    ...(entry.h ? { height: entry.h } : {}),
  };
  const original: DownloadPlan = {
    kind: entry.kind,
    container: entry.container,
    label: 'Original',
    detail: [
      entry.container.toUpperCase(),
      entry.w && entry.h ? `${entry.w} × ${entry.h}` : undefined,
    ]
      .filter(Boolean)
      .join(' · '),
    ...dimensions,
    requiresConversion: false,
    recommended: true,
    fetch: { via: 'direct', url: entry.url },
  };
  const plans: DownloadPlan[] =
    entry.kind === 'video'
      ? [
          original,
          {
            kind: 'audio',
            container: 'mp3',
            label: 'MP3',
            detail: '320 kbps · extracted',
            audioBitrateKbps: 320,
            requiresConversion: true,
            recommended: false,
            fetch: { via: 'direct', url: entry.url },
            convert: { kind: 'audio', container: 'mp3', bitrateKbps: 320 },
          },
        ]
      : [original];

  return {
    sourceId: entry.s,
    index,
    kind: entry.kind,
    ...dimensions,
    ...(entry.d ? { duration: entry.d } : {}),
    container: entry.container,
    plans: ensureRecommendations(plans),
  };
}

export function itemsFrom(node: InstagramNode, limit: number): ResolvedItem[] {
  return slidesFrom(node, limit).map((slide, index) => ({
    ...itemFromEntry(slide.entry, index),
    title: slide.title,
    ...(slide.thumbnailUrl ? { thumbnailUrl: slide.thumbnailUrl } : {}),
  }));
}

export function titleFor(node: InstagramNode): { title: string; author?: string } {
  const author = nonEmpty(node.user?.full_name) ?? nonEmpty(node.user?.username);
  const caption = nonEmpty(node.caption?.text);
  return {
    title: caption ? truncate(caption, 200) : `Post by ${author ?? 'an Instagram account'}`,
    ...(author ? { author } : {}),
  };
}

export function authorUrlFor(node: InstagramNode): string | undefined {
  const username = node.user?.username;
  return username && /^[A-Za-z0-9._]{1,30}$/.test(username)
    ? `https://www.instagram.com/${username}/`
    : undefined;
}

export function shortcodeFrom(url: URL): string | undefined {
  if (isSharePath(url)) return undefined;
  const match = /^\/(?:([^/]+)\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/i.exec(
    url.pathname,
  );
  if (!match?.[2]) return undefined;
  if (match[1]?.toLowerCase() === 'share') return undefined;
  return match[2];
}

export function storyMediaIdFrom(url: URL): string | undefined {
  return /^\/stories\/[^/]+\/(\d+)(?:\/|$)/i.exec(url.pathname)?.[1];
}

export function isSharePath(url: URL): boolean {
  return /^\/share(?:\/|$)/i.test(url.pathname);
}

export function isReelPath(url: URL): boolean {
  return /^\/(?:[^/]+\/)?(?:reel|reels|tv)\/[A-Za-z0-9_-]+(?:\/|$)/i.test(url.pathname);
}

export function embedUrlFor(shortcode: string): URL {
  return new URL(`https://www.instagram.com/p/${encodeURIComponent(shortcode)}/embed/captioned/`);
}

function parseSrcsetCandidates(
  srcset: string | undefined,
  policy: MediaHostPolicy,
): { readonly url: string; readonly width?: number }[] {
  if (!srcset) return [];
  const results: { readonly url: string; readonly width?: number }[] = [];
  const pattern = /(https:\/\/[^\s,]+)(?:\s+(\d+)w)?/gi;
  for (const match of srcset.matchAll(pattern)) {
    const raw = match[1];
    if (!raw) continue;
    const candidate = decodeHtmlEntities(raw);
    if (!isAllowedMediaUrl(candidate, policy)) continue;
    const width = match[2] ? Number.parseInt(match[2], 10) : undefined;
    results.push({
      url: candidate,
      ...(width && Number.isFinite(width) && width > 0 ? { width } : {}),
    });
  }
  return results;
}

export function parseEmbedHtml(
  html: string,
  url: URL,
  policy: MediaHostPolicy = INSTAGRAM_MEDIA_HOSTS,
): ResolvedMedia | undefined {
  const $ = cheerio.load(html);
  const img = $('img.EmbeddedMediaImage').first();
  const srcsetCandidates = parseSrcsetCandidates(img.attr('srcset'), policy);
  const rawSrc = img.attr('src') ? decodeHtmlEntities(img.attr('src')!) : undefined;
  const directSrc = rawSrc && isAllowedMediaUrl(rawSrc, policy) ? rawSrc : undefined;

  const sortedByWidth = [...srcsetCandidates].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const best = sortedByWidth[0];
  const mediaUrl = best?.url ?? directSrc;
  if (!mediaUrl) return undefined;

  const thumb =
    sortedByWidth.find((entry) => (entry.width ?? 0) > 0 && (entry.width ?? 0) <= 1080)?.url ??
    sortedByWidth.at(-1)?.url ??
    mediaUrl;

  const authorRaw = nonEmpty($('.UsernameText').first().text());
  const author = authorRaw?.replace(/^@/, '');
  const authorUrl =
    author && /^[A-Za-z0-9._]{1,30}$/.test(author)
      ? `https://www.instagram.com/${author}/`
      : undefined;

  const captionNode = $('.Caption').first().clone();
  captionNode.find('.CaptionUsername, .CaptionComments, .CaptionCommentsExpand').remove();
  captionNode.find('br').replaceWith(' ');
  const caption = nonEmpty(decodeHtmlEntities(captionNode.text()).replace(/\s+/g, ' ').trim());

  const container = containerFor(mediaUrl, 'jpg');
  const width = best?.width;
  const shortcode = shortcodeFrom(url) ?? 'embed';
  const item: ResolvedItem = {
    sourceId: shortcode,
    index: 0,
    kind: 'image',
    title: caption ? truncate(caption, 120) : 'Image 1',
    thumbnailUrl: thumb,
    ...(width ? { width } : {}),
    container,
    plans: ensureRecommendations([
      {
        kind: 'image',
        container,
        label: 'Original',
        detail: [container.toUpperCase(), width ? `${width}w` : undefined]
          .filter(Boolean)
          .join(' · '),
        ...(width ? { width } : {}),
        requiresConversion: false,
        recommended: true,
        fetch: { via: 'direct', url: mediaUrl },
      },
    ]),
  };

  return {
    provider: 'instagram',
    providerLabel: 'Instagram',
    url: url.toString(),
    type: 'single',
    title: caption ? truncate(caption, 200) : `Post by ${author ?? 'an Instagram account'}`,
    ...(author ? { author } : {}),
    ...(authorUrl ? { authorUrl } : {}),
    thumbnailUrl: thumb,
    items: [item],
    metadata: { source: 'embed', degraded: 'cover-image', items: '1' },
  };
}

export interface ImportedPost {
  readonly url: string;
  readonly title: string;
  readonly author?: string;
  readonly entries: readonly ImportedEntry[];
}

export function mediaFromImport(post: ImportedPost): ResolvedMedia {
  const items = post.entries.map((entry, index) => itemFromEntry(entry, index));
  return {
    provider: 'instagram',
    providerLabel: 'Instagram',
    url: post.url,
    type: items.length > 1 ? 'collection' : 'single',
    title: post.title,
    ...(post.author ? { author: post.author } : {}),
    items,
    metadata: { items: String(items.length), source: 'visitor-browser' },
  };
}

export interface MediaHostPolicy {
  readonly hosts: readonly string[];
  readonly requireHttps: boolean;
}

export const INSTAGRAM_MEDIA_HOSTS: MediaHostPolicy = {
  hosts: ['cdninstagram.com', 'fbcdn.net'],
  requireHttps: true,
};

export function isAllowedMediaUrl(value: string | URL, policy: MediaHostPolicy): boolean {
  let url: URL;
  try {
    url = typeof value === 'string' ? new URL(value) : value;
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (policy.requireHttps) {
    if (url.protocol !== 'https:' || url.port !== '') return false;
  } else if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return false;
  }
  return hostMatchesAny(url.hostname, policy.hosts);
}

export function assertCdnHosts(urls: readonly string[], policy: MediaHostPolicy): void {
  const refused = urls.findIndex((url) => !isAllowedMediaUrl(url, policy));
  if (refused === -1) return;
  throw seraError('BLOCKED_ADDRESS', {
    message: 'That post pointed at media somewhere other than Instagram.',
    hint: 'Send the post again from instagram.com.',
    detail: `import: url ${refused} is not on the media hosts`,
  });
}

export function cdnExpiry(url: string): number | undefined {
  let oe: string | null;
  try {
    oe = new URL(url).searchParams.get('oe');
  } catch {
    return undefined;
  }
  return oe && /^[0-9a-f]{1,12}$/i.test(oe) ? Number.parseInt(oe, 16) : undefined;
}

export function importExpired(detail: string): SeraError {
  return seraError('EXPIRED', {
    message: 'The links Instagram gave your browser for this post have expired.',
    hint: 'Open the post on Instagram again and send it to SERA again.',
    detail,
  });
}

export function importRefused(detail: string): SeraError {
  return seraError('EXPIRED', {
    message: 'Instagram refused the links your browser sent for this post.',
    hint: 'They have most likely expired. Open the post on Instagram again and send it to SERA again.',
    detail,
  });
}

const IMPORT_CONTAINERS: ReadonlySet<string> = new Set(['jpg', 'png', 'webp', 'avif', 'mp4']);

export function isImportedEntries(value: unknown): value is readonly ImportedEntry[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_IMPORTED_ITEMS &&
    value.every(isImportedEntry)
  );
}

function isImportedEntry(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.s === 'string' &&
    (entry.kind === 'image' || entry.kind === 'video') &&
    typeof entry.url === 'string' &&
    typeof entry.container === 'string' &&
    IMPORT_CONTAINERS.has(entry.container) &&
    [entry.w, entry.h, entry.d].every(
      (field) =>
        field === undefined || (typeof field === 'number' && Number.isFinite(field) && field >= 0),
    )
  );
}
