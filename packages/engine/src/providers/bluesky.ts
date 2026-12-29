import type { ProviderCapabilities } from '@sera/contracts/types';
import { SeraError, seraError } from '../errors.js';
import { ensureRecommendations } from '../normalize/plans.js';
import { isSafeProviderMediaUrl, normalizeContainer } from './direct.js';
import { urlExtension } from '../security/url.js';
import { TtlCache } from '../util/cache.js';
import { nonEmpty, truncate } from '../util/format.js';
import type { DownloadPlan, ProviderContext, ResolvedItem, ResolvedMedia } from './types.js';
import { YtdlpProvider } from './ytdlp-base.js';
import { declare } from './capabilities.js';

export class BlueskyProvider extends YtdlpProvider {
  readonly id = 'bluesky';
  readonly label = 'Bluesky';
  readonly hosts = ['bsky.app', 'bsky.social'];
  override readonly priority = 30;
  private readonly handleCache = new TtlCache<string>(500, 15 * 60_000);

  override readonly capabilities: ProviderCapabilities = declare({
    image: true,
    carousel: true,
  });

  override canHandle(url: URL, host: string): boolean {
    return super.canHandle(url, host) && url.pathname.includes('/post/');
  }

  protected override wantsPlaylist(): boolean {
    return true;
  }

  override async resolve(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    const images = await this.tryResolveImages(url, context);
    if (images) return images;
    return this.runExtractor(url, context);
  }

  private async tryResolveImages(
    url: URL,
    context: ProviderContext,
  ): Promise<ResolvedMedia | undefined> {
    const parts = url.pathname.split('/').filter(Boolean);
    const actor = parts[1];
    const rkey = parts[3];
    if (!actor || !rkey || parts[0] !== 'profile' || parts[2] !== 'post') return undefined;

    let post: BlueskyPost;
    try {
      const did = actor.startsWith('did:') ? actor : await this.resolveHandle(actor, context);
      post = await this.readPost(did, rkey, context);
    } catch (error) {
      if (
        error instanceof SeraError &&
        (error.code === 'CANCELLED' || error.code === 'TIMEOUT' || error.code === 'BLOCKED_ADDRESS')
      ) {
        throw error;
      }
      return undefined;
    }

    const images = imagesIn(post, context);
    const video = videoIn(post, context);
    if (!images.length && !video) return undefined;

    const author = nonEmpty(post.author?.displayName) ?? post.author?.handle;
    const text = typeof post.record?.text === 'string' ? post.record.text.trim() : '';
    const title = text ? truncate(text, 200) : `Post by ${author ?? 'Bluesky user'}`;

    if (video && !images.length) {
      const width = video.aspectRatio?.width;
      const height = video.aspectRatio?.height;
      const thumb = isSafeProviderMediaUrl(video.thumbnail, context) ? video.thumbnail : undefined;
      const plans: DownloadPlan[] = [
        {
          kind: 'video',
          container: 'mp4',
          label: height ? `${height}p` : 'Best',
          detail: ['MP4', width && height ? `${width} × ${height}` : undefined]
            .filter(Boolean)
            .join(' · '),
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          requiresConversion: false,
          recommended: true,
          fetch: {
            via: 'ytdlp',
            target: video.playlist,
            selector: 'bestvideo+bestaudio/best',
            merge: 'mp4',
          },
        },
        {
          kind: 'audio',
          container: 'mp3',
          label: 'MP3',
          detail: '320 kbps · extracted',
          audioBitrateKbps: 320,
          requiresConversion: true,
          recommended: true,
          fetch: {
            via: 'ytdlp',
            target: video.playlist,
            selector: 'bestaudio/best',
            audio: { format: 'mp3', quality: '320K' },
          },
        },
      ];
      return {
        provider: this.id,
        providerLabel: this.label,
        url: url.toString(),
        type: 'single',
        title,
        ...(text ? { description: truncate(text, 500) } : {}),
        ...(author ? { author } : {}),
        ...(thumb ? { thumbnailUrl: thumb } : {}),
        items: [
          {
            sourceId: video.cid ?? rkey,
            index: 0,
            kind: 'video',
            title,
            ...(thumb ? { thumbnailUrl: thumb } : {}),
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
            container: 'mp4',
            plans: ensureRecommendations(plans),
          },
        ],
      };
    }

    const items: ResolvedItem[] = images
      .slice(0, context.config.maxItemsPerJob)
      .map((image, index) => {
        let pathExt: string;
        try {
          pathExt = urlExtension(new URL(image.fullsize)) ?? '';
        } catch {
          pathExt = '';
        }
        const suffixExt = /@([a-z0-9]+)(?:[?#]|$)/i.exec(image.fullsize)?.[1] ?? '';
        const detected = normalizeContainer('', suffixExt || pathExt || 'jpg');
        const container = detected === 'bin' ? 'jpg' : detected;
        const plans: DownloadPlan[] = [
          {
            kind: 'image',
            container,
            label: 'Original',
            detail: [
              container.toUpperCase(),
              image.aspectRatio
                ? `${image.aspectRatio.width} × ${image.aspectRatio.height}`
                : undefined,
            ]
              .filter(Boolean)
              .join(' · '),
            ...(image.aspectRatio?.width ? { width: image.aspectRatio.width } : {}),
            ...(image.aspectRatio?.height ? { height: image.aspectRatio.height } : {}),
            requiresConversion: false,
            recommended: true,
            fetch: { via: 'direct', url: image.fullsize },
          },
        ];

        const thumb = isSafeProviderMediaUrl(image.thumb, context) ? image.thumb : image.fullsize;
        return {
          sourceId: image.fullsize.split('/').pop() ?? String(index),
          index,
          kind: 'image' as const,
          title: image.alt?.trim() ? truncate(image.alt.trim(), 120) : `Image ${index + 1}`,
          thumbnailUrl: thumb,
          ...(image.aspectRatio?.width ? { width: image.aspectRatio.width } : {}),
          ...(image.aspectRatio?.height ? { height: image.aspectRatio.height } : {}),
          container,
          plans: ensureRecommendations(plans),
        };
      });

    return {
      provider: this.id,
      providerLabel: this.label,
      url: url.toString(),
      type: items.length > 1 ? 'collection' : 'single',
      title,
      ...(text ? { description: truncate(text, 500) } : {}),
      ...(author ? { author } : {}),
      ...(items[0]?.thumbnailUrl ? { thumbnailUrl: items[0].thumbnailUrl } : {}),
      items,
      metadata: { images: String(images.length) },
    };
  }

  private async resolveHandle(handle: string, context: ProviderContext): Promise<string> {
    const key = handle.toLowerCase();
    const cached = this.handleCache.get(key);
    if (cached) return cached;
    const endpoint = new URL('https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle');
    endpoint.searchParams.set('handle', handle);
    const { body } = await context.fetchText(endpoint, 64 * 1024);
    const did = (JSON.parse(body) as { did?: unknown }).did;
    if (typeof did !== 'string' || !did.startsWith('did:')) {
      throw seraError('MEDIA_UNAVAILABLE', { detail: 'bluesky: handle did not resolve' });
    }
    this.handleCache.set(key, did);
    return did;
  }

  private async readPost(
    did: string,
    rkey: string,
    context: ProviderContext,
  ): Promise<BlueskyPost> {
    const endpoint = new URL('https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread');
    endpoint.searchParams.set('uri', `at://${did}/app.bsky.feed.post/${rkey}`);
    endpoint.searchParams.set('depth', '0');
    endpoint.searchParams.set('parentHeight', '0');
    const { body } = await context.fetchText(endpoint, 512 * 1024);
    const post = (JSON.parse(body) as { thread?: { post?: BlueskyPost } }).thread?.post;
    if (!post) throw seraError('MEDIA_UNAVAILABLE', { detail: 'bluesky: no post in thread' });
    return post;
  }
}

interface BlueskyImage {
  readonly fullsize: string;
  readonly thumb?: string;
  readonly alt?: string;
  readonly aspectRatio?: { readonly width?: number; readonly height?: number };
}

interface BlueskyVideo {
  readonly cid?: string;
  readonly playlist: string;
  readonly thumbnail?: string;
  readonly aspectRatio?: { readonly width?: number; readonly height?: number };
}

interface BlueskyEmbed {
  readonly $type?: string;
  readonly cid?: string;
  readonly playlist?: string;
  readonly thumbnail?: string;
  readonly aspectRatio?: { readonly width?: number; readonly height?: number };
  readonly images?: readonly BlueskyImage[];
  readonly media?: {
    readonly $type?: string;
    readonly cid?: string;
    readonly playlist?: string;
    readonly thumbnail?: string;
    readonly aspectRatio?: { readonly width?: number; readonly height?: number };
    readonly images?: readonly BlueskyImage[];
  };
}

interface BlueskyPost {
  readonly author?: { readonly handle?: string; readonly displayName?: string };
  readonly record?: { readonly text?: unknown };
  readonly embed?: BlueskyEmbed;
}

function videoIn(post: BlueskyPost, context: ProviderContext): BlueskyVideo | undefined {
  const candidates = [post.embed, post.embed?.media];
  for (const candidate of candidates) {
    if (!candidate?.playlist) continue;
    if (!isSafeProviderMediaUrl(candidate.playlist, context)) continue;
    return {
      ...(candidate.cid ? { cid: candidate.cid } : {}),
      playlist: candidate.playlist,
      ...(candidate.thumbnail ? { thumbnail: candidate.thumbnail } : {}),
      ...(candidate.aspectRatio ? { aspectRatio: candidate.aspectRatio } : {}),
    };
  }
  return undefined;
}

function imagesIn(post: BlueskyPost, context: ProviderContext): readonly BlueskyImage[] {
  const candidates = post.embed?.images ?? post.embed?.media?.images ?? [];
  return candidates.filter((image): image is BlueskyImage =>
    isSafeProviderMediaUrl(image?.fullsize, context),
  );
}
