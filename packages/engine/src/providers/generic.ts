import type {
  ContainerFormat,
  MediaKind,
  ProviderCapabilities,
  SubtitleTrack,
} from '@sera/contracts/types';
import { declare } from './capabilities.js';
import { SeraError, seraError } from '../errors.js';
import { sniffPageMedia, type BrowserSniffResult } from '../extract/browser.js';
import { classifyEmbedUrl, resolveEmbeddedMedia, type DelegatedEmbed } from '../extract/embeds.js';
import { extractWithGalleryDl } from '../extract/gallerydl.js';
import {
  discoverMedia,
  type DiscoveredEmbed,
  type DiscoveredMedia,
  type PageMedia,
} from '../extract/html.js';
import {
  inspectManifest,
  type ManifestInspection,
  type ManifestVariant,
} from '../extract/manifests.js';
import { fitsInMp4, fitsInWebm } from '../normalize/formats.js';
import { ensureRecommendations } from '../normalize/plans.js';
import { isAllowed, parseRobots, type RobotsRules } from '../security/robots.js';
import {
  hostMatchesAny,
  MEDIA_EXTENSIONS,
  parseUserUrl,
  urlExtension,
  validateProviderUrl,
  type ProviderUrlValidationOptions,
} from '../security/url.js';
import { InFlightCoalescer } from '../util/coalesce.js';
import { codecLabel, formatBytes, qualityLabel, truncate } from '../util/format.js';
import { normalizeContainer } from './direct.js';
import {
  sanitizeFetchHeaders,
  type DownloadPlan,
  type FetchHeaders,
  type MediaProvider,
  type ProviderContext,
  type ResolvedItem,
  type ResolvedMedia,
} from './types.js';
import { YtdlpProvider } from './ytdlp-base.js';

const MAX_MANIFEST_INSPECTIONS = 5;
const MAX_DELEGATED_EMBEDS = 5;
const VALID_SUBTITLE_LANG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

interface PageMetadataHints {
  readonly title?: string;
  readonly description?: string;
  readonly siteName?: string;
  readonly author?: string;
  readonly thumbnail?: string;
}

class GenericYtdlpDelegate extends YtdlpProvider {
  readonly id = 'generic';
  readonly label = 'Web page';
  readonly hosts: readonly string[] = [];

  protected override useExtractors(): string {
    return 'default';
  }

  resolveWith(url: URL, context: ProviderContext, headers?: FetchHeaders): Promise<ResolvedMedia> {
    return this.runExtractor(url, context, headers);
  }
}

export class GenericProvider implements MediaProvider {
  readonly id = 'generic';
  readonly label = 'Web page';
  readonly hosts: readonly string[] = [];
  readonly priority = 1000;

  readonly capabilities: ProviderCapabilities = declare({
    image: true,
    audio: true,
    carousel: true,
    gallery: true,
  });

  private readonly delegate = new GenericYtdlpDelegate();

  canHandle(): boolean {
    return true;
  }

  async resolve(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    await assertRobotsAllows(url, context);

    if (hostMatchesAny(url.hostname, context.config.extraAllowedHosts)) {
      const resolved = await this.delegate.resolve(url, context);
      return sameOriginUrl(resolved, url);
    }

    const directExt = urlExtension(url);
    if (directExt === 'm3u8' || directExt === 'mpd') {
      const { item, inspection } = await buildManifestItem(url.toString(), context, 0, {
        fallbackExtension: directExt,
        rethrowNotFound: true,
        rethrowUnsupported: true,
      });
      return {
        provider: this.id,
        providerLabel: this.label,
        url: url.toString(),
        type: 'single',
        title: fallbackTitleFromUrl(url),
        ...(inspection?.duration !== undefined ? { duration: inspection.duration } : {}),
        items: [item],
        metadata: {
          discoveredFrom: 'manifest',
          manifestKind: inspection?.kind ?? (directExt === 'mpd' ? 'dash' : 'hls'),
        },
      };
    }

    let sawDrm = false;
    let triedDirectYtdlp = false;
    const urlClassification = classifyEmbedUrl(url);
    if (urlClassification.kind === 'ytdlp-host') {
      triedDirectYtdlp = true;
      const fastResolved = await this.tryYtdlp(url, context, {
        onDrm: () => {
          sawDrm = true;
        },
      });
      if (fastResolved) return sameOriginUrl(fastResolved, url);
    }

    let page: PageMedia | undefined;
    let finalUrl = url;
    let pageBlockedError: SeraError | undefined;
    try {
      const loaded = await this.readPage(url, context, true);
      page = loaded.page;
      finalUrl = loaded.finalUrl;
    } catch (error) {
      if (error instanceof SeraError) {
        if (
          error.code === 'BLOCKED_ADDRESS' ||
          error.code === 'DRM_PROTECTED' ||
          error.code === 'CANCELLED' ||
          error.code === 'TIMEOUT' ||
          error.detail?.startsWith('robots.txt disallows')
        ) {
          throw error;
        }
        if (error.code === 'NETWORK_ERROR' && error.detail === 'GET 403') {
          pageBlockedError = seraError('SOURCE_BLOCKED', {
            detail: `generic: HTTP 403 from ${url.hostname}`,
          });
        } else if (error.code === 'NETWORK_ERROR' && error.detail === 'GET 429') {
          pageBlockedError = seraError('RATE_LIMITED', {
            detail: `generic: HTTP 429 from ${url.hostname}`,
          });
        }
      }
    }

    let sawStaticDrmHint = Boolean(page?.drmProtected);
    const pageRefererHeaders: FetchHeaders = { referer: finalUrl.toString() };
    const pageMeta: PageMetadataHints = {
      ...(page?.title ? { title: page.title } : {}),
      ...(page?.description ? { description: page.description } : {}),
      ...(page?.siteName ? { siteName: page.siteName } : {}),
      ...(page?.author ? { author: page.author } : {}),
      ...(page?.thumbnail ? { thumbnail: page.thumbnail } : {}),
    };

    const allowedStatic = filterAllowedMedia(page?.media ?? [], context);
    const playableStatic = allowedStatic.filter((m) => m.kind === 'video' || m.kind === 'audio');
    const staticImages = allowedStatic.filter((m) => m.kind === 'image' || m.kind === 'gif');

    if (playableStatic.length > 0) {
      const built = await buildItemsFromDiscovered(playableStatic, context, pageRefererHeaders);
      if (built.sawDrm) sawDrm = true;
      if (built.items.length > 0) {
        return this.assembleMedia(url, built.items, pageMeta, context, {
          discoveredFrom: playableStatic[0]?.source ?? 'html',
          ...(built.duration !== undefined ? { duration: built.duration } : {}),
        });
      }
    }

    if (page && page.embeds.length > 0) {
      const embedded = await this.resolveEmbedCandidates(
        page.embeds,
        finalUrl,
        url,
        context,
        pageMeta,
      );
      if (embedded.sawDrm) sawDrm = true;
      if (embedded.sawStaticDrm) sawStaticDrmHint = true;
      if (embedded.media) return embedded.media;
    }

    if (sawDrm) {
      throw seraError('DRM_PROTECTED', {
        detail: `generic: DRM protected media on ${url.hostname}`,
      });
    }

    if (page && directExt && MEDIA_EXTENSIONS.has(directExt)) {
      throw seraError('UNSUPPORTED_SOURCE', {
        detail: `generic: no declared media on ${url.hostname}`,
      });
    }

    if (!triedDirectYtdlp) {
      const ytdlpResolved = await this.tryYtdlp(url, context, {
        onDrm: () => {
          sawDrm = true;
        },
      });
      if (ytdlpResolved) return sameOriginUrl(ytdlpResolved, url);
    }

    const sniffOutcome = await this.tryBrowserSniff(finalUrl, url, context, pageMeta);
    if (sniffOutcome.sawDrm) sawDrm = true;
    if (sniffOutcome.media) return sniffOutcome.media;

    if (sawDrm || sawStaticDrmHint) {
      throw seraError('DRM_PROTECTED', {
        detail: `generic: DRM protected media on ${url.hostname}`,
      });
    }

    try {
      return await extractWithGalleryDl(url, context);
    } catch (galleryError) {
      if (
        galleryError instanceof SeraError &&
        (galleryError.code === 'BLOCKED_ADDRESS' ||
          galleryError.code === 'CANCELLED' ||
          galleryError.code === 'TIMEOUT')
      ) {
        throw galleryError;
      }
    }

    if (staticImages.length > 0) {
      const selectedImages = staticImages.slice(0, context.config.maxItemsPerJob);
      const imageItems = selectedImages.map((media, index) =>
        toDirectItem(media, index, sanitizeMediaHeaders(media, context, pageRefererHeaders)),
      );
      return this.assembleMedia(url, imageItems, pageMeta, context, {
        discoveredFrom: selectedImages[0]?.source ?? 'og:image',
      });
    }

    if (pageBlockedError) {
      throw pageBlockedError;
    }

    throw seraError('UNSUPPORTED_SOURCE', {
      detail: `generic: no declared media on ${url.hostname}`,
    });
  }

  private async readPage(
    url: URL,
    context: ProviderContext,
    robotsChecked = false,
  ): Promise<{ readonly page: PageMedia; readonly finalUrl: URL }> {
    if (!robotsChecked) {
      await assertRobotsAllows(url, context);
    }
    const response = await context.fetchText(url, 2 * 1024 * 1024);
    const resolvedUrl = response.url || url.toString();
    const parsed = parseUserUrl(resolvedUrl, {
      allowPrivateAddresses: context.config.allowPrivateAddresses,
    });
    const finalUrl = parsed.url;
    if (hostMatchesAny(finalUrl.hostname, context.config.blockedHosts)) {
      throw seraError('BLOCKED_ADDRESS', {
        detail: `redirect to blocked host ${finalUrl.hostname}`,
      });
    }
    if (
      finalUrl.origin !== url.origin ||
      finalUrl.pathname !== url.pathname ||
      finalUrl.search !== url.search
    ) {
      await assertRobotsAllows(finalUrl, context);
    }
    return { page: discoverMedia(response.body, finalUrl), finalUrl };
  }

  private async tryYtdlp(
    url: URL,
    context: ProviderContext,
    options: { readonly headers?: FetchHeaders; readonly onDrm?: () => void } = {},
  ): Promise<ResolvedMedia | undefined> {
    try {
      return options.headers
        ? await this.delegate.resolveWith(url, context, options.headers)
        : await this.delegate.resolve(url, context);
    } catch (delegateError) {
      if (delegateError instanceof SeraError) {
        if (delegateError.code === 'DRM_PROTECTED') {
          options.onDrm?.();
          return undefined;
        }
        if (
          delegateError.code === 'CANCELLED' ||
          delegateError.code === 'BLOCKED_ADDRESS' ||
          delegateError.code === 'TIMEOUT'
        ) {
          throw delegateError;
        }
      }
      return undefined;
    }
  }

  private async resolveEmbedCandidates(
    embeds: readonly DiscoveredEmbed[],
    parentUrl: URL,
    originalUrl: URL,
    context: ProviderContext,
    baseMeta: PageMetadataHints,
  ): Promise<{
    readonly media?: ResolvedMedia;
    readonly sawDrm: boolean;
    readonly sawStaticDrm: boolean;
  }> {
    let sawDrm = false;
    let sawStaticDrm = false;
    let resolvedEmbeds;
    try {
      resolvedEmbeds = await resolveEmbeddedMedia(embeds, parentUrl, {
        fetchText: context.fetchText,
        ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
        checkRobots: (target) => assertRobotsAllows(target, context),
        allowPrivateAddresses: context.config.allowPrivateAddresses,
        blockedHosts: context.config.blockedHosts,
        ...(context.signal ? { signal: context.signal } : {}),
      });
    } catch (error) {
      if (
        error instanceof SeraError &&
        (error.code === 'CANCELLED' ||
          error.code === 'BLOCKED_ADDRESS' ||
          error.code === 'DRM_PROTECTED' ||
          error.code === 'TIMEOUT')
      ) {
        throw error;
      }
      return { sawDrm, sawStaticDrm };
    }

    if (resolvedEmbeds.drmProtected) sawStaticDrm = true;

    const mergedMeta: PageMetadataHints = {
      title: resolvedEmbeds.title ?? baseMeta.title,
      description: baseMeta.description,
      siteName: baseMeta.siteName,
      author: resolvedEmbeds.author ?? baseMeta.author,
      thumbnail: resolvedEmbeds.thumbnail ?? baseMeta.thumbnail,
    };

    const allowedEmbedMedia = filterAllowedMedia(resolvedEmbeds.media, context).filter(
      (m) => m.kind === 'video' || m.kind === 'audio',
    );
    if (allowedEmbedMedia.length > 0) {
      const built = await buildItemsFromDiscovered(allowedEmbedMedia, context, {
        referer: parentUrl.toString(),
      });
      if (built.sawDrm) sawDrm = true;
      if (built.items.length > 0) {
        return {
          media: this.assembleMedia(originalUrl, built.items, mergedMeta, context, {
            discoveredFrom: allowedEmbedMedia[0]?.source ?? 'iframe',
            ...(built.duration !== undefined ? { duration: built.duration } : {}),
          }),
          sawDrm,
          sawStaticDrm,
        };
      }
    }

    if (resolvedEmbeds.delegatedEmbeds.length > 0) {
      const delegated = await this.tryResolveDelegatedEmbeds(
        resolvedEmbeds.delegatedEmbeds,
        originalUrl,
        context,
        mergedMeta,
      );
      if (delegated.sawDrm) sawDrm = true;
      if (delegated.media) return { media: delegated.media, sawDrm, sawStaticDrm };
    }

    return { sawDrm, sawStaticDrm };
  }

  private async tryResolveDelegatedEmbeds(
    delegatedEmbeds: readonly DelegatedEmbed[],
    originalUrl: URL,
    context: ProviderContext,
    meta: PageMetadataHints,
  ): Promise<{ readonly media?: ResolvedMedia; readonly sawDrm: boolean }> {
    let sawDrm = false;
    const headerValidation = urlValidationOptions(context);

    for (const embed of delegatedEmbeds.slice(0, MAX_DELEGATED_EMBEDS)) {
      if (context.signal?.aborted) throw seraError('CANCELLED');
      const checkedUrl = validateCandidateUrl(embed.url, context);
      if (!checkedUrl) continue;

      let embedUrl: URL;
      try {
        embedUrl = parseUserUrl(checkedUrl, {
          allowPrivateAddresses: context.config.allowPrivateAddresses,
        }).url;
      } catch {
        continue;
      }
      if (hostMatchesAny(embedUrl.hostname, context.config.blockedHosts)) continue;

      const embedHeaders = sanitizeFetchHeaders(
        embed.headers ?? { referer: embed.referer },
        headerValidation,
      );

      if (embed.kind === 'builtin-provider' && context.resolveEmbedded) {
        try {
          const embeddedMedia = await context.resolveEmbedded(embedUrl, {
            ...(embedHeaders?.referer ? { referer: embedHeaders.referer } : {}),
          });
          if (embeddedMedia && embeddedMedia.items.length > 0) {
            return {
              media: this.rewrapDelegatedMedia(
                embeddedMedia,
                originalUrl,
                embed.providerId,
                meta,
                context,
                embed.providerId === 'vimeo' ? embedHeaders : undefined,
              ),
              sawDrm,
            };
          }
        } catch (error) {
          if (error instanceof SeraError) {
            if (error.code === 'DRM_PROTECTED') {
              sawDrm = true;
              continue;
            }
            if (
              error.code === 'CANCELLED' ||
              error.code === 'BLOCKED_ADDRESS' ||
              error.code === 'TIMEOUT'
            ) {
              throw error;
            }
          }
        }
      }

      try {
        const ytdlpMedia = await this.delegate.resolveWith(embedUrl, context, embedHeaders);
        if (ytdlpMedia.items.length > 0) {
          return {
            media: this.rewrapDelegatedMedia(
              ytdlpMedia,
              originalUrl,
              embed.providerId,
              meta,
              context,
              embedHeaders,
            ),
            sawDrm,
          };
        }
      } catch (error) {
        if (error instanceof SeraError) {
          if (error.code === 'DRM_PROTECTED') {
            sawDrm = true;
            continue;
          }
          if (
            error.code === 'CANCELLED' ||
            error.code === 'BLOCKED_ADDRESS' ||
            error.code === 'TIMEOUT'
          ) {
            throw error;
          }
        }
      }
    }

    return { sawDrm };
  }

  private async tryBrowserSniff(
    pageUrl: URL,
    originalUrl: URL,
    context: ProviderContext,
    baseMeta: PageMetadataHints,
  ): Promise<{ readonly media?: ResolvedMedia; readonly sawDrm: boolean }> {
    if (!context.config.browserSniff.enabled) {
      return { sawDrm: false };
    }

    let result: BrowserSniffResult | undefined;
    try {
      if (context.sniffPage) {
        result = await context.sniffPage(pageUrl);
      } else if (context.egressProxy) {
        const upstream = context.config.proxyFor(this.id);
        const proxyUrl = await context.egressProxy(pageUrl, upstream);
        result = await sniffPageMedia(pageUrl, {
          proxyUrl,
          enabled: context.config.browserSniff.enabled,
          ...(context.config.browserSniff.executablePath
            ? { executablePath: context.config.browserSniff.executablePath }
            : {}),
          timeoutMs: context.config.browserSniff.timeoutMs,
          maxConcurrent: context.config.browserSniff.maxConcurrent,
          noSandbox: context.config.browserSniff.noSandbox,
          allowPrivateAddresses: context.config.allowPrivateAddresses,
          ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
          ...(context.signal ? { signal: context.signal } : {}),
        });
      }
    } catch (error) {
      if (
        error instanceof SeraError &&
        (error.code === 'CANCELLED' ||
          error.code === 'BLOCKED_ADDRESS' ||
          error.code === 'DRM_PROTECTED')
      ) {
        throw error;
      }
      context.logger.debug(
        { err: error instanceof Error ? error.message : String(error) },
        'browser sniffer failed; continuing fallback',
      );
      return { sawDrm: false };
    }

    if (!result || result.unavailableReason) {
      return { sawDrm: false };
    }

    let sawDrm = result.drmProtected;
    const sniffMeta: PageMetadataHints = {
      title: result.title ?? baseMeta.title,
      description: baseMeta.description,
      siteName: baseMeta.siteName,
      author: baseMeta.author,
      thumbnail: result.thumbnail ?? baseMeta.thumbnail,
    };

    const defaultHeaders: FetchHeaders = { referer: pageUrl.toString() };
    const sniffedDiscovered: DiscoveredMedia[] = [];
    for (const candidate of result.media) {
      const checkedUrl = validateCandidateUrl(candidate.url, context);
      if (!checkedUrl) continue;
      const mimeType =
        candidate.mimeType ??
        (candidate.format === 'hls'
          ? 'application/vnd.apple.mpegurl'
          : candidate.format === 'dash'
            ? 'application/dash+xml'
            : undefined);
      sniffedDiscovered.push({
        url: checkedUrl,
        kind: candidate.kind,
        source: candidate.source === 'dom' ? 'video' : 'script',
        ...(candidate.width ? { width: candidate.width } : {}),
        ...(candidate.height ? { height: candidate.height } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(candidate.headers?.referer ? { referer: candidate.headers.referer } : {}),
        ...(candidate.headers ? { headers: candidate.headers } : {}),
      });
    }

    if (sniffedDiscovered.length > 0) {
      const built = await buildItemsFromDiscovered(sniffedDiscovered, context, defaultHeaders);
      if (built.sawDrm) sawDrm = true;
      if (built.items.length > 0) {
        return {
          media: this.assembleMedia(originalUrl, built.items, sniffMeta, context, {
            discoveredFrom: 'browser-sniffer',
            ...(built.duration !== undefined ? { duration: built.duration } : {}),
          }),
          sawDrm,
        };
      }
    }

    if (result.embeds.length > 0) {
      const dynamicEmbeds: DiscoveredEmbed[] = result.embeds.map((embed) => ({
        url: embed.url,
        source: 'iframe',
        referer: pageUrl.toString(),
      }));
      const embedded = await this.resolveEmbedCandidates(
        dynamicEmbeds,
        pageUrl,
        originalUrl,
        context,
        sniffMeta,
      );
      if (embedded.sawDrm || embedded.sawStaticDrm) sawDrm = true;
      if (embedded.media) return { media: embedded.media, sawDrm };
    }

    return { sawDrm };
  }

  private rewrapDelegatedMedia(
    embedded: ResolvedMedia,
    originalUrl: URL,
    embeddedProvider: string,
    meta: PageMetadataHints,
    context: ProviderContext,
    fallbackHeaders?: FetchHeaders,
  ): ResolvedMedia {
    let inheritedCollectionTarget = false;
    const isMultiItemCollection =
      embedded.items.length > 1 || embedded.items.some((item) => item.index > 0);
    const items: ResolvedItem[] = embedded.items.map((item) => ({
      ...item,
      plans: item.plans.map((plan) => {
        if (plan.fetch.via === 'ytdlp') {
          const headers = plan.fetch.headers ?? fallbackHeaders;
          if (!plan.fetch.target && isMultiItemCollection) {
            inheritedCollectionTarget = true;
          }
          return {
            ...plan,
            fetch: {
              ...plan.fetch,
              target: plan.fetch.target ?? embedded.url,
              ...(headers ? { headers } : {}),
            },
          };
        }
        const headers = plan.fetch.headers ?? fallbackHeaders;
        return headers
          ? {
              ...plan,
              fetch: {
                ...plan.fetch,
                headers,
              },
            }
          : plan;
      }),
    }));

    const thumbnailUrl = embedded.thumbnailUrl ?? validateCandidateUrl(meta.thumbnail, context);
    const title =
      embedded.title.trim().length > 0
        ? embedded.title
        : meta.title && meta.title.trim().length > 0
          ? meta.title
          : originalUrl.hostname;
    const description = embedded.description ?? meta.description;
    const author = embedded.author ?? meta.author;

    return {
      ...embedded,
      provider: this.id,
      providerLabel: meta.siteName ?? embedded.providerLabel ?? this.label,
      url: originalUrl.toString(),
      title: truncate(title, 200),
      ...(description ? { description: truncate(description, 500) } : {}),
      ...(author ? { author } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      items,
      metadata: {
        ...embedded.metadata,
        discoveredFrom: 'embed',
        embeddedProvider,
        ...(inheritedCollectionTarget ? { isCollectionTarget: true } : {}),
      },
    };
  }

  private assembleMedia(
    url: URL,
    items: readonly ResolvedItem[],
    meta: PageMetadataHints,
    context: ProviderContext,
    extra: { readonly discoveredFrom: string; readonly duration?: number },
  ): ResolvedMedia {
    const thumbnailUrl = validateCandidateUrl(meta.thumbnail, context);
    return {
      provider: this.id,
      providerLabel: meta.siteName ?? this.label,
      url: url.toString(),
      type: items.length > 1 ? 'collection' : 'single',
      title: meta.title ? truncate(meta.title, 200) : url.hostname,
      ...(meta.description ? { description: truncate(meta.description, 500) } : {}),
      ...(meta.author ? { author: meta.author } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(extra.duration !== undefined ? { duration: extra.duration } : {}),
      items,
      metadata: { discoveredFrom: extra.discoveredFrom },
    };
  }
}

export async function buildManifestItem(
  manifestUrl: string,
  context: ProviderContext,
  index: number,
  options: {
    readonly headers?: FetchHeaders;
    readonly width?: number;
    readonly height?: number;
    readonly fallbackExtension?: string;
    readonly rethrowNotFound?: boolean;
    readonly rethrowUnsupported?: boolean;
  } = {},
): Promise<{ readonly item: ResolvedItem; readonly inspection?: ManifestInspection }> {
  const safeHeaders = sanitizeFetchHeaders(options.headers, urlValidationOptions(context));

  let inspection: ManifestInspection | undefined;
  try {
    inspection = await inspectManifest(manifestUrl, context.fetchText, {
      ...(safeHeaders ? { headers: safeHeaders } : {}),
      ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
      allowPrivateAddresses: context.config.allowPrivateAddresses,
      blockedHosts: context.config.blockedHosts,
    });
  } catch (error) {
    if (error instanceof SeraError) {
      if (
        error.code === 'DRM_PROTECTED' ||
        error.code === 'BLOCKED_ADDRESS' ||
        error.code === 'CANCELLED' ||
        error.code === 'TIMEOUT'
      ) {
        throw error;
      }
      if (options.rethrowNotFound && error.code === 'MEDIA_UNAVAILABLE') {
        throw error;
      }
      if (options.rethrowUnsupported && error.code === 'UNSUPPORTED_SOURCE') {
        throw error;
      }
    }
  }

  if (inspection?.drmProtected) {
    throw seraError('DRM_PROTECTED', {
      detail: `manifest: DRM protected (${inspection.drmSystem ?? 'DRM'}) on ${safeHost(manifestUrl)}`,
    });
  }

  if (!inspection) {
    const ext = options.fallbackExtension ?? safeExtension(manifestUrl);
    return {
      item: fallbackManifestItem(
        manifestUrl,
        index,
        ext,
        safeHeaders,
        options.width,
        options.height,
      ),
    };
  }

  const targetUrl = inspection.url || manifestUrl;
  const streamTag = inspection.kind === 'dash' ? 'DASH stream' : 'HLS stream';
  const duration = inspection.duration;
  const plans: DownloadPlan[] = [];

  const dedupedVariants = pickManifestVariants(inspection.variants);
  const firstAudioCodec = inspection.audioTracks[0]?.codecs;

  if (dedupedVariants.length > 0) {
    let first = true;
    for (const variant of dedupedVariants) {
      const height = variant.height!;
      const label = qualityLabel(height, variant.width);
      const selector = manifestHeightSelector(height);
      const bps = variant.averageBandwidth ?? variant.bandwidth;
      const estimatedBytes =
        duration !== undefined && bps !== undefined && bps > 0
          ? Math.round((bps * duration) / 8)
          : undefined;
      const vLabel = codecLabel(variant.videoCodec);
      const aCodec = variant.audioCodec ?? firstAudioCodec;
      const aLabel = codecLabel(aCodec);
      const container: ContainerFormat = fitsInMp4(variant.videoCodec, aCodec)
        ? 'mp4'
        : fitsInWebm(variant.videoCodec, aCodec)
          ? 'webm'
          : 'mkv';
      const detail = [
        container.toUpperCase(),
        vLabel && aLabel ? `${vLabel} + ${aLabel}` : (vLabel ?? aLabel),
        variant.fps && variant.fps >= 50 ? `${Math.round(variant.fps)} fps` : undefined,
        estimatedBytes ? `~${formatBytes(estimatedBytes)}` : streamTag,
      ]
        .filter(Boolean)
        .join(' · ');

      plans.push({
        kind: 'video',
        container,
        label,
        detail,
        ...(variant.width ? { width: variant.width } : {}),
        height,
        ...(variant.fps ? { fps: Math.round(variant.fps) } : {}),
        ...(variant.videoCodec ? { videoCodec: variant.videoCodec } : {}),
        ...(aCodec ? { audioCodec: aCodec } : {}),
        ...(estimatedBytes !== undefined
          ? { filesizeBytes: estimatedBytes, filesizeIsApproximate: true }
          : {}),
        requiresConversion: false,
        recommended: first,
        fetch: {
          via: 'ytdlp',
          selector,
          merge: container,
          target: targetUrl,
          useExtractors: 'default',
          ...(safeHeaders ? { headers: safeHeaders } : {}),
        },
      });
      first = false;
    }
  } else if (inspection.variants.length > 0 || inspection.audioTracks.length === 0) {
    plans.push({
      kind: 'video',
      container: 'mp4',
      label: 'Original',
      detail: `MP4 · ${streamTag}`,
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: {
        via: 'ytdlp',
        selector: 'bestvideo+bestaudio/best',
        merge: 'mp4',
        target: targetUrl,
        useExtractors: 'default',
        ...(safeHeaders ? { headers: safeHeaders } : {}),
      },
    });
  }

  const audioOnly = plans.length === 0 && inspection.audioTracks.length > 0;
  plans.push(...manifestAudioPlans(targetUrl, safeHeaders));

  const subtitles = toSubtitleTracks(inspection.subtitles);
  const bestVideo = dedupedVariants[0];
  const width = bestVideo?.width ?? options.width;
  const height = bestVideo?.height ?? options.height;

  const item: ResolvedItem = {
    sourceId: targetUrl,
    index,
    kind: audioOnly ? 'audio' : 'video',
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(inspection.isLive ? { isLive: true } : {}),
    ...(subtitles.length ? { subtitles } : {}),
    container: audioOnly ? 'mp3' : (plans[0]?.container ?? 'mp4'),
    plans: ensureRecommendations(plans),
  };

  return { item, inspection };
}

function pickManifestVariants(variants: readonly ManifestVariant[]): ManifestVariant[] {
  const byLabel = new Map<string, ManifestVariant>();
  for (const variant of variants) {
    if (!variant.height || variant.height <= 0) continue;
    const label = qualityLabel(variant.height, variant.width);
    const existing = byLabel.get(label);
    if (!existing || rankManifestVariant(variant) > rankManifestVariant(existing)) {
      byLabel.set(label, variant);
    }
  }
  return [...byLabel.values()].sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || rankManifestVariant(b) - rankManifestVariant(a),
  );
}

function rankManifestVariant(variant: ManifestVariant): number {
  const codec = (variant.videoCodec ?? '').toLowerCase();
  const codecScore =
    codec.startsWith('avc') || codec.startsWith('h264')
      ? 3
      : codec.startsWith('av01')
        ? 2
        : codec.startsWith('vp9') || codec.startsWith('vp09')
          ? 1
          : 0;
  return (
    (variant.height ?? 0) * 1_000_000_000 +
    codecScore * 100_000_000 +
    (variant.bandwidth ?? variant.averageBandwidth ?? 0)
  );
}

function manifestHeightSelector(height: number): string {
  const h = String(Math.round(height));
  return [
    `bestvideo[height=${h}]+bestaudio`,
    `best[height=${h}]`,
    `bestvideo[height<=${h}]+bestaudio`,
    `best[height<=${h}]`,
    `bestvideo[height=${h}]`,
    'bestvideo+bestaudio',
    'best',
  ].join('/');
}

function manifestAudioPlans(targetUrl: string, headers: FetchHeaders | undefined): DownloadPlan[] {
  const targets: readonly {
    readonly container: Extract<ContainerFormat, 'mp3' | 'm4a' | 'wav'>;
    readonly label: string;
    readonly detail: string;
    readonly selector: string;
    readonly bitrate?: number;
    readonly quality: string;
    readonly recommended: boolean;
  }[] = [
    {
      container: 'mp3',
      label: 'MP3',
      detail: '320 kbps · extracted',
      selector: 'bestaudio/best',
      bitrate: 320,
      quality: '320K',
      recommended: true,
    },
    {
      container: 'm4a',
      label: 'M4A',
      detail: '256 kbps · extracted',
      selector: 'bestaudio[acodec^=mp4a]/bestaudio/best',
      bitrate: 256,
      quality: '256K',
      recommended: false,
    },
    {
      container: 'wav',
      label: 'WAV',
      detail: 'Lossless · extracted',
      selector: 'bestaudio/best',
      quality: '0',
      recommended: false,
    },
  ];

  return targets.map((target) => ({
    kind: 'audio',
    container: target.container,
    label: target.label,
    detail: target.detail,
    ...(target.bitrate ? { audioBitrateKbps: target.bitrate } : {}),
    requiresConversion: true,
    recommended: target.recommended,
    fetch: {
      via: 'ytdlp',
      selector: target.selector,
      audio: { format: target.container, quality: target.quality },
      target: targetUrl,
      useExtractors: 'default',
      ...(headers ? { headers } : {}),
    },
  }));
}

function fallbackManifestItem(
  manifestUrl: string,
  index: number,
  extension: string,
  headers: FetchHeaders | undefined,
  width?: number,
  height?: number,
): ResolvedItem {
  const plans: DownloadPlan[] = [
    {
      kind: 'video',
      container: 'mp4',
      label: 'Original',
      detail: extension === 'mpd' ? 'MP4 · DASH stream' : 'MP4 · HLS stream',
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: {
        via: 'ytdlp',
        selector: 'bestvideo+bestaudio/best',
        merge: 'mp4',
        target: manifestUrl,
        useExtractors: 'default',
        ...(headers ? { headers } : {}),
      },
    },
    ...manifestAudioPlans(manifestUrl, headers),
  ];

  return {
    sourceId: manifestUrl,
    index,
    kind: 'video',
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    container: 'mp4',
    plans: ensureRecommendations(plans),
  };
}

function toSubtitleTracks(subtitles: ManifestInspection['subtitles']): SubtitleTrack[] {
  const seen = new Set<string>();
  const out: SubtitleTrack[] = [];
  for (const sub of subtitles) {
    const lang = sub.lang.trim();
    if (!VALID_SUBTITLE_LANG_RE.test(lang) || seen.has(lang)) continue;
    seen.add(lang);
    out.push({
      lang,
      label: sub.label.trim() || lang,
      auto: false,
    });
  }
  return out;
}

async function buildItemsFromDiscovered(
  entries: readonly DiscoveredMedia[],
  context: ProviderContext,
  defaultHeaders: FetchHeaders,
): Promise<{
  readonly items: ResolvedItem[];
  readonly sawDrm: boolean;
  readonly duration?: number;
}> {
  const selected = entries.slice(0, context.config.maxItemsPerJob);
  const items: ResolvedItem[] = [];
  let sawDrm = false;
  let duration: number | undefined;
  let inspectedManifests = 0;

  for (const media of selected) {
    const headers = sanitizeMediaHeaders(media, context, defaultHeaders);
    const extension = safeExtension(media.url);
    const mime = (media.mimeType ?? '').toLowerCase();
    const isManifest =
      extension === 'm3u8' ||
      extension === 'mpd' ||
      mime.includes('mpegurl') ||
      mime.includes('dash+xml');

    if (isManifest) {
      if (inspectedManifests < MAX_MANIFEST_INSPECTIONS) {
        inspectedManifests += 1;
        try {
          const built = await buildManifestItem(media.url, context, items.length, {
            ...(headers ? { headers } : {}),
            ...(media.width ? { width: media.width } : {}),
            ...(media.height ? { height: media.height } : {}),
            fallbackExtension: extension,
          });
          if (duration === undefined && built.inspection?.duration !== undefined) {
            duration = built.inspection.duration;
          }
          items.push(built.item);
        } catch (error) {
          if (error instanceof SeraError && error.code === 'DRM_PROTECTED') {
            sawDrm = true;
            continue;
          }
          throw error;
        }
      } else {
        items.push(
          fallbackManifestItem(
            media.url,
            items.length,
            extension,
            headers,
            media.width,
            media.height,
          ),
        );
      }
      continue;
    }

    items.push(toDirectItem(media, items.length, headers));
  }

  return {
    items,
    sawDrm,
    ...(duration !== undefined ? { duration } : {}),
  };
}

function toDirectItem(
  media: DiscoveredMedia,
  index: number,
  headers: FetchHeaders | undefined,
): ResolvedItem {
  const kind: MediaKind = media.kind === 'unknown' ? 'video' : media.kind;
  const extension = safeExtension(media.url);
  const container = normalizeContainer(media.mimeType ?? '', extension);
  const directFetch = headers
    ? { via: 'direct' as const, url: media.url, headers }
    : { via: 'direct' as const, url: media.url };

  const plans: DownloadPlan[] = [
    {
      kind: kind === 'gif' ? 'gif' : kind,
      container,
      label: 'Original',
      detail: container.toUpperCase(),
      ...(media.width ? { width: media.width } : {}),
      ...(media.height ? { height: media.height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: directFetch,
    },
  ];

  if (kind === 'video') {
    plans.push(
      {
        kind: 'audio',
        container: 'mp3',
        label: 'MP3',
        detail: '320 kbps · extracted',
        audioBitrateKbps: 320,
        requiresConversion: true,
        recommended: true,
        fetch: directFetch,
        convert: { kind: 'audio', container: 'mp3', bitrateKbps: 320 },
      },
      {
        kind: 'audio',
        container: 'm4a',
        label: 'M4A',
        detail: '256 kbps · extracted',
        audioBitrateKbps: 256,
        requiresConversion: true,
        recommended: false,
        fetch: directFetch,
        convert: { kind: 'audio', container: 'm4a', bitrateKbps: 256 },
      },
      {
        kind: 'audio',
        container: 'wav',
        label: 'WAV',
        detail: 'Lossless · extracted',
        requiresConversion: true,
        recommended: false,
        fetch: directFetch,
        convert: { kind: 'audio', container: 'wav' },
      },
    );
  }

  return {
    sourceId: media.url,
    index,
    kind,
    ...(media.width ? { width: media.width } : {}),
    ...(media.height ? { height: media.height } : {}),
    container,
    plans: ensureRecommendations(plans),
  };
}

function filterAllowedMedia(
  entries: readonly DiscoveredMedia[],
  context: ProviderContext,
): DiscoveredMedia[] {
  const allowed: DiscoveredMedia[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const checkedUrl = validateCandidateUrl(entry.url, context);
    if (!checkedUrl || seen.has(checkedUrl)) continue;
    seen.add(checkedUrl);
    allowed.push({ ...entry, url: checkedUrl });
  }
  return allowed;
}

function urlValidationOptions(context: ProviderContext): ProviderUrlValidationOptions {
  return {
    allowPrivateAddresses: context.config.allowPrivateAddresses,
    blockedHosts: context.config.blockedHosts,
    ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
  };
}

function sanitizeMediaHeaders(
  media: DiscoveredMedia,
  context: ProviderContext,
  fallback: FetchHeaders,
): FetchHeaders | undefined {
  const combined: FetchHeaders = {
    ...(fallback.referer ? { referer: fallback.referer } : {}),
    ...(fallback.origin ? { origin: fallback.origin } : {}),
    ...(fallback.userAgent ? { userAgent: fallback.userAgent } : {}),
    ...(media.referer ? { referer: media.referer } : {}),
    ...(media.headers ?? {}),
  };
  return sanitizeFetchHeaders(combined, urlValidationOptions(context));
}

function fallbackTitleFromUrl(url: URL): string {
  const segment = url.pathname.split('/').filter(Boolean).pop();
  if (!segment) return url.hostname;
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {}
  const stem = decoded
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return stem || url.hostname;
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return 'unknown';
  }
}

const ROBOTS_CACHE_TTL_MS = 15 * 60_000;
const ROBOTS_CACHE_MAX_ORIGINS = 200;
const robotsCacheByConfig = new WeakMap<
  object,
  Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }>
>();
const robotsCoalescerByConfig = new WeakMap<object, InFlightCoalescer<RobotsRules | null>>();

function sameOriginUrl(resolved: ResolvedMedia, originalUrl: URL): ResolvedMedia {
  try {
    if (new URL(resolved.url).origin === originalUrl.origin) return resolved;
  } catch {}
  return { ...resolved, url: originalUrl.toString() };
}

function getRobotsCache(
  config: ProviderContext['config'],
): Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }> {
  let cache = robotsCacheByConfig.get(config);
  if (!cache) {
    cache = new Map();
    robotsCacheByConfig.set(config, cache);
  }
  return cache;
}

function getRobotsCoalescer(
  config: ProviderContext['config'],
): InFlightCoalescer<RobotsRules | null> {
  let coalescer = robotsCoalescerByConfig.get(config);
  if (!coalescer) {
    coalescer = new InFlightCoalescer<RobotsRules | null>();
    robotsCoalescerByConfig.set(config, coalescer);
  }
  return coalescer;
}

function storeRobotsCacheEntry(
  originCache: Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }>,
  origin: string,
  rules: RobotsRules | null,
): void {
  if (originCache.size >= ROBOTS_CACHE_MAX_ORIGINS) {
    const oldest = originCache.keys().next().value;
    if (oldest !== undefined) originCache.delete(oldest);
  }
  originCache.set(origin, { rules, expiresAt: Date.now() + ROBOTS_CACHE_TTL_MS });
}

async function fetchRobotsRules(
  url: URL,
  robotsUrl: URL,
  context: ProviderContext,
  originCache: Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }>,
): Promise<RobotsRules | null> {
  const existing = originCache.get(url.origin);
  if (existing && existing.expiresAt > Date.now()) {
    return existing.rules;
  }

  const allowPrivateAddresses = context.config.allowPrivateAddresses;
  let response: { body: string; url: string };
  try {
    response = await context.fetchText(robotsUrl, 512 * 1024);
  } catch (error) {
    if (
      error instanceof SeraError &&
      (error.code === 'BLOCKED_ADDRESS' || error.code === 'CANCELLED')
    ) {
      throw error;
    }
    if (context.signal?.aborted) {
      throw seraError('CANCELLED', { cause: error });
    }
    const isMissingRobots =
      error instanceof SeraError
        ? error.code === 'MEDIA_UNAVAILABLE' ||
          error.code === 'NOT_FOUND' ||
          (error.code === 'NETWORK_ERROR' && /\b(?:404|410)\b/.test(error.detail ?? ''))
        : error instanceof Error && /\b(?:404|410)\b/.test(error.message);
    if (isMissingRobots) {
      storeRobotsCacheEntry(originCache, url.origin, null);
    }
    return null;
  }

  if (response.url) {
    const redirected = parseUserUrl(response.url, { allowPrivateAddresses });
    if (hostMatchesAny(redirected.url.hostname, context.config.blockedHosts)) {
      throw seraError('BLOCKED_ADDRESS', {
        detail: `redirect to blocked host ${redirected.url.hostname}`,
      });
    }
  }

  const rules = parseRobots(response.body, 'sera-toolkit');
  storeRobotsCacheEntry(originCache, url.origin, rules);
  return rules;
}

export async function assertRobotsAllows(url: URL, context: ProviderContext): Promise<void> {
  if (context.signal?.aborted) {
    throw seraError('CANCELLED');
  }
  const allowPrivateAddresses = context.config.allowPrivateAddresses;
  parseUserUrl(url.toString(), { allowPrivateAddresses });
  if (hostMatchesAny(url.hostname, context.config.blockedHosts)) {
    throw seraError('BLOCKED_ADDRESS', { detail: `blocked host ${url.hostname}` });
  }
  const robotsUrl = new URL('/robots.txt', url);
  parseUserUrl(robotsUrl.toString(), { allowPrivateAddresses });

  const originCache = getRobotsCache(context.config);
  const now = Date.now();
  const cached = originCache.get(url.origin);
  let rules: RobotsRules | null;
  if (cached && cached.expiresAt > now) {
    rules = cached.rules;
  } else {
    const coalescer = getRobotsCoalescer(context.config);
    let startedByMe = false;
    try {
      rules = await coalescer.run(
        url.origin,
        () => {
          startedByMe = true;
          return fetchRobotsRules(url, robotsUrl, context, originCache);
        },
        context.signal,
      );
    } catch (error) {
      if (context.signal?.aborted) {
        throw error instanceof SeraError && error.code === 'CANCELLED'
          ? error
          : seraError('CANCELLED', { cause: error });
      }
      if (!startedByMe && error instanceof SeraError && error.code === 'CANCELLED') {
        rules = await fetchRobotsRules(url, robotsUrl, context, originCache);
      } else {
        throw error;
      }
    }
  }

  if (!rules) return;

  const targetPath = `${url.pathname}${url.search}`;
  if (!isAllowed(rules, targetPath)) {
    throw seraError('UNSUPPORTED_SOURCE', {
      message: 'This site asks not to be read automatically.',
      hint: 'Try a direct link to the media file instead.',
      detail: `robots.txt disallows ${targetPath}`,
    });
  }
}

function validateCandidateUrl(
  rawUrl: string | undefined,
  context: ProviderContext,
): string | undefined {
  if (!rawUrl) return undefined;
  return validateProviderUrl(rawUrl, urlValidationOptions(context));
}

function safeExtension(rawUrl: string): string {
  try {
    return urlExtension(new URL(rawUrl)) ?? '';
  } catch {
    return '';
  }
}
