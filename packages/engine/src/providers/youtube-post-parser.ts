import { hostMatchesAny } from '../security/url.js';
import { nonEmpty } from '../util/format.js';

const MAX_WALK_DEPTH = 48;
const MAX_SHARED_DEPTH = 4;

const YOUTUBE_POST_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const YOUTUBE_MEDIA_HOSTS = ['ggpht.com', 'googleusercontent.com', 'ytimg.com'] as const;
const GOOGLE_IMAGE_HOSTS = ['ggpht.com', 'googleusercontent.com'] as const;
const CHANNEL_PREFIX_SEGMENTS = new Set(['channel', 'c', 'user']);
const POST_TAB_SEGMENTS = new Set(['community', 'posts']);
const ANIMATED_WEBP_FLAG_RE = /(?:^|-)rwa(?:$|-)/i;

export type YoutubeCommunityTarget =
  | { readonly kind: 'post'; readonly postId: string }
  | { readonly kind: 'channel-posts'; readonly url: URL }
  | { readonly kind: 'invalid-post' };

export interface ParsedPostImage {
  readonly fullUrl: string;
  readonly fallbackUrl: string;
  readonly previewUrl: string;
  readonly animatedWebpUrl?: string;
  readonly isAnimatedHint: boolean;
  readonly label?: string;
  readonly width?: number;
  readonly height?: number;
}

export type YoutubePostAttachmentKind =
  | 'image'
  | 'carousel'
  | 'image-poll'
  | 'image-quiz'
  | 'video'
  | 'playlist'
  | 'poll'
  | 'quiz'
  | 'text'
  | 'shared';

export interface ParsedYoutubePost {
  readonly postId?: string;
  readonly author?: string;
  readonly authorUrl?: string;
  readonly text?: string;
  readonly sponsorsOnly: boolean;
  readonly attachmentKind: YoutubePostAttachmentKind;
  readonly images: readonly ParsedPostImage[];
  readonly videoId?: string;
  readonly playlistId?: string;
  readonly linkedVideoId?: string;
  readonly linkedPlaylistId?: string;
}

export interface ParsedCommunityPage {
  readonly posts: readonly ParsedYoutubePost[];
  readonly alerts: readonly string[];
  readonly channelTitle?: string;
  readonly channelUrl?: string;
}

interface ParsedImageUrls {
  readonly fullUrl: string;
  readonly fallbackUrl: string;
  readonly animatedWebpUrl?: string;
  readonly isAnimatedHint: boolean;
}

interface ThumbnailCandidate {
  readonly url: string;
  readonly width?: number;
  readonly height?: number;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function extractText(node: unknown): string | undefined {
  if (typeof node === 'string') return nonEmpty(node);
  const record = asRecord(node);
  if (!record) return undefined;
  const simple = asString(record.simpleText);
  if (simple) return nonEmpty(simple);
  const runs = asArray(record.runs);
  if (runs.length > 0) {
    const joined = runs
      .map((entry) => asString(asRecord(entry)?.text) ?? '')
      .join('')
      .trim();
    if (joined) return joined;
  }
  const content = asString(record.content);
  if (content) return nonEmpty(content);
  return undefined;
}

function isValidPostId(value: string | null | undefined): value is string {
  return Boolean(value && YOUTUBE_POST_ID_RE.test(value));
}

function isValidVideoId(value: string | null | undefined): value is string {
  return Boolean(value && YOUTUBE_VIDEO_ID_RE.test(value));
}

function isValidPlaylistId(value: string | null | undefined): value is string {
  return Boolean(value && YOUTUBE_PLAYLIST_ID_RE.test(value));
}

function isChannelTabSegments(segments: readonly string[]): boolean {
  if (segments.length < 2) return false;
  const last = segments.at(-1)?.toLowerCase() ?? '';
  if (!POST_TAB_SEGMENTS.has(last)) return false;
  if (segments.length === 2) {
    const first = segments[0]!;
    return first.startsWith('@') && first.length > 1;
  }
  if (segments.length === 3) {
    return CHANNEL_PREFIX_SEGMENTS.has(segments[0]!.toLowerCase()) && segments[1]!.length > 0;
  }
  return false;
}

export function parseYoutubeCommunityUrl(url: URL): YoutubeCommunityTarget | undefined {
  const segments = url.pathname.split('/').filter(Boolean);
  if (!segments.length) return undefined;

  const firstLower = segments[0]!.toLowerCase();
  if (firstLower === 'post') {
    const candidate = segments[1];
    if (isValidPostId(candidate)) {
      return { kind: 'post', postId: candidate };
    }
    return { kind: 'invalid-post' };
  }

  const lastLower = segments.at(-1)!.toLowerCase();
  if (POST_TAB_SEGMENTS.has(lastLower)) {
    const rawLb = url.searchParams.get('lb');
    if (rawLb !== null) {
      const lb = rawLb.trim();
      if (isValidPostId(lb)) {
        return { kind: 'post', postId: lb };
      }
      return { kind: 'invalid-post' };
    }
    if (isChannelTabSegments(segments)) {
      const canonical = new URL('https://www.youtube.com/');
      canonical.pathname = `/${segments.slice(0, -1).join('/')}/${lastLower}`;
      return { kind: 'channel-posts', url: canonical };
    }
  }

  return undefined;
}

export function normalizeYoutubeCommunityUrl(url: URL): URL | undefined {
  const target = parseYoutubeCommunityUrl(url);
  if (!target) return undefined;
  if (target.kind === 'post') {
    return new URL(`https://www.youtube.com/post/${target.postId}`);
  }
  if (target.kind === 'channel-posts') {
    return target.url;
  }
  return new URL('https://www.youtube.com/post');
}

function unescapeSingleQuotedJsString(raw: string): string {
  return raw.replace(
    /\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(['"\\nrtbfv]))/g,
    (
      match: string,
      hex: string | undefined,
      uni: string | undefined,
      esc: string | undefined,
    ): string => {
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      if (uni) return String.fromCharCode(Number.parseInt(uni, 16));
      if (!esc) return match;
      switch (esc) {
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case 'b':
          return '\b';
        case 'f':
          return '\f';
        case 'v':
          return '\v';
        case "'":
        case '"':
        case '\\':
          return esc;
        default:
          return match;
      }
    },
  );
}

function extractBalancedJsonObject(source: string, openBraceIndex: number): string | undefined {
  if (source[openBraceIndex] !== '{') return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBraceIndex, i + 1);
      }
    }
  }
  return undefined;
}

function extractSingleQuotedString(source: string, openQuoteIndex: number): string | undefined {
  if (source[openQuoteIndex] !== "'") return undefined;
  let escaped = false;
  for (let i = openQuoteIndex + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
    } else if (ch === "'") {
      return source.slice(openQuoteIndex + 1, i);
    }
  }
  return undefined;
}

export function extractYtInitialData(html: string): JsonRecord | undefined {
  const assignmentRe =
    /(?:var\s+ytInitialData|window\s*\[\s*["']ytInitialData["']\s*\]|ytInitialData)\s*=\s*/g;

  for (let match = assignmentRe.exec(html); match; match = assignmentRe.exec(html)) {
    let idx = match.index + match[0].length;
    while (idx < html.length && /\s/.test(html[idx]!)) idx += 1;
    const ch = html[idx];
    if (ch === '{') {
      const jsonText = extractBalancedJsonObject(html, idx);
      if (!jsonText) continue;
      try {
        const parsed = asRecord(JSON.parse(jsonText));
        if (parsed) return parsed;
      } catch {
        continue;
      }
    } else if (ch === "'") {
      const encoded = extractSingleQuotedString(html, idx);
      if (!encoded) continue;
      try {
        const parsed = asRecord(JSON.parse(unescapeSingleQuotedJsString(encoded)));
        if (parsed) return parsed;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export function parseGoogleImageUrl(raw: string): ParsedImageUrls | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    (parsed.port !== '' && parsed.port !== '443') ||
    !hostMatchesAny(parsed.hostname.toLowerCase(), YOUTUBE_MEDIA_HOSTS)
  ) {
    return undefined;
  }

  const fallbackUrl = parsed.toString();
  if (!hostMatchesAny(parsed.hostname.toLowerCase(), GOOGLE_IMAGE_HOSTS)) {
    return { fullUrl: fallbackUrl, fallbackUrl, isAnimatedHint: false };
  }

  const slashIdx = parsed.pathname.lastIndexOf('/');
  const eqIdx = parsed.pathname.indexOf('=', slashIdx + 1);
  if (eqIdx <= slashIdx + 1) {
    return { fullUrl: fallbackUrl, fallbackUrl, isAnimatedHint: false };
  }

  const params = parsed.pathname.slice(eqIdx + 1);
  const basePath = parsed.pathname.slice(0, eqIdx);
  const isAnimatedHint = ANIMATED_WEBP_FLAG_RE.test(params);
  const fullUrl = `${parsed.origin}${basePath}=s0`;
  const animatedWebpUrl = `${parsed.origin}${basePath}=s0-rwa`;

  return {
    fullUrl,
    fallbackUrl,
    animatedWebpUrl,
    isAnimatedHint,
  };
}

function readThumbnailCandidates(container: unknown): ThumbnailCandidate[] {
  const record = asRecord(container);
  if (!record) return [];
  const rawList = asArray(record.thumbnails ?? record.sources);
  const out: ThumbnailCandidate[] = [];
  for (const entry of rawList) {
    const item = asRecord(entry);
    const url = asString(item?.url);
    if (!url) continue;
    const width = asPositiveInt(item?.width);
    const height = asPositiveInt(item?.height);
    out.push({
      url,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });
  }
  return out;
}

function pickPreviewThumbnail(candidates: readonly ThumbnailCandidate[]): string | undefined {
  if (!candidates.length) return undefined;
  const sorted = [...candidates].sort(
    (a, b) => (a.width ?? 0) * (a.height ?? 0) - (b.width ?? 0) * (b.height ?? 0),
  );
  const medium = sorted.find((c) => (c.width ?? 0) >= 400 && (c.width ?? 0) <= 800);
  const picked = medium ?? sorted.find((c) => (c.width ?? 0) >= 288) ?? sorted.at(-1)!;
  return parseGoogleImageUrl(picked.url)?.fallbackUrl;
}

function buildParsedImage(imageNode: unknown, label?: string): ParsedPostImage | undefined {
  const candidates = readThumbnailCandidates(imageNode);
  if (!candidates.length) return undefined;

  let best = candidates[0]!;
  let bestArea = (best.width ?? 0) * (best.height ?? 0);
  for (const entry of candidates) {
    const area = (entry.width ?? 0) * (entry.height ?? 0);
    if (area >= bestArea) {
      best = entry;
      bestArea = area;
    }
  }

  const parsedUrls = parseGoogleImageUrl(best.url);
  if (!parsedUrls) return undefined;
  const previewUrl = pickPreviewThumbnail(candidates) ?? parsedUrls.fallbackUrl;

  return {
    fullUrl: parsedUrls.fullUrl,
    fallbackUrl: parsedUrls.fallbackUrl,
    previewUrl,
    ...(parsedUrls.animatedWebpUrl ? { animatedWebpUrl: parsedUrls.animatedWebpUrl } : {}),
    isAnimatedHint: parsedUrls.isAnimatedHint,
    ...(label ? { label } : {}),
    ...(best.width ? { width: best.width } : {}),
    ...(best.height ? { height: best.height } : {}),
  };
}

function extractAuthorUrl(post: JsonRecord): string | undefined {
  const endpoint = asRecord(post.authorEndpoint);
  const browse = asRecord(endpoint?.browseEndpoint);
  const cmd = asRecord(asRecord(endpoint?.commandMetadata)?.webCommandMetadata);
  const relative = asString(browse?.canonicalBaseUrl) ?? asString(cmd?.url);
  if (relative && relative.startsWith('/') && !relative.startsWith('//')) {
    return `https://www.youtube.com${relative}`;
  }
  const authorRuns = asArray(asRecord(post.authorText)?.runs);
  for (const run of authorRuns) {
    const nav = asRecord(asRecord(run)?.navigationEndpoint);
    const navBrowse = asRecord(nav?.browseEndpoint);
    const navCmd = asRecord(asRecord(nav?.commandMetadata)?.webCommandMetadata);
    const rel = asString(navBrowse?.canonicalBaseUrl) ?? asString(navCmd?.url);
    if (rel && rel.startsWith('/') && !rel.startsWith('//')) {
      return `https://www.youtube.com${rel}`;
    }
  }
  return undefined;
}

function unwrapYoutubeRedirect(raw: string): string {
  try {
    const parsed = new URL(raw, 'https://www.youtube.com');
    if (
      hostMatchesAny(parsed.hostname.toLowerCase(), ['youtube.com']) &&
      parsed.pathname === '/redirect'
    ) {
      const target = parsed.searchParams.get('q');
      if (target) return target;
    }
  } catch {
    return raw;
  }
  return raw;
}

function extractYoutubeLinkTarget(rawUrl: string): { videoId?: string; playlistId?: string } {
  const unwrapped = unwrapYoutubeRedirect(rawUrl.trim());
  let parsed: URL;
  try {
    parsed = new URL(unwrapped, 'https://www.youtube.com');
  } catch {
    return {};
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const id = parsed.pathname.split('/').find(Boolean);
    if (isValidVideoId(id)) return { videoId: id };
    return {};
  }
  if (!hostMatchesAny(host, ['youtube.com', 'youtube-nocookie.com', 'music.youtube.com'])) {
    return {};
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  const first = segments[0]?.toLowerCase();
  if (first === 'watch') {
    const v = parsed.searchParams.get('v');
    if (isValidVideoId(v)) return { videoId: v };
  }
  if (first && ['shorts', 'live', 'embed', 'v'].includes(first) && isValidVideoId(segments[1])) {
    return { videoId: segments[1]! };
  }
  if (first === 'playlist') {
    const list = parsed.searchParams.get('list');
    if (isValidPlaylistId(list)) return { playlistId: list };
  }
  return {};
}

function extractLinksFromTextNode(node: unknown): { videoId?: string; playlistId?: string } {
  const record = asRecord(node);
  if (!record) return {};
  let videoId: string | undefined;
  let playlistId: string | undefined;

  for (const rawRun of asArray(record.runs)) {
    const run = asRecord(rawRun);
    if (!run) continue;
    const nav = asRecord(run.navigationEndpoint);
    if (nav) {
      const watchId = asString(asRecord(nav.watchEndpoint)?.videoId);
      if (!videoId && isValidVideoId(watchId)) videoId = watchId;

      const reelId = asString(asRecord(nav.reelWatchEndpoint)?.videoId);
      if (!videoId && isValidVideoId(reelId)) videoId = reelId;

      const watchList = asString(asRecord(nav.watchEndpoint)?.playlistId);
      if (!playlistId && isValidPlaylistId(watchList)) playlistId = watchList;

      const browseId = asString(asRecord(nav.browseEndpoint)?.browseId);
      if (!playlistId && browseId?.startsWith('VL')) {
        const stripped = browseId.slice(2);
        if (isValidPlaylistId(stripped)) playlistId = stripped;
      }

      const urlEndpoint = asString(asRecord(nav.urlEndpoint)?.url);
      if (urlEndpoint) {
        const found = extractYoutubeLinkTarget(urlEndpoint);
        if (!videoId && found.videoId) videoId = found.videoId;
        if (!playlistId && found.playlistId) playlistId = found.playlistId;
      }

      const cmdUrl = asString(asRecord(asRecord(nav.commandMetadata)?.webCommandMetadata)?.url);
      if (cmdUrl) {
        const found = extractYoutubeLinkTarget(cmdUrl);
        if (!videoId && found.videoId) videoId = found.videoId;
        if (!playlistId && found.playlistId) playlistId = found.playlistId;
      }
    }

    const text = asString(run.text);
    if (text && /youtu\.?be/i.test(text)) {
      const match = /https?:\/\/[^\s<>"']+/i.exec(text);
      if (match) {
        const found = extractYoutubeLinkTarget(match[0]);
        if (!videoId && found.videoId) videoId = found.videoId;
        if (!playlistId && found.playlistId) playlistId = found.playlistId;
      }
    }
  }

  return {
    ...(videoId ? { videoId } : {}),
    ...(playlistId ? { playlistId } : {}),
  };
}

function extractVideoFromAttachment(
  attachment: JsonRecord,
): { videoId: string; title?: string } | undefined {
  const videoCandidates = [
    asRecord(attachment.videoRenderer),
    asRecord(attachment.reelItemRenderer),
    asRecord(attachment.videoWithContextRenderer),
    asRecord(attachment.compactVideoRenderer),
  ];

  for (const renderer of videoCandidates) {
    if (!renderer) continue;
    const directId = asString(renderer.videoId);
    const nav = asRecord(renderer.navigationEndpoint);
    const navId =
      asString(asRecord(nav?.watchEndpoint)?.videoId) ??
      asString(asRecord(nav?.reelWatchEndpoint)?.videoId);
    const id = directId ?? navId;
    if (isValidVideoId(id)) {
      const title = extractText(renderer.title) ?? extractText(renderer.headline);
      return { videoId: id, ...(title ? { title } : {}) };
    }
  }

  const shortsLockup = asRecord(attachment.shortsLockupViewModel);
  if (shortsLockup) {
    const onTap = asRecord(shortsLockup.onTap);
    const inner = asRecord(onTap?.innertubeCommand);
    const reelId = asString(asRecord(inner?.reelWatchEndpoint)?.videoId);
    const watchId = asString(asRecord(inner?.watchEndpoint)?.videoId);
    const entityId = asString(shortsLockup.entityId)?.replace(/^shorts-shelf-item-/, '');
    const id = reelId ?? watchId ?? entityId;
    if (isValidVideoId(id)) {
      const title =
        extractText(asRecord(shortsLockup.overlayMetadata)?.primaryText) ??
        asString(shortsLockup.accessibilityText);
      return { videoId: id, ...(title ? { title } : {}) };
    }
  }

  const lockup = asRecord(attachment.lockupViewModel);
  if (lockup) {
    const contentType = asString(lockup.contentType);
    if (contentType !== 'LOCKUP_CONTENT_TYPE_PLAYLIST') {
      const contentId = asString(lockup.contentId);
      const onTap = asRecord(asRecord(asRecord(lockup.rendererContext)?.commandContext)?.onTap);
      const inner = asRecord(onTap?.innertubeCommand);
      const navId =
        asString(asRecord(inner?.watchEndpoint)?.videoId) ??
        asString(asRecord(inner?.reelWatchEndpoint)?.videoId);
      const id = navId ?? contentId;
      if (isValidVideoId(id)) {
        const title = extractText(
          asRecord(asRecord(lockup.metadata)?.lockupMetadataViewModel)?.title,
        );
        return { videoId: id, ...(title ? { title } : {}) };
      }
    }
  }

  return undefined;
}

function extractPlaylistFromAttachment(
  attachment: JsonRecord,
): { playlistId: string; title?: string } | undefined {
  const playlistRenderer = asRecord(attachment.playlistRenderer);
  if (playlistRenderer) {
    const directId = asString(playlistRenderer.playlistId);
    const nav = asRecord(playlistRenderer.navigationEndpoint);
    const watchList = asString(asRecord(nav?.watchEndpoint)?.playlistId);
    const browseId = asString(asRecord(nav?.browseEndpoint)?.browseId);
    const browseList = browseId?.startsWith('VL') ? browseId.slice(2) : undefined;
    const id = directId ?? watchList ?? browseList;
    if (isValidPlaylistId(id)) {
      const title = extractText(playlistRenderer.title);
      return { playlistId: id, ...(title ? { title } : {}) };
    }
  }

  const lockup = asRecord(attachment.lockupViewModel);
  if (lockup) {
    const contentType = asString(lockup.contentType);
    const onTap = asRecord(asRecord(asRecord(lockup.rendererContext)?.commandContext)?.onTap);
    const inner = asRecord(onTap?.innertubeCommand);
    const watchList = asString(asRecord(inner?.watchEndpoint)?.playlistId);
    const browseId = asString(asRecord(inner?.browseEndpoint)?.browseId);
    const browseList = browseId?.startsWith('VL') ? browseId.slice(2) : undefined;
    const contentId =
      contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' ? asString(lockup.contentId) : undefined;
    const id = watchList ?? browseList ?? contentId;
    if (isValidPlaylistId(id)) {
      const title = extractText(
        asRecord(asRecord(lockup.metadata)?.lockupMetadataViewModel)?.title,
      );
      return { playlistId: id, ...(title ? { title } : {}) };
    }
  }

  return undefined;
}

function parseBackstagePost(
  post: JsonRecord,
  fallbackMeta?: { author?: string; authorUrl?: string; text?: string; postId?: string },
): ParsedYoutubePost {
  const postId = asString(post.postId) ?? fallbackMeta?.postId;
  const author = extractText(post.authorText) ?? fallbackMeta?.author;
  const authorUrl = extractAuthorUrl(post) ?? fallbackMeta?.authorUrl;
  const text = extractText(post.contentText) ?? fallbackMeta?.text;
  const sponsorsOnly = Boolean(post.sponsorsOnlyBadge);
  const attachment = asRecord(post.backstageAttachment);

  const images: ParsedPostImage[] = [];
  let attachmentKind: YoutubePostAttachmentKind = 'text';
  let videoId: string | undefined;
  let playlistId: string | undefined;

  if (attachment) {
    const multiImage = asRecord(attachment.postMultiImageRenderer);
    if (multiImage) {
      const entries = asArray(multiImage.images ?? multiImage.items);
      for (const entry of entries) {
        const entryRecord = asRecord(entry);
        const imageRenderer = asRecord(entryRecord?.backstageImageRenderer) ?? entryRecord;
        const parsed = buildParsedImage(imageRenderer?.image);
        if (parsed) images.push(parsed);
      }
      if (images.length > 0) {
        attachmentKind = images.length > 1 ? 'carousel' : 'image';
      }
    }

    const singleImage = asRecord(attachment.backstageImageRenderer);
    if (singleImage && images.length === 0) {
      const parsed = buildParsedImage(singleImage.image);
      if (parsed) {
        images.push(parsed);
        attachmentKind = 'image';
      }
    }

    const collectChoiceImages = (
      renderer: JsonRecord | undefined,
      withImagesKind: 'image-poll' | 'image-quiz',
      plainKind: 'poll' | 'quiz',
    ): void => {
      if (!renderer || images.length > 0) return;
      const choices = asArray(renderer.choices);
      for (const [idx, rawChoice] of choices.entries()) {
        const choice = asRecord(rawChoice);
        if (!choice?.image) continue;
        const choiceText = extractText(choice.text);
        const parsed = buildParsedImage(choice.image, choiceText ?? `Choice ${idx + 1}`);
        if (parsed) images.push(parsed);
      }
      attachmentKind = images.length > 0 ? withImagesKind : plainKind;
    };

    collectChoiceImages(asRecord(attachment.pollRenderer), 'image-poll', 'poll');
    collectChoiceImages(asRecord(attachment.quizRenderer), 'image-quiz', 'quiz');

    if (images.length === 0) {
      const video = extractVideoFromAttachment(attachment);
      if (video) {
        videoId = video.videoId;
        attachmentKind = 'video';
      }
    }

    if (images.length === 0 && !videoId) {
      const playlist = extractPlaylistFromAttachment(attachment);
      if (playlist) {
        playlistId = playlist.playlistId;
        attachmentKind = 'playlist';
      }
    }
  }

  const textLinks = extractLinksFromTextNode(post.contentText);

  return {
    ...(postId ? { postId } : {}),
    ...(author ? { author } : {}),
    ...(authorUrl ? { authorUrl } : {}),
    ...(text ? { text } : {}),
    sponsorsOnly,
    attachmentKind,
    images,
    ...(videoId ? { videoId } : {}),
    ...(playlistId ? { playlistId } : {}),
    ...(textLinks.videoId ? { linkedVideoId: textLinks.videoId } : {}),
    ...(textLinks.playlistId ? { linkedPlaylistId: textLinks.playlistId } : {}),
  };
}

function parseSharedPost(shared: JsonRecord, depth = 0): ParsedYoutubePost | undefined {
  if (depth > MAX_SHARED_DEPTH) return undefined;
  const outerPostId = asString(shared.postId);
  const outerAuthor = extractText(shared.displayName) ?? extractText(shared.authorText);
  const outerAuthorUrl = extractAuthorUrl(shared);
  const outerText = extractText(shared.content) ?? extractText(shared.contentText);
  const outerLinks = extractLinksFromTextNode(shared.content ?? shared.contentText);
  const original = asRecord(shared.originalPost);

  const fallbackMeta = {
    ...(outerPostId ? { postId: outerPostId } : {}),
    ...(outerAuthor ? { author: outerAuthor } : {}),
    ...(outerAuthorUrl ? { authorUrl: outerAuthorUrl } : {}),
    ...(outerText ? { text: outerText } : {}),
  };

  const innerBackstage = asRecord(original?.backstagePostRenderer);
  if (innerBackstage) {
    const parsed = parseBackstagePost(innerBackstage, fallbackMeta);
    return {
      ...parsed,
      ...(outerPostId ? { postId: outerPostId } : {}),
      ...(outerAuthor ? { author: outerAuthor } : {}),
      ...(outerAuthorUrl ? { authorUrl: outerAuthorUrl } : {}),
      ...(outerText && !parsed.text ? { text: outerText } : {}),
      ...(!parsed.linkedVideoId && outerLinks.videoId ? { linkedVideoId: outerLinks.videoId } : {}),
      ...(!parsed.linkedPlaylistId && outerLinks.playlistId
        ? { linkedPlaylistId: outerLinks.playlistId }
        : {}),
      attachmentKind: parsed.attachmentKind === 'text' ? 'shared' : parsed.attachmentKind,
    };
  }

  const innerShared = asRecord(original?.sharedPostRenderer);
  if (innerShared) {
    const nested = parseSharedPost(innerShared, depth + 1);
    if (nested) {
      return {
        ...nested,
        ...(outerPostId ? { postId: outerPostId } : {}),
        ...(outerAuthor ? { author: outerAuthor } : {}),
        ...(outerAuthorUrl ? { authorUrl: outerAuthorUrl } : {}),
        ...(outerText && !nested.text ? { text: outerText } : {}),
        ...(!nested.linkedVideoId && outerLinks.videoId
          ? { linkedVideoId: outerLinks.videoId }
          : {}),
        ...(!nested.linkedPlaylistId && outerLinks.playlistId
          ? { linkedPlaylistId: outerLinks.playlistId }
          : {}),
      };
    }
  }

  return {
    ...(outerPostId ? { postId: outerPostId } : {}),
    ...(outerAuthor ? { author: outerAuthor } : {}),
    ...(outerAuthorUrl ? { authorUrl: outerAuthorUrl } : {}),
    ...(outerText ? { text: outerText } : {}),
    sponsorsOnly: Boolean(shared.sponsorsOnlyBadge),
    attachmentKind: 'shared',
    images: [],
    ...(outerLinks.videoId ? { linkedVideoId: outerLinks.videoId } : {}),
    ...(outerLinks.playlistId ? { linkedPlaylistId: outerLinks.playlistId } : {}),
  };
}

export function extractCommunityPosts(data: unknown): ParsedCommunityPage {
  const posts: ParsedYoutubePost[] = [];
  const seenIds = new Set<string>();
  const alerts: string[] = [];
  let channelTitle: string | undefined;
  let channelUrl: string | undefined;

  const root = asRecord(data);
  const channelMeta = asRecord(asRecord(root?.metadata)?.channelMetadataRenderer);
  if (channelMeta) {
    channelTitle = asString(channelMeta.title);
    const rawChannelUrl = asString(channelMeta.channelUrl);
    if (rawChannelUrl) {
      try {
        const parsedChannelUrl = new URL(rawChannelUrl);
        if (
          parsedChannelUrl.protocol === 'https:' &&
          hostMatchesAny(parsedChannelUrl.hostname.toLowerCase(), ['youtube.com'])
        ) {
          channelUrl = parsedChannelUrl.toString();
        }
      } catch {
        channelUrl = undefined;
      }
    }
  }

  const pushPost = (parsed: ParsedYoutubePost | undefined): void => {
    if (!parsed) return;
    if (parsed.postId) {
      if (seenIds.has(parsed.postId)) return;
      seenIds.add(parsed.postId);
    }
    posts.push(parsed);
  };

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const record = node as JsonRecord;
    const thread = asRecord(record.backstagePostThreadRenderer);
    if (thread) {
      const postBox = asRecord(thread.post);
      const shared = asRecord(postBox?.sharedPostRenderer);
      if (shared) {
        pushPost(parseSharedPost(shared));
      } else {
        const backstage = asRecord(postBox?.backstagePostRenderer);
        if (backstage) pushPost(parseBackstagePost(backstage));
      }
      return;
    }

    const shared = asRecord(record.sharedPostRenderer);
    if (shared) {
      pushPost(parseSharedPost(shared));
      return;
    }

    const backstage = asRecord(record.backstagePostRenderer);
    if (backstage) {
      pushPost(parseBackstagePost(backstage));
      return;
    }

    const alert = asRecord(record.alertRenderer) ?? asRecord(record.alertWithButtonRenderer);
    if (alert) {
      const text = extractText(alert.text);
      if (text) alerts.push(text);
    }

    for (const value of Object.values(record)) {
      walk(value, depth + 1);
    }
  };

  const tabs = asRecord(asRecord(root?.contents)?.twoColumnBrowseResultsRenderer)?.tabs;
  if (tabs) {
    walk(tabs, 0);
  }
  if (!posts.length) {
    walk(data, 0);
  }

  return {
    posts,
    alerts,
    ...(channelTitle ? { channelTitle } : {}),
    ...(channelUrl ? { channelUrl } : {}),
  };
}
