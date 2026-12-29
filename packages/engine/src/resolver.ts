import { join } from 'node:path';
import { MAX_INFO_TOKEN_LENGTH } from '@sera/contracts';
import type { DownloadOption, ImportRequest, MediaInfo } from '@sera/contracts/types';
import type { Dispatcher } from 'undici';
import type { EngineConfig } from './config.js';
import { seraError, SeraError } from './errors.js';
import { closeWarmBrowserPool, sniffPageMedia, type BrowserLauncher } from './extract/browser.js';
import { classifyFailure } from './extract/failure.js';
import type { NodeFeature } from './extract/remote.js';
import {
  ExtractionRouter,
  type ExtractionBackend,
  type ExtractionOutcome,
  type ResolveContext,
} from './extract/router.js';
import { closeYtdlpWorkers, dumpInfo, peekVersion } from './extract/ytdlp.js';
import { str, type YtdlpInfo } from './extract/ytdlp-types.js';
import { createLogger, logSafeUrl, type Logger } from './logging.js';
import { buildManifestItem } from './providers/generic.js';
import { normalizeForProvider, ProviderRegistry } from './providers/index.js';
import {
  assertCdnHosts,
  authorUrlFor,
  INSTAGRAM_MEDIA_HOSTS,
  mediaFromImport,
  shortcodeFrom,
  slideCount,
  slidesFrom,
  titleFor,
  type ImportedEntry,
  type MediaHostPolicy,
} from './providers/instagram-media.js';
import {
  sanitizeFetchHeaders,
  type FetchHeaders,
  type ProviderContext,
  type ResolvedMedia,
} from './providers/types.js';
import {
  buildMediaInfo,
  computeImportLifetime,
  computeResolutionHash,
  sanitizeRemoteMedia,
  signStreamPath,
  signThumbnailPath,
  verifySignedInfoId,
  verifySignedOptionId,
  verifySignedStreamToken,
  verifySignedThumbnailToken,
  type ImportedSignature,
  type InfoTokenPayload,
  type OptionTokenPayload,
  type VerifiedStreamTarget,
} from './resolver-tokens.js';
import { Denylist } from './security/denylist.js';
import { EgressGuard } from './security/egress.js';
import { createSafeDispatcher, discard, header, safeFetch, safeOpen } from './security/http.js';
import {
  hostMatchesAny,
  normalizeUrl,
  parseUserUrl,
  stripWww,
  urlExtension,
  validateProviderUrl,
} from './security/url.js';
import { TtlCache } from './util/cache.js';
import { InFlightCoalescer } from './util/coalesce.js';

export type { InfoTokenPayload, OptionTokenPayload, VerifiedStreamTarget };

export interface ResolverDependencies {
  readonly config: EngineConfig;
  readonly logger?: Logger;
  readonly registry?: ProviderRegistry;
  readonly dispatcher?: Dispatcher;
  readonly remoteBackends?: () => readonly ExtractionBackend[];
  readonly sessionBackend?: (
    feature: NodeFeature,
    providerId?: string,
  ) => ExtractionBackend | undefined;
  readonly importHosts?: MediaHostPolicy;
  readonly probe?: (
    url: string,
    options: {
      providerId?: string;
      playlist?: boolean;
      flatPlaylist?: boolean;
      signal?: AbortSignal;
      extractorArgs?: readonly string[];
      timeoutMs?: number;
      proxy?: string;
      useExtractors?: string;
      maxEntries?: number;
      headers?: FetchHeaders;
    },
  ) => Promise<YtdlpInfo>;
  readonly egress?: EgressGuard;
  readonly denylist?: Denylist;
  readonly browserLauncher?: BrowserLauncher;
}

const RESOLVE_CACHE_MAX_BYTES = 24 * 1024 * 1024;

function estimateOutcomeBytes(outcome: ExtractionOutcome): number {
  let bytes = outcome.rawInfoJson ? Buffer.byteLength(outcome.rawInfoJson, 'utf8') : 0;
  try {
    bytes += Buffer.byteLength(JSON.stringify(outcome.media), 'utf8');
  } catch {
    bytes += 4096;
  }
  return bytes;
}

function cacheKeyFor(providerId: string, canonicalUrl: string, referer?: string): string {
  if (!referer) return `${providerId}|${canonicalUrl}`;
  try {
    const parsedReferer = new URL(referer);
    if (parsedReferer.origin && parsedReferer.origin !== 'null') {
      return `${providerId}|${canonicalUrl}|ref:${parsedReferer.origin}`;
    }
  } catch {
    return `${providerId}|${canonicalUrl}`;
  }
  return `${providerId}|${canonicalUrl}`;
}

export class MediaResolver {
  readonly config: EngineConfig;
  readonly logger: Logger;
  readonly registry: ProviderRegistry;
  readonly dispatcher: Dispatcher;
  readonly importHosts: MediaHostPolicy;
  readonly egress: EgressGuard;
  readonly denylist: Denylist;

  private readonly probeImpl: NonNullable<ResolverDependencies['probe']>;
  private readonly browserLauncher: BrowserLauncher | undefined;
  private readonly remoteBackends: () => readonly ExtractionBackend[];
  private readonly sessionBackend: ResolverDependencies['sessionBackend'];
  private readonly cache = new TtlCache<ExtractionOutcome>(200, 15 * 60_000, {
    maxBytes: RESOLVE_CACHE_MAX_BYTES,
    sizeOf: estimateOutcomeBytes,
  });
  private readonly inFlightResolves = new InFlightCoalescer<ExtractionOutcome>();
  private readonly router: ExtractionRouter;

  constructor(deps: ResolverDependencies) {
    this.config = deps.config;
    this.browserLauncher = deps.browserLauncher;
    this.remoteBackends = deps.remoteBackends ?? (() => []);
    this.sessionBackend = deps.sessionBackend;
    this.importHosts = deps.importHosts ?? INSTAGRAM_MEDIA_HOSTS;
    this.logger =
      deps.logger ??
      createLogger({ level: deps.config.logLevel, pretty: !deps.config.isProduction });
    this.registry = deps.registry ?? new ProviderRegistry(undefined, deps.config);
    this.denylist =
      deps.denylist ??
      new Denylist({
        staticHosts: deps.config.blockedHosts,
        filePath: deps.config.dataDir ? join(deps.config.dataDir, 'denylist.json') : undefined,
        canonicalizeUrl: (url) => {
          const provider = this.registry.detect(url);
          return provider ? normalizeForProvider(provider, url) : url;
        },
      });
    this.egress =
      deps.egress ??
      new EgressGuard({
        allowPrivateAddresses: deps.config.allowPrivateAddresses,
        isBlockedHost: (hostname) =>
          hostMatchesAny(hostname, deps.config.blockedHosts) ||
          this.denylist.isBlockedHost(hostname),
        isBlockedUrl: (url) => this.isBlocked(url),
      });
    this.denylist.onUpdate(() => this.cache.clear());

    this.router = new ExtractionRouter({
      primary: {
        id: 'local',
        kind: 'local',
        networkClass: deps.config.networkClass,
        providers: [],
        isHealthy: () => true,
        resolve: (url, providerId, signal, resolveContext) =>
          this.runProvider(url, providerId, signal, {
            ...(resolveContext?.referer ? { referer: resolveContext.referer } : {}),
            ...(resolveContext?.hasResidentialFallback ? { hasResidentialFallback: true } : {}),
          }),
      },
      logger: this.logger,
      fallbacks: this.remoteBackends,
      capabilitiesOf: (providerId) => this.registry.get(providerId)?.capabilities,
      preferRemote: deps.config.extractionNodes.preferNodes,
      authenticated: (providerId) => {
        const feature = this.registry.get(providerId)?.nodeSession;
        return feature ? this.sessionBackend?.(feature, providerId) : undefined;
      },
      lastResort: (url, providerId, signal, resolveContext) =>
        this.runProvider(url, providerId, signal, {
          allowDegraded: true,
          ...(resolveContext?.referer ? { referer: resolveContext.referer } : {}),
        }),
    });
    this.dispatcher =
      deps.dispatcher ??
      createSafeDispatcher({ allowPrivateAddresses: deps.config.allowPrivateAddresses });

    this.probeImpl =
      deps.probe ??
      (async (url, options = {}) => {
        const upstream = options.proxy ?? this.config.proxyFor(options.providerId ?? '');
        const proxy = await this.egressProxy(url, upstream);
        const cacheDir = this.config.dataDir
          ? join(this.config.dataDir, '.ytdlp-cache')
          : undefined;
        return dumpInfo(url, {
          binary: this.config.ytdlpPath,
          ffmpegPath: this.config.ffmpegPath,
          ...(cacheDir ? { cacheDir } : {}),
          timeoutMs: options.timeoutMs ?? this.config.resolveTimeoutSeconds * 1000,
          ...(options.playlist !== undefined ? { playlist: options.playlist } : {}),
          ...(options.flatPlaylist !== undefined ? { flatPlaylist: options.flatPlaylist } : {}),
          ...(options.extractorArgs?.length ? { extractorArgs: options.extractorArgs } : {}),
          ...(options.useExtractors ? { useExtractors: options.useExtractors } : {}),
          ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
          ...(options.headers ? { headers: options.headers } : {}),
          ...(proxy ? { proxy } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      });
  }

  async egressProxy(url: string | URL, upstreamProxy?: string): Promise<string> {
    await this.egress.assertPublicDestination(url);
    return this.egress.proxyUrl(upstreamProxy);
  }

  isBlocked(target: string | URL): boolean {
    try {
      const url = typeof target === 'string' ? new URL(target) : target;
      return (
        this.denylist.isBlocked(url).blocked ||
        hostMatchesAny(url.hostname, this.config.blockedHosts)
      );
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    closeYtdlpWorkers();
    await closeWarmBrowserPool();
    await this.egress.close();
  }

  private extractorVersion(): string {
    return peekVersion(this.config.ytdlpPath) ?? 'unknown';
  }

  sourceOf(input: string): string {
    try {
      const { url } = parseUserUrl(input, {
        allowPrivateAddresses: this.config.allowPrivateAddresses,
      });
      return this.registry.detect(url)?.id ?? 'other';
    } catch {
      return 'other';
    }
  }

  private lookupCache(
    providerId: string,
    canonicalUrl: string,
    referer?: string,
  ): ExtractionOutcome | undefined {
    const key = cacheKeyFor(providerId, canonicalUrl, referer);
    const cached = this.cache.get(key);
    if (!cached) return undefined;
    if (!cached.remote || this.isCachedRemoteHealthy(cached, providerId)) {
      return cached;
    }
    this.cache.delete(key);
    return undefined;
  }

  async resolve(
    input: string,
    signal?: AbortSignal,
    requestId?: string,
    context?: ResolveContext,
  ): Promise<MediaInfo> {
    const { url } = parseUserUrl(input, {
      allowPrivateAddresses: this.config.allowPrivateAddresses,
    });

    const block = this.denylist.isBlocked(url);
    if (block.blocked || hostMatchesAny(url.hostname, this.config.blockedHosts)) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: block.reason ?? 'host is on the deny list' });
    }

    const provider = this.registry.detect(url);
    if (!provider) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: `no provider for ${url.hostname}` });
    }

    const canonical = normalizeUrl(normalizeForProvider(provider, url));
    if (this.isBlocked(canonical)) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
    }

    const started = Date.now();
    const cachedDirect = this.lookupCache(provider.id, canonical.toString(), context?.referer);
    if (cachedDirect) {
      context?.onHandledBy?.(
        cachedDirect.handledBy ? `${cachedDirect.handledBy} (cached)` : 'cache',
      );
      return this.toMediaInfo(cachedDirect.media);
    }

    if (!this.config.allowPrivateAddresses) {
      try {
        await this.egress.assertPublicDestination(url);
        if (canonical.hostname !== url.hostname) {
          await this.egress.assertPublicDestination(canonical);
        }
      } catch (error) {
        if (error instanceof SeraError && error.code === 'BLOCKED_ADDRESS') {
          this.logger.warn(
            { url: logSafeUrl(url), detail: error.detail },
            'Blocked attempt to access private destination',
          );
        }
        throw error;
      }
    }

    let outcome: ExtractionOutcome;
    let used = provider;
    try {
      try {
        outcome = await this.route(canonical, provider.id, signal, context);
      } catch (error) {
        const generic = this.registry.get('generic');
        if (
          provider.id === 'generic' ||
          !generic ||
          SeraError.from(error).code !== 'UNSUPPORTED_SOURCE'
        ) {
          throw error;
        }
        try {
          outcome = await this.route(canonical, generic.id, signal, context);
        } catch (fallbackError) {
          const refusal = SeraError.from(fallbackError);
          throw refusal.detail?.startsWith('robots.txt disallows') ? refusal : error;
        }
        used = generic;
      }
      this.registry.markHealthy(used.id);
    } catch (error) {
      const seraErr = SeraError.from(error);
      if (seraErr.code === 'PROVIDER_UNAVAILABLE' || seraErr.code === 'SOURCE_BLOCKED') {
        this.registry.markDegraded(used.id, seraErr.detail ?? seraErr.message);
      }
      this.logger.info(
        {
          ...(requestId ? { requestId } : {}),
          provider: used.id,
          source: logSafeUrl(canonical),
          ytdlp: this.extractorVersion(),
          networkClass: this.config.networkClass,
          durationMs: Date.now() - started,
          errorCode: seraErr.code,
          failureClass: classifyFailure(seraErr),
          detail: seraErr.detail,
        },
        'resolve failed',
      );
      throw seraErr;
    }

    const resolved = outcome.media;
    this.logger.info(
      {
        ...(requestId ? { requestId } : {}),
        provider: used.id,
        source: logSafeUrl(canonical),
        ytdlp: this.extractorVersion(),
        strategy: outcome.backend,
        networkClass: outcome.networkClass,
        attempts: outcome.attempts,
        ...(outcome.firstFailure ? { firstFailure: outcome.firstFailure } : {}),
        mediaType: resolved.type,
        mediaKinds: [...new Set(resolved.items.map((item) => item.kind))],
        durationMs: Date.now() - started,
        items: resolved.items.length,
      },
      'resolved',
    );

    return this.toMediaInfo(resolved);
  }

  importSubmitted(request: ImportRequest, requestId?: string, now = Date.now()): MediaInfo {
    const started = Date.now();
    let source = '(unparsed)';

    try {
      const { url } = parseUserUrl(request.url, {
        allowPrivateAddresses: this.config.allowPrivateAddresses,
      });
      source = logSafeUrl(url);
      if (
        this.denylist.isBlocked(url).blocked ||
        hostMatchesAny(url.hostname, this.config.blockedHosts)
      ) {
        throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
      }
      const provider = this.registry.detect(url);
      if (provider?.id !== 'instagram' || !provider.capabilities.browserImport) {
        throw seraError('UNSUPPORTED_SOURCE', {
          message: 'Only Instagram posts can be sent from your browser.',
          detail: `import: no importing provider for ${url.hostname}`,
        });
      }

      const canonical = normalizeUrl(normalizeForProvider(provider, url));
      if (this.isBlocked(canonical)) {
        throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
      }
      const shortcode = shortcodeFrom(canonical);
      if (!shortcode) {
        throw seraError('UNSUPPORTED_SOURCE', {
          message: 'Open a single post on Instagram, then send it.',
          detail: 'import: the link is not a post',
        });
      }
      if (request.node.code !== undefined && request.node.code !== shortcode) {
        throw seraError('INVALID_URL', {
          message: "That post doesn't match the page it was sent from.",
          hint: 'Reload the post on Instagram and send it again.',
          detail: 'import: the shortcode does not match the link',
        });
      }
      const count = slideCount(request.node);
      if (count > this.config.maxItemsPerJob) {
        throw seraError('TOO_LARGE', {
          message: `A single download can include at most ${this.config.maxItemsPerJob} items.`,
          detail: `import: ${count} slides`,
        });
      }
      const slides = slidesFrom(request.node, count);
      if (!slides.length) {
        throw seraError('MEDIA_UNAVAILABLE', {
          message: 'That post has no photos or videos to download.',
          detail: 'import: no usable media',
        });
      }

      const entries = slides.map((slide) => slide.entry);
      assertCdnHosts(
        [
          ...entries.map((entry) => entry.url),
          ...slides.flatMap((slide) => (slide.thumbnailUrl ? [slide.thumbnailUrl] : [])),
        ],
        this.importHosts,
      );

      const { ttlSeconds, expiresAt } = computeImportLifetime(
        entries,
        this.config.optionTtlSeconds,
        now,
      );
      const { title, author } = titleFor(request.node);
      const resolved = mediaFromImport({
        url: canonical.toString(),
        title,
        ...(author ? { author } : {}),
        entries,
      });

      const authorUrl = authorUrlFor(request.node);
      const cover = slides[0]?.thumbnailUrl;
      const presented: ResolvedMedia = {
        ...resolved,
        ...(authorUrl ? { authorUrl } : {}),
        ...(cover ? { thumbnailUrl: cover } : {}),
        items: resolved.items.map((item, index) => {
          const slide = slides[index];
          return {
            ...item,
            ...(slide ? { title: slide.title } : {}),
            ...(slide?.thumbnailUrl ? { thumbnailUrl: slide.thumbnailUrl } : {}),
          };
        }),
      };

      const info = this.toMediaInfo(presented, {
        ttlSeconds,
        imported: {
          entries,
          title,
          ...(author ? { author } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        },
      });
      if (info.id.length > MAX_INFO_TOKEN_LENGTH) {
        throw seraError('TOO_LARGE', {
          message: 'That post is too large to download in one go.',
          detail: `import: a resolution token of ${info.id.length} characters`,
        });
      }

      this.logger.info(
        {
          ...(requestId ? { requestId } : {}),
          provider: provider.id,
          source,
          strategy: 'visitor-browser',
          mediaType: resolved.type,
          mediaKinds: [...new Set(entries.map((entry) => entry.kind))],
          items: entries.length,
          ttlSeconds,
          durationMs: Date.now() - started,
        },
        'imported',
      );
      return info;
    } catch (error) {
      const failure = SeraError.from(error);
      this.logger.info(
        {
          ...(requestId ? { requestId } : {}),
          provider: 'instagram',
          source,
          strategy: 'visitor-browser',
          errorCode: failure.code,
          detail: failure.detail,
        },
        'import refused',
      );
      throw failure;
    }
  }

  async resolveCanonical(
    canonical: URL,
    providerId: string,
    signal?: AbortSignal,
    context?: ResolveContext,
  ): Promise<ResolvedMedia> {
    if (
      this.denylist.isBlocked(canonical).blocked ||
      hostMatchesAny(canonical.hostname, this.config.blockedHosts)
    ) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
    }
    const cached = this.lookupCache(providerId, canonical.toString(), context?.referer);
    if (cached) {
      context?.onHandledBy?.(cached.handledBy ? `${cached.handledBy} (cached)` : 'cache');
      return cached.media;
    }
    if (!this.config.allowPrivateAddresses) {
      await this.egress.assertPublicDestination(canonical);
    }
    return (await this.route(canonical, providerId, signal, context)).media;
  }

  private async route(
    canonical: URL,
    providerId: string,
    signal?: AbortSignal,
    context?: ResolveContext,
  ): Promise<ExtractionOutcome> {
    const provider = this.registry.get(providerId);
    if (!provider) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: `unknown provider ${providerId}` });
    }

    const cacheKey = cacheKeyFor(providerId, canonical.toString(), context?.referer);
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (!cached.remote || this.isCachedRemoteHealthy(cached, providerId)) {
        context?.onHandledBy?.(cached.handledBy ? `${cached.handledBy} (cached)` : 'cache');
        return cached;
      }
      this.cache.delete(cacheKey);
    }

    const resolvedOutcome = await this.inFlightResolves.run(
      cacheKey,
      async (coalescedSignal) => {
        const outcome = await this.router.resolve(canonical, providerId, coalescedSignal, context);
        const sanitizedMedia = outcome.remote
          ? sanitizeRemoteMedia(outcome.media, providerId, canonical, this.config, (target) =>
              this.isBlocked(target),
            )
          : outcome.media;
        const preferredNodeId =
          outcome.remote && outcome.handledBy && outcome.handledBy !== 'server'
            ? outcome.handledBy
            : undefined;
        const media: ResolvedMedia = {
          ...sanitizedMedia,
          ...(outcome.remote
            ? {
                remoteBackend: outcome.backend,
                ...(preferredNodeId ? { preferredNodeId } : {}),
              }
            : { remoteBackend: undefined, preferredNodeId: undefined }),
        };

        if (!media.items.length) throw seraError('MEDIA_UNAVAILABLE');
        const usesYtdlp = media.items.some((item) =>
          item.plans.some((plan) => plan.fetch.via === 'ytdlp'),
        );
        const withMedia: ExtractionOutcome = {
          ...outcome,
          media,
          ...(usesYtdlp && outcome.rawInfoJson
            ? {
                rawInfoJson: outcome.rawInfoJson,
                ...(outcome.rawInfoUrl ? { rawInfoUrl: outcome.rawInfoUrl } : {}),
              }
            : { rawInfoJson: undefined, rawInfoUrl: undefined }),
        };
        this.cache.set(cacheKey, withMedia);
        if (!outcome.remote && media.url !== canonical.toString()) {
          let allowSecondary = false;
          try {
            const parsedMediaUrl = new URL(media.url);
            if (!this.isBlocked(parsedMediaUrl)) {
              allowSecondary =
                providerId === 'generic'
                  ? parsedMediaUrl.origin === canonical.origin
                  : provider.canHandle(parsedMediaUrl, stripWww(parsedMediaUrl.hostname));
            }
          } catch {
            allowSecondary = false;
          }
          if (allowSecondary) {
            this.cache.set(cacheKeyFor(providerId, media.url, context?.referer), withMedia);
          }
        }
        return withMedia;
      },
      signal,
    );
    if (resolvedOutcome.handledBy) {
      context?.onHandledBy?.(resolvedOutcome.handledBy);
    }
    return resolvedOutcome;
  }

  private isCachedRemoteHealthy(cached: ExtractionOutcome, providerId: string): boolean {
    if (!cached.remote) return true;
    const hasHealthyFallback = this.remoteBackends().some(
      (backend) =>
        backend.isHealthy() &&
        backend.id === cached.backend &&
        (backend.providers.length === 0 ||
          backend.providers.includes('*') ||
          backend.providers.includes('all') ||
          backend.providers.includes(providerId)),
    );
    if (hasHealthyFallback) return true;
    const feature = this.registry.get(providerId)?.nodeSession;
    if (feature && cached.backend === feature) {
      return this.sessionBackend?.(feature, providerId)?.isHealthy() === true;
    }
    return this.sessionBackend?.(cached.backend as NodeFeature, providerId)?.isHealthy() === true;
  }

  getCached(providerId: string, url: string): ExtractionOutcome | undefined {
    const key = `${providerId}|${url}`;
    const cached = this.cache.get(key);
    if (!cached) return undefined;
    if (cached.remote && !this.isCachedRemoteHealthy(cached, providerId)) {
      this.cache.delete(key);
      return undefined;
    }
    return cached;
  }

  setCached(providerId: string, url: string, outcome: ExtractionOutcome): void {
    this.cache.set(`${providerId}|${url}`, outcome);
  }

  clearCache(): void {
    this.cache.clear();
  }

  cacheSize(): number {
    return this.cache.size;
  }

  private async runProvider(
    canonical: URL,
    providerId: string,
    signal?: AbortSignal,
    options: { allowDegraded?: boolean; referer?: string; hasResidentialFallback?: boolean } = {},
  ): Promise<
    | ResolvedMedia
    | { readonly media: ResolvedMedia; readonly rawInfoJson?: string; readonly rawInfoUrl?: string }
  > {
    const provider = this.registry.get(providerId);
    if (!provider) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: `unknown provider ${providerId}` });
    }
    let capturedRawInfo: { readonly rawInfoJson: string; readonly rawInfoUrl: string } | undefined;
    const resetRawInfo = (): void => {
      capturedRawInfo = undefined;
    };
    const baseContext = this.providerContext(signal, options.referer);
    const urlValidation = {
      allowPrivateAddresses: this.config.allowPrivateAddresses,
      blockedHosts: this.config.blockedHosts,
      ...(baseContext.allowUrl ? { allowUrl: baseContext.allowUrl } : {}),
    };
    const context: ProviderContext = {
      ...baseContext,
      ...(options.hasResidentialFallback ? { hasResidentialFallback: true } : {}),
      resetRawInfo,
      probe: async (url, probeOptions) => {
        capturedRawInfo = undefined;
        const info = await baseContext.probe(url, probeOptions);
        if (info._rawJson && !probeOptions?.flatPlaylist) {
          const rawInfoUrl = validateProviderUrl(str(info.webpage_url), urlValidation) ?? url;
          capturedRawInfo = { rawInfoJson: info._rawJson, rawInfoUrl };
        }
        return info;
      },
    };
    const effectiveContext = options.allowDegraded ? { ...context, allowDegraded: true } : context;
    const media = await provider.resolve(canonical, effectiveContext);
    if (providerId === 'direct') {
      const ext = urlExtension(canonical);
      const contentType =
        typeof media.metadata?.contentType === 'string'
          ? media.metadata.contentType.toLowerCase()
          : '';
      if (
        ext === 'm3u8' ||
        ext === 'mpd' ||
        contentType.includes('mpegurl') ||
        contentType.includes('dash+xml')
      ) {
        const firstPlan = media.items[0]?.plans[0];
        const targetUrl =
          firstPlan?.fetch.via === 'ytdlp' && firstPlan.fetch.target
            ? firstPlan.fetch.target
            : canonical.toString();
        const { item, inspection } = await buildManifestItem(targetUrl, effectiveContext, 0, {
          ...(ext ? { fallbackExtension: ext } : {}),
          rethrowUnsupported: true,
        });
        const enriched: ResolvedMedia = {
          ...media,
          ...(inspection?.duration !== undefined ? { duration: inspection.duration } : {}),
          items: [
            {
              ...item,
              ...(media.items[0]?.title ? { title: media.items[0].title } : {}),
            },
          ],
          metadata: {
            ...media.metadata,
            manifestKind: inspection?.kind ?? (ext === 'mpd' ? 'dash' : 'hls'),
          },
        };
        return enriched;
      }
    }
    return capturedRawInfo
      ? { media, rawInfoJson: capturedRawInfo.rawInfoJson, rawInfoUrl: capturedRawInfo.rawInfoUrl }
      : media;
  }

  private providerContext(signal?: AbortSignal, referer?: string): ProviderContext {
    const allowCandidate = (candidate: URL) =>
      !hostMatchesAny(candidate.hostname, this.config.blockedHosts) &&
      !this.denylist.isBlocked(candidate).blocked;
    const allowUrl = (candidate: string | URL): URL => {
      const { url: parsed } = parseUserUrl(
        typeof candidate === 'string' ? candidate : candidate.toString(),
        { allowPrivateAddresses: this.config.allowPrivateAddresses },
      );
      if (!allowCandidate(parsed)) {
        throw seraError('UNSUPPORTED_SOURCE', { detail: 'Host or URL is blocked' });
      }
      return parsed;
    };
    return {
      config: this.config,
      logger: this.logger,
      ...(signal ? { signal } : {}),
      ...(referer ? { referer } : {}),
      allowUrl,
      egressProxy: (target, upstreamProxy) => this.egressProxy(target, upstreamProxy),
      dispatcher: this.dispatcher,
      resolveEmbedded: async (embeddedUrl, embedOptions) => {
        const checked = allowUrl(embeddedUrl);
        if (!this.config.allowPrivateAddresses) {
          await this.egress.assertPublicDestination(checked);
        }
        const detected = this.registry.detect(checked);
        if (!detected || detected.id === 'generic' || detected.id === 'direct') {
          return undefined;
        }
        const normalized = normalizeUrl(normalizeForProvider(detected, checked));
        if (this.isBlocked(normalized)) {
          throw seraError('UNSUPPORTED_SOURCE', { detail: 'Host or URL is blocked' });
        }
        if (!this.config.allowPrivateAddresses && normalized.hostname !== checked.hostname) {
          await this.egress.assertPublicDestination(normalized);
        }
        const safeReferer = embedOptions?.referer
          ? sanitizeFetchHeaders(
              { referer: embedOptions.referer },
              {
                allowPrivateAddresses: this.config.allowPrivateAddresses,
                blockedHosts: this.config.blockedHosts,
                allowUrl,
              },
            )?.referer
          : undefined;
        const outcome = await this.route(
          normalized,
          detected.id,
          signal,
          safeReferer ? { referer: safeReferer } : undefined,
        );
        return outcome.media;
      },
      sniffPage: async (targetUrl) => {
        if (!this.config.browserSniff.enabled) {
          return { drmProtected: false, media: [], embeds: [], unavailableReason: 'disabled' };
        }
        const upstream = this.config.proxyFor('generic');
        const proxyUrl = await this.egressProxy(targetUrl, upstream);
        return sniffPageMedia(targetUrl, {
          proxyUrl,
          enabled: this.config.browserSniff.enabled,
          ...(this.config.browserSniff.executablePath
            ? { executablePath: this.config.browserSniff.executablePath }
            : {}),
          timeoutMs: this.config.browserSniff.timeoutMs,
          maxConcurrent: this.config.browserSniff.maxConcurrent,
          noSandbox: this.config.browserSniff.noSandbox,
          allowPrivateAddresses: this.config.allowPrivateAddresses,
          allowUrl,
          ...(this.browserLauncher ? { launcher: this.browserLauncher } : {}),
          ...(signal ? { signal } : {}),
        });
      },
      probe: (url, options) => this.probeImpl(url, { ...options, ...(signal ? { signal } : {}) }),
      fetchText: async (url, maxBytes, options) => {
        const response = await safeFetch(url, {
          dispatcher: this.dispatcher,
          timeoutMs: options?.timeoutMs ?? this.config.resolveTimeoutSeconds * 1000,
          maxBytes: maxBytes ?? 2 * 1024 * 1024,
          allowUrl: allowCandidate,
          allowPrivateAddresses: this.config.allowPrivateAddresses,
          ...(options?.headers ? { headers: options.headers } : {}),
          ...(options?.keepCookies ? { keepCookies: true } : {}),
          ...(signal ? { signal } : {}),
        });
        if (response.status >= 400) {
          throw seraError(response.status === 404 ? 'MEDIA_UNAVAILABLE' : 'NETWORK_ERROR', {
            detail: `GET ${response.status}`,
          });
        }
        return { body: response.body.toString('utf8'), url: response.url };
      },
      head: async (url, options) => {
        const timeoutMs = options?.timeoutMs ?? this.config.resolveTimeoutSeconds * 1000;
        const response = await safeFetch(url, {
          dispatcher: this.dispatcher,
          method: 'HEAD',
          timeoutMs,
          maxBytes: 1,
          allowUrl: allowCandidate,
          allowPrivateAddresses: this.config.allowPrivateAddresses,
          ...(options?.headers ? { headers: options.headers } : {}),
          ...(signal ? { signal } : {}),
        });
        if (response.status === 405 || response.status === 403 || response.status === 501) {
          const opened = await safeOpen(url, {
            dispatcher: this.dispatcher,
            method: 'GET',
            headers: { ...(options?.headers ?? {}), range: 'bytes=0-0' },
            timeoutMs,
            allowUrl: allowCandidate,
            allowPrivateAddresses: this.config.allowPrivateAddresses,
            ...(signal ? { signal } : {}),
          });
          discard(opened.body);
          const rangeContentType = header(opened.headers, 'content-type');
          const rangeDisposition = header(opened.headers, 'content-disposition');
          const rangeTotal = parseContentRangeTotal(header(opened.headers, 'content-range'));
          const fallbackLen =
            opened.status === 200 ? Number(header(opened.headers, 'content-length')) : NaN;
          const length =
            rangeTotal ??
            (Number.isFinite(fallbackLen) && fallbackLen > 0 ? fallbackLen : undefined);
          return {
            status: opened.status === 206 ? 200 : opened.status,
            ...(rangeContentType ? { contentType: rangeContentType } : {}),
            ...(length !== undefined ? { contentLength: length } : {}),
            ...(rangeDisposition ? { contentDisposition: rangeDisposition } : {}),
            usedRangeFallback: true,
            url: opened.url,
          };
        }
        const contentType = header(response.headers, 'content-type');
        const contentDisposition = header(response.headers, 'content-disposition');
        const length = Number(header(response.headers, 'content-length'));
        return {
          status: response.status,
          ...(contentType ? { contentType } : {}),
          ...(Number.isFinite(length) && length > 0 ? { contentLength: length } : {}),
          ...(contentDisposition ? { contentDisposition } : {}),
          url: response.url,
        };
      },
      open: async (url, options) => {
        return safeOpen(url, {
          dispatcher: this.dispatcher,
          method: options?.method ?? 'GET',
          followRedirects: options?.followRedirects ?? true,
          timeoutMs: options?.timeoutMs ?? this.config.resolveTimeoutSeconds * 1000,
          allowUrl: allowCandidate,
          allowPrivateAddresses: this.config.allowPrivateAddresses,
          ...(options?.headers ? { headers: options.headers } : {}),
          ...(options?.signal ? { signal: options.signal } : signal ? { signal } : {}),
        });
      },
    };
  }

  toMediaInfo(
    resolved: ResolvedMedia,
    options: { readonly ttlSeconds?: number; readonly imported?: ImportedSignature } = {},
  ): MediaInfo {
    return buildMediaInfo(resolved, this.config, options);
  }

  streamPath(
    url: string,
    container: DownloadOption['container'],
    filename: string,
    provider: string,
    kind: DownloadOption['kind'],
    ttl = this.config.optionTtlSeconds,
    headers?: FetchHeaders,
  ): string {
    return signStreamPath(
      this.config.secret,
      url,
      container,
      filename,
      provider,
      kind,
      ttl,
      headers,
    );
  }

  verifyStreamToken(token: string): VerifiedStreamTarget {
    return verifySignedStreamToken(token, this.config, this.denylist);
  }

  thumbnailPath(url: string): string {
    return signThumbnailPath(this.config.secret, url, this.config.optionTtlSeconds);
  }

  verifyThumbnailToken(token: string): string {
    return verifySignedThumbnailToken(token, this.config, this.denylist);
  }

  verifyInfoId(infoId: string, now = Date.now()): InfoTokenPayload {
    return verifySignedInfoId(infoId, this.config.secret, this.importHosts, now);
  }

  verifyOptionId(optionId: string): OptionTokenPayload {
    return verifySignedOptionId(optionId, this.config.secret);
  }

  resolutionHash(url: string, provider: string, imported?: readonly ImportedEntry[]): string {
    return computeResolutionHash(this.config.secret, url, provider, imported);
  }
}

function parseContentRangeTotal(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(value.trim());
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
