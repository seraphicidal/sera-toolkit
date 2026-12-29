import type { ContainerFormat, MediaInfoType } from '@sera/contracts/types';
import { SeraError, seraError } from '../errors.js';
import { ensureRecommendations } from '../normalize/plans.js';
import { urlExtension } from '../security/url.js';
import { formatBytes, truncate } from '../util/format.js';
import { isSafeProviderMediaUrl, normalizeContainer } from './direct.js';
import type { DownloadPlan, ProviderContext, ResolvedItem, ResolvedMedia } from './types.js';
import {
  extractCommunityPosts,
  extractYtInitialData,
  normalizeYoutubeCommunityUrl,
  parseGoogleImageUrl,
  parseYoutubeCommunityUrl,
  type ParsedCommunityPage,
  type ParsedPostImage,
  type ParsedYoutubePost,
  type YoutubeCommunityTarget,
  type YoutubePostAttachmentKind,
} from './youtube-post-parser.js';

export {
  extractCommunityPosts,
  extractYtInitialData,
  normalizeYoutubeCommunityUrl,
  parseGoogleImageUrl,
  parseYoutubeCommunityUrl,
  type ParsedCommunityPage,
  type ParsedPostImage,
  type YoutubeCommunityTarget,
  type YoutubePostAttachmentKind,
};

const YOUTUBE_POST_MAX_HTML_BYTES = 4 * 1024 * 1024;
const HEAD_PROBE_CONCURRENCY = 10;
const HEAD_PROBE_TIMEOUT_MS = 1_200;

export const YOUTUBE_POST_HEADERS: Readonly<Record<string, string>> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
  cookie: 'SOCS=CAESHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg',
};

function classifyAlerts(alerts: readonly string[]): SeraError | undefined {
  if (!alerts.length) return undefined;
  const combined = alerts.join(' | ');
  const lower = combined.toLowerCase();
  if (
    lower.includes('members-only') ||
    lower.includes('members only') ||
    lower.includes('join this channel') ||
    lower.includes('sponsor')
  ) {
    return seraError('PRIVATE_CONTENT', {
      message: 'This YouTube post is only available to channel members.',
      detail: `youtube-post: ${combined}`,
    });
  }
  if (
    lower.includes('unavailable') ||
    lower.includes('deleted') ||
    lower.includes('removed') ||
    lower.includes('does not exist') ||
    lower.includes('not found')
  ) {
    return seraError('MEDIA_UNAVAILABLE', {
      message: 'This YouTube post is unavailable or has been deleted.',
      detail: `youtube-post: ${combined}`,
    });
  }
  return undefined;
}

function convertedGifVideoPlan(
  container: 'mp4' | 'webm',
  label: string,
  url: string,
): DownloadPlan {
  return {
    kind: 'video',
    container,
    label,
    detail: `Converted from GIF · ${container === 'mp4' ? 'H.264' : 'VP9'}`,
    requiresConversion: true,
    recommended: false,
    fetch: { via: 'direct', url },
    convert: { kind: 'video', container },
  };
}

function imageItemId(url: string, index: number, postId?: string): string {
  const safePostId = postId ? postId.slice(0, 64) : undefined;
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    const token = segment.split('=')[0]?.slice(0, 32);
    if (token) return safePostId ? `${safePostId}-${index}-${token}` : `${index}-${token}`;
  } catch {
    return safePostId ? `${safePostId}-${index}` : `post-item-${index}`;
  }
  return safePostId ? `${safePostId}-${index}` : `post-item-${index}`;
}

async function resolveImageCandidate(
  image: ParsedPostImage,
  index: number,
  context: ProviderContext,
  postId?: string,
  skipStaticHead = false,
): Promise<ResolvedItem | undefined> {
  const safeFull = isSafeProviderMediaUrl(image.fullUrl, context) ? image.fullUrl : undefined;
  const safeFallback = isSafeProviderMediaUrl(image.fallbackUrl, context)
    ? image.fallbackUrl
    : undefined;
  const primaryUrl = safeFull ?? safeFallback;
  if (!primaryUrl) return undefined;

  const safePreview = isSafeProviderMediaUrl(image.previewUrl, context)
    ? image.previewUrl
    : (safeFallback ?? primaryUrl);
  const safeAnimatedWebp =
    image.animatedWebpUrl && isSafeProviderMediaUrl(image.animatedWebpUrl, context)
      ? image.animatedWebpUrl
      : undefined;

  let downloadUrl = primaryUrl;
  let contentType = '';
  let filesizeBytes: number | undefined;

  const shouldProbe = !skipStaticHead || image.isAnimatedHint;
  if (shouldProbe) {
    const headOptions = {
      headers: { 'user-agent': YOUTUBE_POST_HEADERS['user-agent']! },
      timeoutMs: HEAD_PROBE_TIMEOUT_MS,
    };
    let primaryOk = false;
    try {
      const head = await context.head(new URL(primaryUrl), headOptions);
      if (head.status >= 200 && head.status < 300) {
        contentType = (head.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        filesizeBytes = head.contentLength;
        primaryOk = true;
      }
    } catch (error) {
      if (
        error instanceof SeraError &&
        (error.code === 'CANCELLED' || error.code === 'BLOCKED_ADDRESS')
      ) {
        throw error;
      }
    }
    if (!primaryOk && safeFallback && safeFallback !== primaryUrl) {
      downloadUrl = safeFallback;
      try {
        const fallbackHead = await context.head(new URL(safeFallback), headOptions);
        if (fallbackHead.status >= 200 && fallbackHead.status < 300) {
          contentType = (fallbackHead.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
          filesizeBytes = fallbackHead.contentLength;
        }
      } catch (error) {
        if (
          error instanceof SeraError &&
          (error.code === 'CANCELLED' || error.code === 'BLOCKED_ADDRESS')
        ) {
          throw error;
        }
      }
    }
  }

  let ext: string;
  try {
    ext = urlExtension(new URL(downloadUrl)) ?? '';
  } catch {
    ext = '';
  }

  const isRealGif = contentType === 'image/gif' || (!contentType && image.isAnimatedHint);
  const isAnimatedWebp = contentType === 'image/webp' && image.isAnimatedHint;

  if (isRealGif) {
    const plans: DownloadPlan[] = [
      {
        kind: 'gif',
        container: 'gif',
        label: 'Original',
        detail: ['GIF', filesizeBytes ? formatBytes(filesizeBytes) : 'animated']
          .filter(Boolean)
          .join(' · '),
        ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
        requiresConversion: false,
        recommended: true,
        fetch: { via: 'direct', url: downloadUrl },
      },
    ];
    if (safeAnimatedWebp && downloadUrl === safeFull) {
      plans.push({
        kind: 'gif',
        container: 'webp',
        label: 'Animated WebP',
        detail: 'WEBP · animated',
        requiresConversion: false,
        recommended: false,
        fetch: { via: 'direct', url: safeAnimatedWebp },
      });
    }
    plans.push(
      convertedGifVideoPlan('mp4', 'MP4', downloadUrl),
      convertedGifVideoPlan('webm', 'WebM', downloadUrl),
    );

    return {
      sourceId: imageItemId(downloadUrl, index, postId),
      index,
      kind: 'gif',
      title: image.label ? truncate(image.label, 120) : `GIF ${index + 1}`,
      thumbnailUrl: safePreview,
      ...(image.width !== undefined ? { width: image.width } : {}),
      ...(image.height !== undefined ? { height: image.height } : {}),
      ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
      container: 'gif',
      plans: ensureRecommendations(plans),
    };
  }

  if (isAnimatedWebp) {
    return {
      sourceId: imageItemId(downloadUrl, index, postId),
      index,
      kind: 'gif',
      title: image.label ? truncate(image.label, 120) : `Animation ${index + 1}`,
      thumbnailUrl: safePreview,
      ...(image.width !== undefined ? { width: image.width } : {}),
      ...(image.height !== undefined ? { height: image.height } : {}),
      ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
      container: 'webp',
      plans: ensureRecommendations([
        {
          kind: 'gif',
          container: 'webp',
          label: 'Original',
          detail: ['WEBP', filesizeBytes ? formatBytes(filesizeBytes) : 'animated']
            .filter(Boolean)
            .join(' · '),
          ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
          requiresConversion: false,
          recommended: true,
          fetch: { via: 'direct', url: downloadUrl },
        },
      ]),
    };
  }

  const detected = normalizeContainer(contentType, ext || 'jpg');
  const container: ContainerFormat = detected === 'bin' ? 'jpg' : detected;

  return {
    sourceId: imageItemId(downloadUrl, index, postId),
    index,
    kind: 'image',
    title: image.label ? truncate(image.label, 120) : `Image ${index + 1}`,
    thumbnailUrl: safePreview,
    ...(image.width !== undefined ? { width: image.width } : {}),
    ...(image.height !== undefined ? { height: image.height } : {}),
    ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
    container,
    plans: ensureRecommendations([
      {
        kind: 'image',
        container,
        label: 'Original',
        detail: [container.toUpperCase(), filesizeBytes ? formatBytes(filesizeBytes) : undefined]
          .filter(Boolean)
          .join(' · '),
        ...(filesizeBytes !== undefined ? { filesizeBytes } : {}),
        requiresConversion: false,
        recommended: true,
        fetch: { via: 'direct', url: downloadUrl },
      },
    ]),
  };
}

async function resolveImagesBounded(
  entries: readonly { readonly image: ParsedPostImage; readonly postId?: string }[],
  context: ProviderContext,
  skipStaticHead = false,
): Promise<ResolvedItem[]> {
  const results: (ResolvedItem | undefined)[] = new Array<ResolvedItem | undefined>(entries.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= entries.length) return;
      const entry = entries[idx]!;
      results[idx] = await resolveImageCandidate(
        entry.image,
        idx,
        context,
        entry.postId,
        skipStaticHead,
      );
    }
  };

  const concurrency = Math.min(HEAD_PROBE_CONCURRENCY, entries.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return results
    .filter((item): item is ResolvedItem => item !== undefined)
    .map((item, index) => ({ ...item, index }));
}

function attachExplicitYtdlpTarget(media: ResolvedMedia, fallbackTarget: string): ResolvedMedia {
  return {
    ...media,
    items: media.items.map((item) => ({
      ...item,
      plans: item.plans.map((plan) =>
        plan.fetch.via === 'ytdlp' && !plan.fetch.target
          ? { ...plan, fetch: { ...plan.fetch, target: fallbackTarget } }
          : plan,
      ),
    })),
  };
}

async function resolveSinglePost(
  url: URL,
  post: ParsedYoutubePost,
  context: ProviderContext,
  resolveYoutubeTarget: (targetUrl: URL, ctx: ProviderContext) => Promise<ResolvedMedia>,
): Promise<ResolvedMedia> {
  if (post.images.length > 0) {
    const capped = post.images
      .slice(0, context.config.maxItemsPerJob)
      .map((image) => ({ image, ...(post.postId ? { postId: post.postId } : {}) }));
    const items = await resolveImagesBounded(capped, context, capped.length > 1);
    if (!items.length) {
      throw seraError('MEDIA_UNAVAILABLE', {
        message: 'Could not read the media attached to this YouTube post.',
        detail: 'youtube-post: no safe image candidates survived validation',
      });
    }
    const title = post.text
      ? truncate(post.text, 200)
      : post.author
        ? `Post by ${post.author}`
        : 'YouTube post';
    const type: MediaInfoType = items.length > 1 ? 'collection' : 'single';

    return {
      provider: 'youtube',
      providerLabel: 'YouTube',
      url: url.toString(),
      type,
      title,
      ...(post.text ? { description: truncate(post.text, 500) } : {}),
      ...(post.author ? { author: post.author } : {}),
      ...(post.authorUrl ? { authorUrl: post.authorUrl } : {}),
      ...(items[0]?.thumbnailUrl ? { thumbnailUrl: items[0].thumbnailUrl } : {}),
      items,
      metadata: {
        communityPost: true,
        ...(post.postId ? { postId: post.postId } : {}),
        postType: post.attachmentKind,
      },
    };
  }

  const delegateTarget = async (
    targetUrl: URL,
    postType: 'video' | 'linked-video' | 'playlist' | 'linked-playlist',
  ): Promise<ResolvedMedia> => {
    const resolved = attachExplicitYtdlpTarget(
      await resolveYoutubeTarget(targetUrl, context),
      targetUrl.toString(),
    );
    return {
      ...resolved,
      url: url.toString(),
      ...(post.text && !resolved.description ? { description: truncate(post.text, 500) } : {}),
      metadata: {
        ...resolved.metadata,
        communityPost: true,
        ...(post.postId ? { postId: post.postId } : {}),
        postType,
      },
    };
  };

  const videoId = post.videoId ?? post.linkedVideoId;
  if (videoId) {
    const watchUrl = new URL('https://www.youtube.com/watch');
    watchUrl.searchParams.set('v', videoId);
    return delegateTarget(watchUrl, post.videoId ? 'video' : 'linked-video');
  }

  const playlistId = post.playlistId ?? post.linkedPlaylistId;
  if (playlistId) {
    const playlistUrl = new URL('https://www.youtube.com/playlist');
    playlistUrl.searchParams.set('list', playlistId);
    return delegateTarget(playlistUrl, post.playlistId ? 'playlist' : 'linked-playlist');
  }

  if (post.sponsorsOnly) {
    throw seraError('PRIVATE_CONTENT', {
      message: 'This YouTube post is only available to channel members.',
      detail: `youtube-post: sponsors-only post ${post.postId ?? ''}`.trim(),
    });
  }

  throw seraError('MEDIA_UNAVAILABLE', {
    message: "This YouTube post doesn't contain any downloadable media.",
    detail: `youtube-post: ${post.attachmentKind} post has no downloadable media`,
  });
}

export async function resolveYoutubeCommunity(
  url: URL,
  target: YoutubeCommunityTarget,
  context: ProviderContext,
  resolveYoutubeTarget: (targetUrl: URL, ctx: ProviderContext) => Promise<ResolvedMedia>,
): Promise<ResolvedMedia> {
  if (target.kind === 'invalid-post') {
    throw seraError('INVALID_URL', {
      message: 'That YouTube post link is missing a post ID.',
      detail: `youtube-post: invalid post path ${url.pathname}`,
    });
  }

  if (context.allowDegraded) {
    throw seraError('MEDIA_UNAVAILABLE', {
      detail: 'youtube-post: no degraded fallback available',
    });
  }

  const fetchUrl =
    target.kind === 'post' ? new URL(`https://www.youtube.com/post/${target.postId}`) : target.url;

  const { body: html, url: finalUrl } = await context.fetchText(
    fetchUrl,
    YOUTUBE_POST_MAX_HTML_BYTES,
    { headers: YOUTUBE_POST_HEADERS, keepCookies: true },
  );

  if (finalUrl.toLowerCase().includes('consent.youtube.com')) {
    throw seraError('SOURCE_BLOCKED', {
      message: 'YouTube asked for consent before showing this post.',
      detail: `youtube-post: redirected to ${finalUrl}`,
    });
  }

  const data = extractYtInitialData(html);
  if (!data) {
    throw seraError('MEDIA_UNAVAILABLE', {
      message: 'Could not read this YouTube post.',
      detail: 'youtube-post: ytInitialData missing from page',
    });
  }

  const page = extractCommunityPosts(data);

  if (target.kind === 'post') {
    const matched = page.posts.find((post) => post.postId === target.postId) ?? page.posts[0];
    if (!matched) {
      const alertError = classifyAlerts(page.alerts);
      if (alertError) throw alertError;
      throw seraError('MEDIA_UNAVAILABLE', {
        message: 'This YouTube post is unavailable or has been deleted.',
        detail: `youtube-post: no post renderer found for ${target.postId}`,
      });
    }
    return resolveSinglePost(url, matched, context, resolveYoutubeTarget);
  }

  if (!page.posts.length) {
    const alertError = classifyAlerts(page.alerts);
    if (alertError) throw alertError;
    throw seraError('MEDIA_UNAVAILABLE', {
      message: 'This YouTube channel has no downloadable community posts.',
      detail: `youtube-post: no posts on ${fetchUrl.pathname}`,
    });
  }

  const maxItems = context.config.maxItemsPerJob;
  const imageEntries: { readonly image: ParsedPostImage; readonly postId?: string }[] = [];
  for (const post of page.posts) {
    if (imageEntries.length >= maxItems) break;
    const prefix = post.text ? truncate(post.text, 80) : undefined;
    for (const [idx, image] of post.images.entries()) {
      if (imageEntries.length >= maxItems) break;
      const label =
        image.label ??
        (prefix
          ? post.images.length > 1
            ? `${prefix} (${idx + 1}/${post.images.length})`
            : prefix
          : undefined);
      imageEntries.push({
        image: label ? { ...image, label } : image,
        ...(post.postId ? { postId: post.postId } : {}),
      });
    }
  }

  if (imageEntries.length > 0) {
    const items = await resolveImagesBounded(imageEntries, context, true);
    if (items.length > 0) {
      const author = page.channelTitle ?? page.posts[0]?.author;
      const authorUrl = page.channelUrl ?? page.posts[0]?.authorUrl;
      const title = author ? `${author} — Posts` : 'YouTube Posts';
      return {
        provider: 'youtube',
        providerLabel: 'YouTube',
        url: url.toString(),
        type: items.length > 1 ? 'collection' : 'single',
        title,
        ...(author ? { author } : {}),
        ...(authorUrl ? { authorUrl } : {}),
        ...(items[0]?.thumbnailUrl ? { thumbnailUrl: items[0].thumbnailUrl } : {}),
        items,
        metadata: {
          communityPost: true,
          postType: 'channel-posts',
        },
      };
    }
  }

  const videoOrPlaylistPost = page.posts.find((post) =>
    Boolean(post.videoId ?? post.playlistId ?? post.linkedVideoId ?? post.linkedPlaylistId),
  );
  if (videoOrPlaylistPost) {
    return resolveSinglePost(url, videoOrPlaylistPost, context, resolveYoutubeTarget);
  }

  if (page.posts.every((post) => post.sponsorsOnly)) {
    throw seraError('PRIVATE_CONTENT', {
      message: 'These YouTube posts are only available to channel members.',
      detail: 'youtube-post: all channel posts are sponsors-only',
    });
  }

  throw seraError('MEDIA_UNAVAILABLE', {
    message: "This channel's posts don't contain any downloadable media.",
    detail: 'youtube-post: channel posts tab has no downloadable media',
  });
}
