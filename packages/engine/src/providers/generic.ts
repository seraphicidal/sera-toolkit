import type { ProviderCapabilities } from '@sera/contracts/types';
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
import { assertRobotsAllows } from '../security/robots.js';
import { hostMatchesAny, MEDIA_EXTENSIONS, parseUserUrl, urlExtension } from '../security/url.js';
import { truncate } from '../util/format.js';
import {
  buildItemsFromDiscovered,
  buildManifestItem,
  fallbackTitleFromUrl,
  filterAllowedMedia,
  sameOriginUrl,
  sanitizeMediaHeaders,
  toDirectItem,
  urlValidationOptions,
  validateCandidateUrl,
  type PageMetadataHints,
} from './generic-plans.js';
import {
  sanitizeFetchHeaders,
  type FetchHeaders,
  type MediaProvider,
  type ProviderContext,
  type ResolvedItem,
  type ResolvedMedia,
} from './types.js';
import { YtdlpProvider } from './ytdlp-base.js';

export { assertRobotsAllows, buildManifestItem };

const MAX_DELEGATED_EMBEDS = 5;
const EMBED_RESOLUTION_TIMEOUT_MS = 8_000;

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

    const skipHeavyTiersForPlainArticle =
      page?.isPlainImageArticle === true && staticImages.length > 0 && !sawDrm && !sawStaticDrmHint;

    if (!skipHeavyTiersForPlainArticle) {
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
        timeoutMs: EMBED_RESOLUTION_TIMEOUT_MS,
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
        continue;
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
