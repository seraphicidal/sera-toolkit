import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { importRequestSchema, MAX_FILENAME_LENGTH, resolveRequestSchema } from '@sera/contracts';
import type { SeraEngine } from '@sera/engine';
import {
  buildFilename,
  contentDispositionValue,
  discard,
  header,
  hostMatchesAny,
  InFlightCoalescer,
  isExecutableHeader,
  logSafeUrl,
  mimeTypeFor,
  safeFetch,
  safeOpen,
  seraError,
  SeraError,
  sniffTextImposter,
  toRequestHeaders,
} from '@sera/engine';
import { ZodError } from 'zod';
import {
  abuseGuardFor,
  attachGeoToActivity,
  hostOf,
  requesterSnapshotFor,
} from '../plugins/client.js';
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
          attachGeoToActivity(engine, request, activityId, geoPromise);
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
            attachGeoToActivity(engine, request, activityId);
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
          attachGeoToActivity(engine, request, activityId);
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
          attachGeoToActivity(engine, request, activityId);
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

  const streamRateLimit = {
    config: {
      rateLimit: {
        max: Math.max(30, engine.config.rateLimitJobsPerMinute * 6),
        timeWindow: '1 minute',
      },
    },
  };

  const streamHandler = async (
    request: FastifyRequest<{ Params: { token: string }; Querystring: { filename?: string } }>,
    reply: FastifyReply,
  ) => {
    const abuse = abuseGuardFor(engine, request);
    abuse.assertAllowed();

    const target = engine.resolver.verifyStreamToken(request.params.token);
    const abortSignal = clientAbortSignal(request, reply);
    const rawCustomName =
      typeof request.query?.filename === 'string'
        ? request.query.filename.trim().slice(0, MAX_FILENAME_LENGTH)
        : '';
    const downloadName = buildFilename(rawCustomName || target.filename, target.container);

    const forwardHeaders: Record<string, string> = {
      ...(toRequestHeaders(target.headers) ?? {}),
    };
    const rangeHeader = request.headers.range;
    if (
      typeof rangeHeader === 'string' &&
      /^bytes=\d*-\d*(?:,\s*\d*-\d*)*$/i.test(rangeHeader.trim())
    ) {
      forwardHeaders.range = rangeHeader.trim();
    }
    const ifRangeHeader = request.headers['if-range'];
    if (
      typeof ifRangeHeader === 'string' &&
      ifRangeHeader.trim().length > 0 &&
      ifRangeHeader.length <= 256
    ) {
      forwardHeaders['if-range'] = ifRangeHeader.trim();
    }

    const isHead = request.method === 'HEAD';
    const opened = await safeOpen(new URL(target.url), {
      method: isHead ? 'HEAD' : 'GET',
      dispatcher: engine.resolver.dispatcher,
      allowPrivateAddresses: engine.config.allowPrivateAddresses,
      timeoutMs: engine.config.resolveTimeoutSeconds * 1000,
      headers: forwardHeaders,
      signal: abortSignal,
    });

    if (opened.status === 416) {
      discard(opened.body);
      const contentRange = header(opened.headers, 'content-range');
      if (contentRange) void reply.header('content-range', contentRange);
      return reply.status(416).send();
    }

    if (opened.status !== 200 && opened.status !== 206) {
      discard(opened.body);
      throw seraError('MEDIA_UNAVAILABLE', {
        message: 'The media file could not be downloaded from the source.',
        detail: `stream upstream returned ${opened.status}`,
      });
    }

    const rawLength = header(opened.headers, 'content-length');
    const contentLength = rawLength ? Number(rawLength) : NaN;
    if (Number.isFinite(contentLength) && contentLength > engine.config.maxFilesizeBytes) {
      discard(opened.body);
      throw seraError('TOO_LARGE', {
        detail: `stream content-length ${contentLength} exceeds ${engine.config.maxFilesizeBytes}`,
      });
    }

    const upstreamType = (header(opened.headers, 'content-type') ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    const contentType =
      upstreamType &&
      upstreamType !== 'application/octet-stream' &&
      !upstreamType.startsWith('text/html')
        ? upstreamType
        : mimeTypeFor(downloadName);

    const contentRange = header(opened.headers, 'content-range');
    const acceptRanges = header(opened.headers, 'accept-ranges');
    const etag = header(opened.headers, 'etag');
    const lastModified = header(opened.headers, 'last-modified');

    const applyHeaders = (): void => {
      void reply
        .status(opened.status)
        .header('content-type', contentType)
        .header('content-disposition', contentDispositionValue(downloadName))
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff');
      if (Number.isFinite(contentLength) && contentLength >= 0) {
        void reply.header('content-length', String(contentLength));
      }
      if (contentRange) void reply.header('content-range', contentRange);
      if (acceptRanges) void reply.header('accept-ranges', acceptRanges);
      if (etag) void reply.header('etag', etag);
      if (lastModified) void reply.header('last-modified', lastModified);
    };

    if (isHead) {
      discard(opened.body);
      applyHeaders();
      return reply.send();
    }

    const shouldSniff =
      opened.status === 200 ||
      (opened.status === 206 && Boolean(contentRange?.toLowerCase().startsWith('bytes 0-')));

    const headChunks: Buffer[] = [];
    let headBytes = 0;
    const iterator = opened.body[Symbol.asyncIterator]();
    let doneReading = false;

    if (shouldSniff) {
      try {
        while (headBytes < 4096) {
          const next = await iterator.next();
          if (next.done) {
            doneReading = true;
            break;
          }
          const chunk = Buffer.isBuffer(next.value)
            ? next.value
            : Buffer.from(next.value as Uint8Array);
          if (chunk.byteLength === 0) continue;
          headChunks.push(chunk);
          headBytes += chunk.byteLength;
        }
      } catch (error) {
        discard(opened.body);
        throw error;
      }

      const head = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks);
      if (head.byteLength > 0) {
        const imposter = sniffTextImposter(head);
        if (imposter) {
          discard(opened.body);
          throw seraError('MEDIA_UNAVAILABLE', {
            message: 'The source sent a web page instead of the media file.',
            detail: `stream returned ${imposter} instead of media`,
          });
        }
        if (isExecutableHeader(head)) {
          discard(opened.body);
          throw seraError('MEDIA_UNAVAILABLE', {
            message: 'The source returned an unexpected file type instead of media.',
            detail: 'stream returned an executable header',
          });
        }
      }
    }

    const maxBytes = engine.config.maxFilesizeBytes;
    const output = new PassThrough({ highWaterMark: 256 * 1024 });
    let totalBytes = 0;

    const pump = async (): Promise<void> => {
      try {
        for (const chunk of headChunks) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            output.destroy(seraError('TOO_LARGE', { detail: 'stream exceeded max filesize' }));
            discard(opened.body);
            return;
          }
          if (!output.write(chunk)) {
            await new Promise<void>((resolve) => output.once('drain', resolve));
          }
        }
        if (!doneReading) {
          for (;;) {
            if (abortSignal.aborted || output.destroyed) {
              discard(opened.body);
              return;
            }
            const next = await iterator.next();
            if (next.done) break;
            const chunk = Buffer.isBuffer(next.value)
              ? next.value
              : Buffer.from(next.value as Uint8Array);
            if (chunk.byteLength === 0) continue;
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              output.destroy(seraError('TOO_LARGE', { detail: 'stream exceeded max filesize' }));
              discard(opened.body);
              return;
            }
            if (!output.write(chunk)) {
              await new Promise<void>((resolve) => output.once('drain', resolve));
            }
          }
        }
        output.end();
        abuse.recordSuccess();
        if (!request.canary) {
          void engine.usage.record({
            source: target.provider,
            kind: 'download',
            ok: true,
          });
          if (totalBytes > 0) {
            void engine.usage.record({
              source: target.provider,
              kind: 'bytes',
              bytes: totalBytes,
            });
          }
        }
      } catch (error) {
        discard(opened.body);
        if (!output.destroyed)
          output.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    };

    applyHeaders();
    void pump();
    return reply.send(output);
  };

  app.get<{ Params: { token: string }; Querystring: { filename?: string } }>(
    '/api/media/stream/:token',
    { ...streamRateLimit, exposeHeadRoute: false },
    streamHandler,
  );
  app.head<{ Params: { token: string }; Querystring: { filename?: string } }>(
    '/api/media/stream/:token',
    streamRateLimit,
    streamHandler,
  );

  app.get<{ Params: { token: string } }>('/api/thumb/:token', thumbOptions, thumbHandler);
  app.get<{ Params: { token: string } }>('/api/media/thumbnail/:token', thumbOptions, thumbHandler);
}
