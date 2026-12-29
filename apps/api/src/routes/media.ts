import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { importRequestSchema, resolveRequestSchema } from '@sera/contracts';
import type { SeraEngine } from '@sera/engine';
import { logSafeUrl, seraError, SeraError } from '@sera/engine';
import { ZodError } from 'zod';
import {
  abuseGuardFor,
  attachGeoToActivity,
  hostOf,
  requesterSnapshotFor,
} from '../plugins/client.js';
import { clientAbortSignal } from '../plugins/disconnect.js';
import { formatZodError } from '../plugins/errors.js';
import { createStreamHandler } from './media-stream.js';
import { createThumbnailHandler, ThumbnailCache } from './media-thumb.js';

export { ThumbnailCache };

const MAX_IMPORT_BODY_BYTES = 512 * 1024;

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
      let recordPromise: Promise<void> | undefined;
      let signal: AbortSignal | undefined;

      try {
        abuse.assertAllowed();

        const body = resolveRequestSchema.parse(request.body);
        signal = clientAbortSignal(request, reply);

        if (!request.canary) {
          const geoPromise = engine.geoIp.resolve(request.clientIp, request.clientGeoHint);
          const targetHost = hostOf(body.url);
          recorded = true;
          recordPromise = engine.activity
            .record({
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
            })
            .catch(() => undefined);
          await Promise.race([geoPromise.catch(() => undefined), Promise.resolve(undefined)]);
          requester = requesterSnapshotFor(engine, request);
          void recordPromise.then(() => {
            attachGeoToActivity(engine, request, activityId, geoPromise);
          });
        }

        const info = await engine.resolver.resolve(body.url, signal, request.id, {
          activityId,
          requester,
          onHandledBy: (nodeId) => {
            handledBy = nodeId;
            if (!request.canary && recorded) {
              void (recordPromise ?? Promise.resolve())
                .then(() => engine.activity.patch(activityId, { handledBy: nodeId }))
                .catch(() => undefined);
            }
          },
        });
        abuse.recordSuccess();
        if (!request.canary) {
          void engine.usage.record({ source: info.provider, kind: 'resolve', ok: true });
          const durationMs = Date.now() - startedAt;
          const updatedAt = Date.now();
          void (recordPromise ?? Promise.resolve())
            .then(() =>
              engine.activity.patch(activityId, {
                status: 'succeeded',
                provider: info.provider,
                ...(handledBy ? { handledBy } : {}),
                durationMs,
                updatedAt,
              }),
            )
            .catch(() => undefined);
        }
        return await reply.header('cache-control', 'no-store').send(info);
      } catch (error) {
        const cancelled = Boolean(signal?.aborted) || SeraError.from(error).code === 'CANCELLED';
        const errInfo = describeActivityError(error);
        if (!request.canary) {
          if (recorded) {
            const durationMs = Date.now() - startedAt;
            const updatedAt = Date.now();
            void (recordPromise ?? Promise.resolve())
              .then(() =>
                engine.activity.patch(activityId, {
                  status: cancelled ? 'cancelled' : 'failed',
                  handledBy: handledBy ?? 'server',
                  ...(cancelled ? {} : { errorCode: errInfo.code, errorMessage: errInfo.message }),
                  durationMs,
                  updatedAt,
                }),
              )
              .catch(() => undefined);
          } else {
            const targetHost = rawUrl ? hostOf(rawUrl) : undefined;
            const now = Date.now();
            const failRecord = engine.activity
              .record({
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
              })
              .catch(() => undefined);
            void failRecord.then(() => {
              attachGeoToActivity(engine, request, activityId);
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
          const recordPromise = engine.activity
            .record({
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
            })
            .catch(() => undefined);
          void recordPromise.then(() => {
            attachGeoToActivity(engine, request, activityId);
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
          const recordPromise = engine.activity
            .record({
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
            })
            .catch(() => undefined);
          void recordPromise.then(() => {
            attachGeoToActivity(engine, request, activityId);
          });
        }
        throw error;
      }
    },
  );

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

  const streamHandler = createStreamHandler(engine);
  const thumbHandler = createThumbnailHandler(engine, thumbnailCache);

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
