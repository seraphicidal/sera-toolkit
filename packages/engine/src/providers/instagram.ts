import type { Readable } from 'node:stream';
import type { ProviderCapabilities } from '@sera/contracts/types';
import { declare } from './capabilities.js';
import type { EngineConfig } from '../config.js';
import { SeraError, seraError } from '../errors.js';
import type { ExtractionStrategy } from '../extract/strategy.js';
import {
  assertCdnHosts,
  authorUrlFor,
  coverItemFrom,
  embedUrlFor,
  extractShareRedirectFromHtml,
  INSTAGRAM_EMBED_AGENT,
  INSTAGRAM_MEDIA_HOSTS,
  INSTAGRAM_SHARE_AGENTS,
  isSharePath,
  itemsFrom,
  mediaIdFromShortcode,
  oembedFor,
  parseEmbedHtml,
  sanitizeSessionId,
  sessionHeaders,
  shortcodeFrom,
  storyMediaIdFrom,
  titleFor,
  type InstagramNode,
} from './instagram-media.js';
import { createDecompressors, discard, header, headerJoined } from '../security/http.js';
import { hostMatchesAny, validateProviderUrl } from '../security/url.js';
import { nonEmpty } from '../util/format.js';
import type { ProviderContext, ResolvedMedia } from './types.js';
import { YtdlpProvider } from './ytdlp-base.js';

const SHARE_HTML_MAX_BYTES = 256 * 1024;
const SHARE_HOP_TIMEOUT_MS = 4_000;

async function readShareRedirectFromHtmlStream(
  body: Readable,
  contentEncoding: string | undefined,
): Promise<string | undefined> {
  let decoders: ReturnType<typeof createDecompressors>;
  try {
    decoders = createDecompressors(contentEncoding);
  } catch {
    discard(body, { drain: false });
    return undefined;
  }

  let stream: Readable = body;
  const streamsToClean: Readable[] = [body];
  for (const decoder of decoders) {
    stream.on('error', (error) => {
      if (!decoder.destroyed) decoder.destroy(error);
    });
    stream = stream.pipe(decoder);
    streamsToClean.push(decoder);
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let found: string | undefined;
  try {
    for await (const chunk of stream) {
      const buf =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk), 'utf8');
      const remaining = SHARE_HTML_MAX_BYTES - total;
      if (remaining <= 0) break;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      total += slice.length;
      const candidate = extractShareRedirectFromHtml(Buffer.concat(chunks).toString('utf8'));
      if (candidate) {
        found = candidate;
        break;
      }
      if (total >= SHARE_HTML_MAX_BYTES) break;
    }
  } catch {
    found = found ?? extractShareRedirectFromHtml(Buffer.concat(chunks).toString('utf8'));
  }
  for (const s of streamsToClean) discard(s, { drain: false });
  return found ?? extractShareRedirectFromHtml(Buffer.concat(chunks).toString('utf8'));
}

const WEB_API_ANSWERS = [
  'UNSUPPORTED_MEDIA',
  'FORMAT_UNAVAILABLE',
  'LOGIN_REQUIRED',
  'AUTH_CONFIGURATION_ERROR',
  'RATE_LIMITED',
  'DATACENTER_BLOCKED',
  'BOT_DETECTION',
  'STREAM_403',
  'EXTRACTOR_BUG',
  'NETWORK_ERROR',
  'UPSTREAM_TIMEOUT',
  'SOURCE_ERROR',
] as const;

const YTDLP_FALLBACK_ANSWERS = [
  'LOGIN_REQUIRED',
  'AUTH_CONFIGURATION_ERROR',
  'RATE_LIMITED',
  'DATACENTER_BLOCKED',
  'BOT_DETECTION',
  'STREAM_403',
  'EXTRACTOR_BUG',
  'NETWORK_ERROR',
  'UPSTREAM_TIMEOUT',
  'SOURCE_ERROR',
  'UNSUPPORTED_MEDIA',
] as const;

export class InstagramProvider extends YtdlpProvider {
  readonly id = 'instagram';
  readonly label = 'Instagram';
  readonly hosts = ['instagram.com', 'instagr.am', 'ddinstagram.com'];
  override readonly priority = 20;

  override readonly capabilities: ProviderCapabilities;

  readonly nodeSession = 'instagram-session' as const;
  readonly withNodeSession: Partial<ProviderCapabilities> = { image: true, carousel: true };

  constructor(config?: EngineConfig) {
    super();
    const withSession =
      config?.instagram.configured === true &&
      sanitizeSessionId(config.instagram.sessionId).length > 0;
    this.capabilities = declare({
      image: withSession,
      carousel: withSession,
      authenticatedMode: true,
      browserImport: true,
      ...(withSession ? {} : { authRequiredFor: ['photo posts', 'carousels'] }),
    });
  }

  override normalize(url: URL): URL {
    const out = new URL(url.toString());
    out.hostname = 'www.instagram.com';
    out.protocol = 'https:';
    out.searchParams.delete('img_index');
    return out;
  }

  protected override wantsPlaylist(url: URL): boolean {
    return Boolean(shortcodeFrom(url)) || isSharePath(url);
  }

  private validateShareCandidate(rawTarget: string, base: URL, context: ProviderContext): URL {
    let candidate: URL;
    try {
      candidate = new URL(rawTarget, base);
    } catch {
      throw seraError('INVALID_URL', { detail: 'instagram: malformed share redirect' });
    }
    if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
      throw seraError('BLOCKED_ADDRESS', {
        detail: `instagram: share redirect to ${candidate.protocol}`,
      });
    }
    if (candidate.port !== '' && candidate.port !== '80' && candidate.port !== '443') {
      throw seraError('BLOCKED_ADDRESS', {
        detail: `instagram: share redirect to port ${candidate.port}`,
      });
    }
    if (hostMatchesAny(candidate.hostname, context.config.blockedHosts)) {
      throw seraError('BLOCKED_ADDRESS', { detail: 'instagram: share redirect to blocked host' });
    }
    try {
      context.allowUrl?.(candidate);
    } catch (error) {
      if (error instanceof SeraError) throw error;
      throw seraError('BLOCKED_ADDRESS', {
        detail: 'instagram: share redirect blocked',
        cause: error,
      });
    }
    if (!hostMatchesAny(candidate.hostname, this.hosts)) {
      throw seraError('UNSUPPORTED_SOURCE', {
        message: 'That share link does not point to an Instagram post.',
        detail: `instagram: share redirect left instagram (${candidate.hostname})`,
      });
    }
    return candidate;
  }

  private async expandShareLink(url: URL, context: ProviderContext): Promise<URL> {
    if (!context.open) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'instagram: no open helper for share link' });
    }
    let current = url;
    for (let hop = 0; hop < 4; hop += 1) {
      let location: string | undefined;
      for (const userAgent of INSTAGRAM_SHARE_AGENTS) {
        const response = await context.open(current, {
          method: 'GET',
          followRedirects: false,
          timeoutMs: SHARE_HOP_TIMEOUT_MS,
          headers: {
            'user-agent': userAgent,
          },
        });
        location = header(response.headers, 'location');
        if (!location && response.status === 200) {
          location = await readShareRedirectFromHtmlStream(
            response.body,
            headerJoined(response.headers, 'content-encoding'),
          );
        } else {
          discard(response.body);
        }
        if (location) break;
        if (response.status === 429) {
          throw seraError('RATE_LIMITED', { detail: 'instagram: share link returned GET 429' });
        }
        if (response.status !== 200) break;
      }

      if (!location) break;

      const candidate = this.validateShareCandidate(location, current, context);

      if (candidate.pathname.toLowerCase().startsWith('/accounts/login')) {
        const nextParam = candidate.searchParams.get('next');
        if (nextParam) {
          let fromNext: URL | undefined;
          try {
            fromNext = this.validateShareCandidate(
              nextParam,
              new URL('https://www.instagram.com/'),
              context,
            );
          } catch (error) {
            if (error instanceof SeraError && error.code === 'BLOCKED_ADDRESS') throw error;
          }
          if (fromNext) {
            if (shortcodeFrom(fromNext) || storyMediaIdFrom(fromNext)) {
              return this.normalize(fromNext);
            }
            if (isSharePath(fromNext)) {
              current = this.normalize(fromNext);
              continue;
            }
          }
        }
        break;
      }

      if (shortcodeFrom(candidate) || storyMediaIdFrom(candidate)) {
        return this.normalize(candidate);
      }
      if (!isSharePath(candidate)) break;
      current = this.normalize(candidate);
    }

    throw seraError('UNSUPPORTED_SOURCE', {
      message: 'That Instagram share link did not resolve to a post.',
      detail: 'instagram: share link did not redirect to a shortcode',
    });
  }

  private async viaSession(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    const cleanSession = sanitizeSessionId(context.config.instagram.sessionId);
    if (!cleanSession) {
      throw seraError('PROVIDER_AUTH_REQUIRED', { detail: 'instagram: empty session id' });
    }

    const shortcode = shortcodeFrom(url);
    const mediaId = shortcode ? mediaIdFromShortcode(shortcode) : storyMediaIdFrom(url);
    if (!mediaId) throw seraError('UNSUPPORTED_SOURCE', { detail: 'instagram: no shortcode' });

    const endpoint = new URL(`https://www.instagram.com/api/v1/media/${mediaId}/info/`);
    let body: string;
    try {
      const response = await context.fetchText(endpoint, 4 * 1024 * 1024, {
        headers: sessionHeaders(cleanSession),
        keepCookies: true,
      });
      body = response.body;
    } catch (error) {
      const failure = SeraError.from(error);
      if (failure.detail === 'GET 401' || failure.detail === 'GET 403') {
        throw seraError('PROVIDER_AUTH_REQUIRED', {
          message: 'Instagram rejected the configured session.',
          hint: 'Refresh SERA_INSTAGRAM_SESSION_ID with an active Instagram web session.',
          detail: `instagram: session endpoint returned ${failure.detail}`,
          cause: failure,
        });
      }
      if (failure.detail === 'GET 429') {
        throw seraError('RATE_LIMITED', {
          detail: 'instagram: session endpoint returned GET 429',
          cause: failure,
        });
      }
      if (failure.code === 'TOO_LARGE') {
        throw seraError('PROVIDER_AUTH_REQUIRED', {
          message: 'Instagram rejected the configured session.',
          hint: 'Refresh SERA_INSTAGRAM_SESSION_ID with an active Instagram web session.',
          detail: 'instagram: session endpoint returned oversized response',
          cause: failure,
        });
      }
      throw failure;
    }

    let parsed: {
      items?: readonly InstagramNode[];
      status?: string;
      message?: string;
      require_login?: boolean;
      requires_login?: boolean;
    };
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch (cause) {
      throw seraError('PROVIDER_AUTH_REQUIRED', {
        detail: 'instagram: session endpoint did not return JSON',
        cause,
      });
    }

    if (parsed.require_login || parsed.requires_login || parsed.status === 'fail') {
      const msg = nonEmpty(parsed.message) ?? 'login_required';
      if (/wait|rate|limit/i.test(msg)) {
        throw seraError('RATE_LIMITED', { detail: `instagram: ${msg}` });
      }
      throw seraError('PROVIDER_AUTH_REQUIRED', {
        message: 'Instagram rejected the configured session.',
        hint: 'Refresh SERA_INSTAGRAM_SESSION_ID with an active Instagram web session.',
        detail: `instagram: ${msg}`,
      });
    }

    const node = parsed.items?.[0];
    if (!node) throw seraError('UNSUPPORTED_SOURCE', { detail: 'instagram: no media in response' });

    const items = itemsFrom(node, context.config.maxItemsPerJob);
    if (!items.length) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'instagram: post had no usable media' });
    }

    const mediaUrls: string[] = [];
    for (const item of items) {
      if (item.thumbnailUrl) mediaUrls.push(item.thumbnailUrl);
      for (const plan of item.plans) {
        if (plan.fetch.via === 'direct') mediaUrls.push(plan.fetch.url);
      }
    }
    assertCdnHosts(mediaUrls, INSTAGRAM_MEDIA_HOSTS);

    const { title, author } = titleFor(node);
    const authorUrl = authorUrlFor(node);
    return {
      provider: this.id,
      providerLabel: this.label,
      url: url.toString(),
      type: items.length > 1 ? 'collection' : 'single',
      title,
      ...(author ? { author } : {}),
      ...(authorUrl ? { authorUrl } : {}),
      ...(items[0]?.thumbnailUrl ? { thumbnailUrl: items[0].thumbnailUrl } : {}),
      items,
      metadata: { items: String(items.length), source: 'web-api', extractionStrategy: 'web-api' },
    };
  }

  private async viaEmbed(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    const shortcode = shortcodeFrom(url);
    if (!shortcode) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'instagram: no shortcode for embed' });
    }
    let body: string;
    try {
      ({ body } = await context.fetchText(embedUrlFor(shortcode), 2 * 1024 * 1024, {
        headers: { 'user-agent': INSTAGRAM_EMBED_AGENT },
      }));
    } catch (error) {
      const failure = SeraError.from(error);
      if (failure.code === 'TOO_LARGE') {
        throw seraError('MEDIA_UNAVAILABLE', {
          detail: 'instagram: embed page exceeded size limit',
          cause: failure,
        });
      }
      throw failure;
    }
    const parsed = parseEmbedHtml(body, url, INSTAGRAM_MEDIA_HOSTS);
    if (!parsed) {
      throw seraError('MEDIA_UNAVAILABLE', { detail: 'instagram: embed carried no media' });
    }
    return parsed;
  }

  private async viaOembed(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    const oembed = await oembedFor(url, (endpoint, maxBytes) =>
      context.fetchText(endpoint, maxBytes),
    );
    const item = coverItemFrom(oembed);
    if (!item) {
      throw seraError('MEDIA_UNAVAILABLE', { detail: 'instagram: oembed carried no thumbnail' });
    }

    const author = oembed.author_name;
    const authorUrl = validateProviderUrl(oembed.author_url, {
      allowPrivateAddresses: context.config.allowPrivateAddresses,
      blockedHosts: context.config.blockedHosts,
      ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
    });
    return {
      provider: this.id,
      providerLabel: this.label,
      url: url.toString(),
      type: 'single',
      title: nonEmpty(oembed.title) ?? `Post by ${author ?? 'an Instagram account'}`,
      ...(author ? { author } : {}),
      ...(authorUrl ? { authorUrl } : {}),
      thumbnailUrl: item.thumbnailUrl!,
      items: [item],
      metadata: { source: 'oembed', degraded: 'cover-image' },
    };
  }

  protected override strategies(url: URL, context: ProviderContext): readonly ExtractionStrategy[] {
    const embedStrategy: ExtractionStrategy = {
      id: 'embed',
      label: 'the public Instagram embed page',
      degraded: true,
      run: (target, ctx) => this.viaEmbed(target, ctx),
    };
    const oembedStrategy: ExtractionStrategy = {
      id: 'oembed',
      label: 'the cover image Instagram publishes for embeds',
      degraded: true,
      run: (target, ctx) => this.viaOembed(target, ctx),
    };

    const hasSession =
      context.config.instagram.configured &&
      sanitizeSessionId(context.config.instagram.sessionId).length > 0;
    if (context.allowDegraded && !hasSession) {
      return [embedStrategy, oembedStrategy];
    }

    const preferWebApi = hasSession;

    const ytdlpStrategy: ExtractionStrategy = {
      id: 'ytdlp',
      label: 'the extractor',
      ...(preferWebApi ? { answers: YTDLP_FALLBACK_ANSWERS } : {}),
      run: (target, ctx) => this.runExtractor(target, ctx),
    };
    const webApiStrategy: ExtractionStrategy = {
      id: 'web-api',
      label: "Instagram's web API, with the operator's session",
      available: (ctx) =>
        ctx.config.instagram.configured &&
        sanitizeSessionId(ctx.config.instagram.sessionId).length > 0,
      ...(preferWebApi ? {} : { answers: WEB_API_ANSWERS }),
      run: (target, ctx) => this.viaSession(target, ctx),
    };

    return preferWebApi
      ? [webApiStrategy, ytdlpStrategy, embedStrategy, oembedStrategy]
      : [ytdlpStrategy, webApiStrategy, embedStrategy, oembedStrategy];
  }

  override async resolve(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    const target = isSharePath(url) ? await this.expandShareLink(url, context) : url;
    try {
      return await super.resolve(target, context);
    } catch (error) {
      const failure = SeraError.from(error);
      const lowerDetail = failure.detail?.toLowerCase() ?? '';
      const noVideoFormats =
        failure.code === 'MEDIA_UNAVAILABLE' &&
        (lowerDetail.includes('no video formats found') ||
          lowerDetail.includes('no formats found'));
      if (failure.code !== 'UNSUPPORTED_SOURCE' && !noVideoFormats) throw failure;
      const hasSession =
        context.config.instagram.configured &&
        sanitizeSessionId(context.config.instagram.sessionId).length > 0;
      if (hasSession) {
        throw seraError('PROVIDER_AUTH_REQUIRED', {
          message: 'Instagram could not load that post with the configured session.',
          hint: 'The post may be private, removed, or the Instagram session may need to be refreshed.',
          detail: failure.detail ?? 'instagram: no media in post',
        });
      }
      throw seraError('PROVIDER_AUTH_REQUIRED', {
        message: 'Instagram photo posts need an account, and this server does not have one.',
        hint: 'Reels and video posts work. A photo post can still be sent to SERA from your own browser, where you are already signed in to Instagram.',
        detail: failure.detail ?? 'instagram: no video in post',
      });
    }
  }
}
