import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { importRequestSchema, resolveRequestSchema } from '@sera/contracts';
import type { SeraEngine } from '@sera/engine';
import {
  header,
  hostMatchesAny,
  InFlightCoalescer,
  logSafeUrl,
  safeFetch,
  seraError,
  SeraError,
} from '@sera/engine';
import { ZodError } from 'zod';
import { abuseGuardFor, requesterSnapshotFor } from '../plugins/client.js';
import { clientAbortSignal } from '../plugins/disconnect.js';
import { formatZodError } from '../plugins/errors.js';

const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024;

const MAX_IMPORT_BODY_BYTES = 512 * 1024;

const IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

interface CachedThumbnail {
  readonly body: Buffer;
  readonly contentType: string;
  readonly expiresAt: number;
  readonly sizeBytes: number;
}

export class ThumbnailCache {
  private readonly entries = new Map<string, CachedThumbnail>();
  private readonly coalescer = new InFlightCoalescer<{ body: Buffer; contentType: string }>();
  private currentBytes = 0;

  constructor(
    private readonly maxEntries = 128,
    private readonly maxBytes = 32 * 1024 * 1024,
    private readonly ttlMs = 10 * 60_000,
  ) {}

  get(url: string, now = Date.now()): CachedThumbnail | undefined {
    const entry = this.entries.get(url);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(url);
      this.currentBytes -= entry.sizeBytes;
      return undefined;
    }
    this.entries.delete(url);
    this.entries.set(url, entry);
    return entry;
  }

  set(url: string, body: Buffer, contentType: string, now = Date.now()): void {
    const existing = this.entries.get(url);
    if (existing) {
      this.entries.delete(url);
      this.currentBytes -= existing.sizeBytes;
    }
    const sizeBytes = body.byteLength;
    if (sizeBytes > this.maxBytes) return;
    this.entries.set(url, {
      body,
      contentType,
      sizeBytes,
      expiresAt: now + this.ttlMs,
    });
    this.currentBytes += sizeBytes;
    this.evict(now);
  }

  private evict(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        this.currentBytes -= entry.sizeBytes;
      }
    }
    while (this.entries.size > this.maxEntries || this.currentBytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      const entry = this.entries.get(oldest.value);
      if (entry) this.currentBytes -= entry.sizeBytes;
      this.entries.delete(oldest.value);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.currentBytes;
  }

  coalesce(
    url: string,
    start: (signal: AbortSignal) => Promise<{ body: Buffer; contentType: string }>,
    signal?: AbortSignal,
  ): Promise<{ body: Buffer; contentType: string }> {
    return this.coalescer.run(url, start, signal);
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}

function hostOf(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function rawUrlFromBody(body: unknown): string {
  if (typeof body !== 'object' || body === null || !('url' in body)) return '';
  const candidate = (body as { url?: unknown }).url;
  return typeof candidate === 'string' ? candidate : '';
}

function describeActivityError(error: unknown): { code: string; message: string } {
  if (error instanceof ZodError) {
    return {
      code: 'VALIDATION_ERROR',
      message: formatZodError(error),
    };
  }
  const seraErr = SeraError.from(error);
  return { code: seraErr.code, message: seraErr.message };
}

export function registerMediaRoutes(app: FastifyInstance, engine: SeraEngine): void {
  const thumbnailCache = new ThumbnailCache();
  engine.denylist.onUpdate(() => thumbnailCache.clear());
  app.post(
    '/api/media/info',
    {
      config: {
        rateLimit: {
          max: engine.config.rateLimitResolvePerMinute,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const abuse = abuseGuardFor(engine, request);
      const activityId = `req_${randomUUID().replace(/-/g, '')}`;
      const startedAt = Date.now();
      const rawUrl = rawUrlFromBody(request.body);
      let requester = requesterSnapshotFor(engine, request);
      let handledBy: string | undefined;
      let recorded = false;
      let signal: AbortSignal | undefined;

      try {
        abuse.assertAllowed();

        const body = resolveRequestSchema.parse(request.body);
        signal = clientAbortSignal(request, reply);

        if (!request.canary) {
          const geoPromise = engine.geoIp.resolve(request.clientIp, request.clientGeoHint);
          const targetHost = hostOf(body.url);
          await engine.activity.record({
            id: activityId,
            kind: 'resolve',
            status: 'running',
            provider: engine.resolver.sourceOf(body.url),
            ...(targetHost ? { targetHost } : {}),
            url: logSafeUrl(body.url),
            ip: requester.ip,
            ...(requester.place ? { place: requester.place } : {}),
            ...(requester.countryCode ? { countryCode: requester.countryCode } : {}),
            createdAt: startedAt,
            updatedAt: startedAt,
          });
          recorded = true;
          requester = requesterSnapshotFor(engine, request);
          void geoPromise.then((geo) => {
            if (!geo) return;
            void engine.activity.patch(activityId, {
              place: geo.place,
              ...(geo.countryCode ? { countryCode: geo.countryCode } : {}),
            });
          });
        }

        const info = await engine.resolver.resolve(body.url, signal, request.id, {
          activityId,
          requester,
          onHandledBy: (nodeId) => {
            handledBy = nodeId;
            if (!request.canary && recorded) {
              void engine.activity.patch(activityId, { handledBy: nodeId });
            }
          },
        });
        abuse.recordSuccess();
        if (!request.canary) {
          void engine.usage.record({ source: info.provider, kind: 'resolve', ok: true });
          void engine.activity.patch(activityId, {
            status: 'succeeded',
            provider: info.provider,
            ...(handledBy ? { handledBy } : {}),
            durationMs: Date.now() - startedAt,
            updatedAt: Date.now(),
          });
        }
        return await reply.header('cache-control', 'no-store').send(info);
      } catch (error) {
        const cancelled = Boolean(signal?.aborted) || SeraError.from(error).code === 'CANCELLED';
        const errInfo = describeActivityError(error);
        if (!request.canary) {
          if (recorded) {
            void engine.activity.patch(activityId, {
              status: cancelled ? 'cancelled' : 'failed',
              handledBy: handledBy ?? 'server',
              ...(cancelled ? {} : { errorCode: errInfo.code, errorMessage: errInfo.message }),
              durationMs: Date.now() - startedAt,
              updatedAt: Date.now(),
            });
          } else {
            const targetHost = rawUrl ? hostOf(rawUrl) : undefined;
            const now = Date.now();
            await engine.activity.record({
              id: activityId,
              kind: 'resolve',
              status: cancelled ? 'cancelled' : 'failed',
              provider: rawUrl ? engine.resolver.sourceOf(rawUrl) : 'other',
              ...(targetHost ? { targetHost } : {}),
              ...(rawUrl ? { url: logSafeUrl(rawUrl) } : {}),
              ip: requester.ip,
              ...(requester.place ? { place: requester.place } : {}),
              ...(requester.countryCode ? { countryCode: requester.countryCode } : {}),
              handledBy: handledBy ?? 'server',
              ...(cancelled ? {} : { errorCode: errInfo.code, errorMessage: errInfo.message }),
              durationMs: now - startedAt,
              createdAt: startedAt,
              updatedAt: now,
            });
            void engine.geoIp.resolve(request.clientIp, request.clientGeoHint).then((geo) => {
              if (!geo) return;
              void engine.activity.patch(activityId, {
                place: geo.place,
                ...(geo.countryCode ? { countryCode: geo.countryCode } : {}),
              });
            });
          }
        }
        if (signal?.aborted) {
          throw seraError('CANCELLED', { cause: error });
        }
        if (recorded) {
          abuse.recordFailure(error instanceof SeraError ? error.code : undefined);
          if (!request.canary) {
            void engine.usage.record({
              source: rawUrl ? engine.resolver.sourceOf(rawUrl) : 'other',
              kind: 'resolve',
              ok: false,
              code: SeraError.from(error).code,
            });
          }
        }
        throw error;
      }
    },
  );

  app.post(
    '/api/media/import',
    {
      bodyLimit: MAX_IMPORT_BODY_BYTES,
      config: {
        rateLimit: {
          max: engine.config.rateLimitResolvePerMinute,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const abuse = abuseGuardFor(engine, request);
      const activityId = `req_${randomUUID().replace(/-/g, '')}`;
      const startedAt = Date.now();
      const rawUrl = rawUrlFromBody(request.body);
      const requester = requesterSnapshotFor(engine, request);
      let validated = false;

      try {
        abuse.assertAllowed();
        const body = importRequestSchema.parse(request.body);
        validated = true;

        const info = engine.resolver.importSubmitted(body, request.id);
        abuse.recordSuccess();
        if (!request.canary) {
          void engine.usage.record({ source: info.provider, kind: 'resolve', ok: true });
          const targetHost = hostOf(body.url);
          const now = Date.now();
          await engine.activity.record({
            id: activityId,
            kind: 'resolve',
            status: 'succeeded',
            provider: info.provider,
            ...(targetHost ? { targetHost } : {}),
            url: logSafeUrl(body.url),
            ip: requester.ip,
            ...(requester.place ? { place: requester.place } : {}),
            ...(requester.countryCode ? { countryCode: requester.countryCode } : {}),
            handledBy: 'visitor-browser',
            durationMs: now - startedAt,
            createdAt: startedAt,
            updatedAt: now,
          });
          void engine.geoIp.resolve(request.clientIp, request.clientGeoHint).then((geo) => {
            if (!geo) return;
            void engine.activity.patch(activityId, {
              place: geo.place,
              ...(geo.countryCode ? { countryCode: geo.countryCode } : {}),
            });
          });
        }
        return await reply.header('cache-control', 'no-store').send(info);
      } catch (error) {
        if (validated) {
          abuse.recordFailure(error instanceof SeraError ? error.code : undefined);
        }
        if (!request.canary) {
          if (validated) {
            void engine.usage.record({
              source: rawUrl ? engine.resolver.sourceOf(rawUrl) : 'other',
              kind: 'resolve',
              ok: false,
              code: SeraError.from(error).code,
            });
          }
          const errInfo = describeActivityError(error);
          const targetHost = rawUrl ? hostOf(rawUrl) : undefined;
          const now = Date.now();
          await engine.activity.record({
            id: activityId,
            kind: 'resolve',
            status: 'failed',
            provider: rawUrl ? engine.resolver.sourceOf(rawUrl) : 'instagram',
            ...(targetHost ? { targetHost } : {}),
            ...(rawUrl ? { url: logSafeUrl(rawUrl) } : {}),
            ip: requester.ip,
            ...(requester.place ? { place: requester.place } : {}),
            ...(requester.countryCode ? { countryCode: requester.countryCode } : {}),
            handledBy: 'visitor-browser',
            errorCode: errInfo.code,
            errorMessage: errInfo.message,
            durationMs: now - startedAt,
            createdAt: startedAt,
            updatedAt: now,
          });
          void engine.geoIp.resolve(request.clientIp, request.clientGeoHint).then((geo) => {
            if (!geo) return;
            void engine.activity.patch(activityId, {
              place: geo.place,
              ...(geo.countryCode ? { countryCode: geo.countryCode } : {}),
            });
          });
        }
        throw error;
      }
    },
  );

  const thumbHandler = async (
    request: FastifyRequest<{ Params: { token: string } }>,
    reply: FastifyReply,
  ) => {
    const source = engine.resolver.verifyThumbnailToken(request.params.token);
    let target: URL;
    try {
      target = new URL(source);
    } catch {
      throw seraError('NOT_FOUND');
    }

    const cached = thumbnailCache.get(source);
    if (cached) {
      return reply
        .header('content-type', cached.contentType)
        .header('cache-control', 'public, max-age=3600, immutable')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('x-content-type-options', 'nosniff')
        .send(cached.body);
    }

    const abortSignal = clientAbortSignal(request, reply);
    let data: { readonly body: Buffer; readonly contentType: string };
    try {
      data = await thumbnailCache.coalesce(
        source,
        async (coalescedSignal) => {
          const response = await safeFetch(target, {
            dispatcher: engine.resolver.dispatcher,
            timeoutMs: 10_000,
            maxBytes: MAX_THUMBNAIL_BYTES,
            signal: coalescedSignal,
            allowUrl: (url) =>
              !hostMatchesAny(url.hostname, engine.config.blockedHosts) &&
              !engine.resolver.isBlocked(url),
          });

          if (response.status >= 400) throw seraError('NOT_FOUND');

          const contentType =
            (header(response.headers, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() ??
            '';
          if (!IMAGE_TYPES.has(contentType))
            throw seraError('NOT_FOUND', { detail: `thumb type ${contentType}` });

          thumbnailCache.set(source, response.body, contentType);
          return { body: response.body, contentType };
        },
        abortSignal,
      );
    } catch (error) {
      if (abortSignal.aborted) {
        throw seraError('CANCELLED', { cause: error });
      }
      throw error;
    }

    return reply
      .header('content-type', data.contentType)
      .header('cache-control', 'public, max-age=3600, immutable')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .send(data.body);
  };

  const thumbOptions = {
    config: {
      rateLimit: {
        max: engine.config.rateLimitThumbnailsPerMinute,
        timeWindow: '1 minute',
      },
    },
  };

  app.get<{ Params: { token: string } }>('/api/thumb/:token', thumbOptions, thumbHandler);
  app.get<{ Params: { token: string } }>('/api/media/thumbnail/:token', thumbOptions, thumbHandler);
}
