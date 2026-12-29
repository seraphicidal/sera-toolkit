import { createHash, createHmac } from 'node:crypto';
import { MAX_INFO_TOKEN_LENGTH } from '@sera/contracts';
import type { DownloadOption, MediaInfo, MediaItem } from '@sera/contracts/types';
import type { EngineConfig } from './config.js';
import { seraError } from './errors.js';
import {
  assertCdnHosts,
  cdnExpiry,
  importExpired,
  isImportedEntries,
  type ImportedEntry,
  type MediaHostPolicy,
} from './providers/instagram-media.js';
import {
  planKey,
  sanitizeFetchHeaders,
  type DownloadPlan,
  type FetchHeaders,
  type ResolvedItem,
  type ResolvedMedia,
} from './providers/types.js';
import type { Denylist } from './security/denylist.js';
import { hostMatchesAny, parseUserUrl, validateProviderUrl } from './security/url.js';
import { DIRECT_STREAM_CDN_HOSTS } from './util/media-constants.js';
import { readToken, signToken, verifyToken } from './util/tokens.js';

export interface OptionTokenPayload {
  readonly h: string;
  readonly i: number;
  readonly s?: string;
  readonly k: string;
  readonly d?: number;
}

export interface InfoTokenPayload {
  readonly u: string;
  readonly p: string;
  readonly o?: 'visitor';
  readonly m?: readonly ImportedEntry[];
  readonly t?: string;
  readonly a?: string;
  readonly x?: number;
}

interface ThumbTokenPayload {
  readonly t: string;
}

interface StreamTokenPayload {
  readonly st: 1;
  readonly u: string;
  readonly c: DownloadOption['container'];
  readonly f: string;
  readonly p: string;
  readonly k: DownloadOption['kind'];
  readonly hd?: FetchHeaders;
}

export interface VerifiedStreamTarget {
  readonly url: string;
  readonly container: DownloadOption['container'];
  readonly filename: string;
  readonly provider: string;
  readonly kind: DownloadOption['kind'];
  readonly headers?: FetchHeaders;
}

export interface ImportedSignature {
  readonly entries: readonly ImportedEntry[];
  readonly title: string;
  readonly author?: string;
  readonly expiresAt?: number;
}

const IMPORT_UNSIGNED_TTL_SECONDS = 600;
const IMPORT_MIN_REMAINING_SECONDS = 60;
const NUL = Buffer.alloc(1);

function importDigest(entries: readonly ImportedEntry[]): string {
  const canonical = entries.map((entry) => [
    entry.s,
    entry.kind,
    entry.url,
    entry.w ?? null,
    entry.h ?? null,
    entry.container,
    entry.d ?? null,
  ]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url');
}

export function computeResolutionHash(
  secret: Buffer,
  url: string,
  provider: string,
  imported?: readonly ImportedEntry[],
): string {
  const hmac = createHmac('sha256', secret).update(`${provider}\u0000${url}`);
  if (imported) hmac.update(NUL).update('visitor').update(NUL).update(importDigest(imported));
  return hmac.digest('base64url').slice(0, 22);
}

export function computeImportLifetime(
  entries: readonly ImportedEntry[],
  optionTtlSeconds: number,
  now: number,
): { ttlSeconds: number; expiresAt?: number } {
  const nowSeconds = Math.floor(now / 1000);
  const known = entries
    .map((entry) => cdnExpiry(entry.url))
    .filter((expiry): expiry is number => expiry !== undefined);
  const expiresAt = known.length ? Math.min(...known) : undefined;

  if (expiresAt !== undefined && expiresAt - nowSeconds < IMPORT_MIN_REMAINING_SECONDS) {
    throw importExpired('import: the media links have expired, or are about to');
  }

  const bounds = [optionTtlSeconds];
  if (expiresAt !== undefined) bounds.push(expiresAt - nowSeconds);
  if (known.length < entries.length) bounds.push(IMPORT_UNSIGNED_TTL_SECONDS);
  return {
    ttlSeconds: Math.min(...bounds),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function isAllowlistedDirectStreamUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return hostMatchesAny(parsed.hostname, DIRECT_STREAM_CDN_HOSTS);
  } catch {
    return false;
  }
}

function directStreamTargetForPlan(
  resolved: ResolvedMedia,
  plan: DownloadPlan,
): { readonly url: string; readonly headers?: FetchHeaders } | undefined {
  if (plan.requiresConversion || plan.convert) return undefined;

  let url: string | undefined;
  let headers: FetchHeaders | undefined;

  if (plan.fetch.via === 'direct') {
    url = plan.fetch.url;
    headers = plan.fetch.headers;
  } else if (
    plan.fetch.via === 'ytdlp' &&
    plan.directUrl &&
    !plan.fetch.merge &&
    !plan.fetch.remux &&
    !plan.fetch.audio
  ) {
    url = plan.directUrl;
    headers = plan.fetch.headers;
  }

  if (!url) return undefined;
  if (resolved.remoteBackend && !isAllowlistedDirectStreamUrl(url)) {
    return undefined;
  }
  return { url, ...(headers ? { headers } : {}) };
}

export function signStreamPath(
  secret: Buffer,
  url: string,
  container: DownloadOption['container'],
  filename: string,
  provider: string,
  kind: DownloadOption['kind'],
  ttl: number,
  headers?: FetchHeaders,
): string {
  const token = signToken<StreamTokenPayload>(
    {
      st: 1,
      u: url,
      c: container,
      f: filename,
      p: provider,
      k: kind,
      ...(headers && Object.keys(headers).length ? { hd: headers } : {}),
    },
    secret,
    ttl,
  );
  return `/api/media/stream/${encodeURIComponent(token)}`;
}

export function signThumbnailPath(secret: Buffer, url: string, ttl: number): string {
  const token = signToken<ThumbTokenPayload>({ t: url }, secret, ttl);
  return `/api/thumb/${encodeURIComponent(token)}`;
}

export function verifySignedStreamToken(
  token: string,
  config: EngineConfig,
  denylist: Denylist,
): VerifiedStreamTarget {
  const payload = verifyToken<StreamTokenPayload>(token, config.secret);
  if (
    payload.st !== 1 ||
    typeof payload.u !== 'string' ||
    typeof payload.c !== 'string' ||
    typeof payload.f !== 'string' ||
    typeof payload.p !== 'string' ||
    typeof payload.k !== 'string' ||
    !/^https?:\/\//i.test(payload.u)
  ) {
    throw seraError('EXPIRED', { detail: 'malformed stream token' });
  }
  const { url } = parseUserUrl(payload.u, {
    allowPrivateAddresses: config.allowPrivateAddresses,
  });
  if (hostMatchesAny(url.hostname, config.blockedHosts)) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'host is on the deny list' });
  }
  if (denylist.isBlocked(url).blocked) {
    throw seraError('UNSUPPORTED_SOURCE', { detail: 'Blocked media host' });
  }
  const headers = sanitizeFetchHeaders(payload.hd, {
    allowPrivateAddresses: config.allowPrivateAddresses,
    blockedHosts: config.blockedHosts,
  });
  return {
    url: url.toString(),
    container: payload.c,
    filename: payload.f,
    provider: payload.p,
    kind: payload.k,
    ...(headers ? { headers } : {}),
  };
}

export function verifySignedThumbnailToken(
  token: string,
  config: EngineConfig,
  denylist: Denylist,
): string {
  const payload = verifyToken<ThumbTokenPayload>(token, config.secret);
  if (
    'u' in payload ||
    'p' in payload ||
    'h' in payload ||
    'm' in payload ||
    typeof payload.t !== 'string' ||
    !/^https?:\/\//i.test(payload.t)
  ) {
    throw seraError('NOT_FOUND', { detail: 'thumbnail token without url' });
  }
  const { url } = parseUserUrl(payload.t, {
    allowPrivateAddresses: config.allowPrivateAddresses,
  });
  if (hostMatchesAny(url.hostname, config.blockedHosts)) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'host is on the deny list' });
  }
  if (denylist.isBlocked(url).blocked) {
    throw seraError('UNSUPPORTED_SOURCE', { detail: 'Blocked thumbnail host' });
  }
  return url.toString();
}

export function verifySignedInfoId(
  infoId: string,
  secret: Buffer,
  importHosts: MediaHostPolicy,
  now = Date.now(),
): InfoTokenPayload {
  const payload = readToken<InfoTokenPayload>(infoId, secret, MAX_INFO_TOKEN_LENGTH);
  if ('h' in payload || typeof payload.u !== 'string' || typeof payload.p !== 'string') {
    throw seraError('EXPIRED', { detail: 'malformed info token' });
  }

  const imported = payload.o !== undefined || payload.m !== undefined;
  if (
    imported &&
    (payload.o !== 'visitor' || !isImportedEntries(payload.m) || typeof payload.t !== 'string')
  ) {
    throw seraError('EXPIRED', { detail: 'malformed import token' });
  }

  if (payload.e * 1000 < now) {
    throw imported
      ? importExpired('import token past its expiry')
      : seraError('EXPIRED', { detail: 'token past its expiry' });
  }

  if (payload.m) {
    assertCdnHosts(
      payload.m.map((entry) => entry.url),
      importHosts,
    );
  }
  return payload;
}

export function verifySignedOptionId(optionId: string, secret: Buffer): OptionTokenPayload {
  const payload = verifyToken<OptionTokenPayload>(optionId, secret);
  if (
    'u' in payload ||
    't' in payload ||
    typeof payload.h !== 'string' ||
    typeof payload.i !== 'number' ||
    typeof payload.k !== 'string'
  ) {
    throw seraError('EXPIRED', { detail: 'malformed option token' });
  }
  return payload;
}

export function buildMediaInfo(
  resolved: ResolvedMedia,
  config: EngineConfig,
  options: { readonly ttlSeconds?: number; readonly imported?: ImportedSignature } = {},
): MediaInfo {
  const ttl = options.ttlSeconds ?? config.optionTtlSeconds;
  const { imported } = options;
  const hash = computeResolutionHash(
    config.secret,
    resolved.url,
    resolved.provider,
    imported?.entries,
  );
  const items: MediaItem[] = resolved.items.map((item) =>
    buildMediaItem(resolved, item, config, ttl, hash),
  );

  const infoId = signToken<InfoTokenPayload>(
    {
      u: resolved.url,
      p: resolved.provider,
      ...(imported
        ? {
            o: 'visitor' as const,
            m: imported.entries,
            t: imported.title,
            ...(imported.author ? { a: imported.author } : {}),
            ...(imported.expiresAt !== undefined ? { x: imported.expiresAt } : {}),
          }
        : {}),
    },
    config.secret,
    ttl,
  );

  return {
    id: infoId,
    provider: resolved.provider,
    providerLabel: resolved.providerLabel,
    url: resolved.url,
    type: resolved.type,
    title: resolved.title,
    ...(resolved.description ? { description: resolved.description } : {}),
    ...(resolved.author ? { author: resolved.author } : {}),
    ...(resolved.authorUrl ? { authorUrl: resolved.authorUrl } : {}),
    ...(resolved.thumbnailUrl
      ? {
          thumbnail: signThumbnailPath(
            config.secret,
            resolved.thumbnailUrl,
            config.optionTtlSeconds,
          ),
        }
      : {}),
    ...(resolved.duration !== undefined ? { duration: resolved.duration } : {}),
    ...(resolved.createdAt ? { createdAt: resolved.createdAt } : {}),
    items,
    ...(resolved.metadata ? { metadata: resolved.metadata } : {}),
    expiresIn: ttl,
  };
}

function buildMediaItem(
  resolved: ResolvedMedia,
  item: ResolvedItem,
  config: EngineConfig,
  ttl: number,
  hash: string,
): MediaItem {
  const itemId = `${resolved.provider}:${item.index}`;
  const options: DownloadOption[] = item.plans.map((plan) =>
    buildDownloadOption(resolved, item, plan, itemId, config, ttl, hash),
  );

  return {
    id: itemId,
    index: item.index + 1,
    kind: item.kind,
    ...(item.title ? { title: item.title } : {}),
    ...(item.thumbnailUrl
      ? { thumbnail: signThumbnailPath(config.secret, item.thumbnailUrl, config.optionTtlSeconds) }
      : {}),
    ...(item.width ? { width: item.width } : {}),
    ...(item.height ? { height: item.height } : {}),
    ...(item.duration !== undefined ? { duration: item.duration } : {}),
    ...(item.container ? { container: item.container } : {}),
    ...(item.filesizeBytes !== undefined ? { filesizeBytes: item.filesizeBytes } : {}),
    ...(item.isLive ? { isLive: true } : {}),
    ...(item.subtitles?.length ? { subtitles: item.subtitles } : {}),
    options,
  };
}

function buildDownloadOption(
  resolved: ResolvedMedia,
  item: ResolvedItem,
  plan: DownloadPlan,
  itemId: string,
  config: EngineConfig,
  ttl: number,
  hash: string,
): DownloadOption {
  const id = signToken<OptionTokenPayload>(
    {
      h: hash,
      i: item.index,
      ...(item.sourceId ? { s: item.sourceId } : {}),
      k: planKey(plan),
      ...(item.duration !== undefined ? { d: item.duration } : {}),
    },
    config.secret,
    ttl,
  );

  const directTarget = directStreamTargetForPlan(resolved, plan);
  const streamTitle =
    item.title && item.title.length > 0
      ? item.title
      : resolved.title.length > 0
        ? resolved.title
        : resolved.provider;

  const streamUrl = directTarget
    ? signStreamPath(
        config.secret,
        directTarget.url,
        plan.container,
        streamTitle.slice(0, 120),
        resolved.provider,
        plan.kind,
        ttl,
        directTarget.headers,
      )
    : undefined;

  return {
    id,
    itemId,
    kind: plan.kind,
    container: plan.container,
    label: plan.label,
    ...(plan.detail ? { detail: plan.detail } : {}),
    ...(plan.width ? { width: plan.width } : {}),
    ...(plan.height ? { height: plan.height } : {}),
    ...(plan.fps ? { fps: plan.fps } : {}),
    ...(plan.audioBitrateKbps ? { audioBitrateKbps: plan.audioBitrateKbps } : {}),
    ...(plan.videoCodec ? { videoCodec: plan.videoCodec } : {}),
    ...(plan.audioCodec ? { audioCodec: plan.audioCodec } : {}),
    ...(plan.filesizeBytes !== undefined ? { filesizeBytes: plan.filesizeBytes } : {}),
    ...(plan.filesizeIsApproximate ? { filesizeIsApproximate: true } : {}),
    requiresConversion: plan.requiresConversion,
    recommended: plan.recommended,
    ...(streamUrl ? { streamUrl } : {}),
  };
}

export function sanitizeRemoteMedia(
  media: ResolvedMedia,
  expectedProviderId: string,
  canonical: URL,
  config: EngineConfig,
  isBlocked: (target: string | URL) => boolean,
): ResolvedMedia {
  if (media.provider !== expectedProviderId) {
    throw seraError('PROVIDER_UNAVAILABLE', {
      detail: `remote: provider mismatch (${media.provider} != ${expectedProviderId})`,
    });
  }
  const urlCheckOptions = {
    allowPrivateAddresses: config.allowPrivateAddresses,
    blockedHosts: config.blockedHosts,
    allowUrl: (candidate: string | URL) => {
      const parsed = typeof candidate === 'string' ? new URL(candidate) : candidate;
      if (isBlocked(parsed)) {
        throw seraError('UNSUPPORTED_SOURCE', { detail: 'remote: url is blocked' });
      }
      return parsed;
    },
  };
  const safeMainUrl = validateProviderUrl(media.url, urlCheckOptions);
  if (!safeMainUrl) {
    throw seraError('PROVIDER_UNAVAILABLE', { detail: 'remote: invalid media url' });
  }
  const safeThumb = media.thumbnailUrl
    ? validateProviderUrl(media.thumbnailUrl, urlCheckOptions)
    : undefined;
  const safeAuthorUrl = media.authorUrl
    ? validateProviderUrl(media.authorUrl, urlCheckOptions)
    : undefined;

  const items: ResolvedItem[] = media.items.map((item) => {
    const itemThumb = item.thumbnailUrl
      ? validateProviderUrl(item.thumbnailUrl, urlCheckOptions)
      : undefined;
    const itemFallbackThumb = item.thumbnailFallbackUrl
      ? validateProviderUrl(item.thumbnailFallbackUrl, urlCheckOptions)
      : undefined;
    const plans: DownloadPlan[] = [];
    for (const plan of item.plans) {
      const safeHeaders = sanitizeFetchHeaders(plan.fetch.headers, urlCheckOptions);
      const { directUrl: rawDirectUrl, ...restPlan } = plan;
      const validDirectUrl = rawDirectUrl
        ? validateProviderUrl(rawDirectUrl, urlCheckOptions)
        : undefined;
      if (plan.fetch.via === 'direct') {
        const validDirect = validateProviderUrl(plan.fetch.url, urlCheckOptions);
        if (!validDirect) continue;
        plans.push({
          ...restPlan,
          fetch: {
            via: 'direct',
            url: validDirect,
            ...(safeHeaders ? { headers: safeHeaders } : {}),
          },
        });
      } else {
        const { headers: _droppedHeaders, target: rawTarget, ...restYtdlp } = plan.fetch;
        if (rawTarget !== undefined) {
          const validTarget = validateProviderUrl(rawTarget, urlCheckOptions);
          if (!validTarget) continue;
          plans.push({
            ...restPlan,
            ...(validDirectUrl ? { directUrl: validDirectUrl } : {}),
            fetch: {
              ...restYtdlp,
              target: validTarget,
              ...(safeHeaders ? { headers: safeHeaders } : {}),
            },
          });
        } else {
          plans.push({
            ...restPlan,
            ...(validDirectUrl ? { directUrl: validDirectUrl } : {}),
            fetch: {
              ...restYtdlp,
              ...(safeHeaders ? { headers: safeHeaders } : {}),
            },
          });
        }
      }
    }
    if (!plans.length) {
      throw seraError('PROVIDER_UNAVAILABLE', {
        detail: 'remote: resolved item had no safe fetch plans',
      });
    }
    const {
      thumbnailUrl: _droppedThumb,
      thumbnailFallbackUrl: _droppedFallback,
      ...restItem
    } = item;
    return {
      ...restItem,
      ...(itemThumb ? { thumbnailUrl: itemThumb } : {}),
      ...(itemFallbackThumb ? { thumbnailFallbackUrl: itemFallbackThumb } : {}),
      plans,
    };
  });

  const { thumbnailUrl: _droppedMediaThumb, authorUrl: _droppedAuthorUrl, ...restMedia } = media;
  return {
    ...restMedia,
    url: canonical.toString(),
    ...(safeThumb ? { thumbnailUrl: safeThumb } : {}),
    ...(safeAuthorUrl ? { authorUrl: safeAuthorUrl } : {}),
    items,
  };
}
