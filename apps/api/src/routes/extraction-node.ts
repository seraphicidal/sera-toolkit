import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  claimSchema,
  disconnectSchema,
  failedSchema,
  progressSchema,
  resolvedBodySchema,
  type ApiErrorBody,
  type ErrorCode,
  type RemoteResolvedMedia,
} from '@sera/contracts';
import {
  hostMatchesAny,
  isIpLiteral,
  isPublicAddress,
  MESSAGES,
  parseUserUrl,
  seraError,
  type SeraEngine,
} from '@sera/engine';
import { z } from 'zod';
import {
  authenticateExtractionNode,
  authenticateExtractionWorker,
  extractionInternalRateLimit,
  type NodeAuthIdentity,
} from '../plugins/extraction-auth.js';
import { clientAbortSignal } from '../plugins/disconnect.js';
import { createDispatchManager } from './extraction-node-dispatch.js';
import { createTaskUploadManager } from './extraction-node-upload.js';
import {
  createExtractionUpdatesService,
  type ExtractionUpdatesService,
} from './extraction-updates.js';

const activityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const RESOLVED_BODY_LIMIT = 4 * 1024 * 1024;

function apiError(code: ErrorCode, message: string): ApiErrorBody {
  return { error: { code, message, retryable: false } };
}

function assertSafeResolvedUrl(raw: string, engine: SeraEngine): void {
  const parsed = parseUserUrl(raw, { allowPrivateAddresses: engine.config.allowPrivateAddresses });
  const host = parsed.url.hostname.toLowerCase();
  if (hostMatchesAny(host, engine.config.blockedHosts)) {
    throw seraError('BLOCKED_ADDRESS', { detail: `node: blocked host ${host}` });
  }
  if (engine.denylist.isBlocked(parsed.url.toString()).blocked) {
    throw seraError('UNSUPPORTED_SOURCE', { detail: `node: denylisted url ${host}` });
  }
  if (!engine.config.allowPrivateAddresses) {
    if (isIpLiteral(host)) {
      const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
      if (!isPublicAddress(bare)) {
        throw seraError('BLOCKED_ADDRESS', { detail: `node: non-public ip ${host}` });
      }
    } else if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      !host.includes('.')
    ) {
      throw seraError('BLOCKED_ADDRESS', { detail: `node: non-public host ${host}` });
    }
  }
}

function validateResolvedMediaPayload(media: RemoteResolvedMedia, engine: SeraEngine): void {
  assertSafeResolvedUrl(media.url, engine);
  if (media.authorUrl) assertSafeResolvedUrl(media.authorUrl, engine);
  if (media.thumbnailUrl) assertSafeResolvedUrl(media.thumbnailUrl, engine);
  for (const item of media.items) {
    if (item.thumbnailUrl) assertSafeResolvedUrl(item.thumbnailUrl, engine);
    if (item.thumbnailFallbackUrl) assertSafeResolvedUrl(item.thumbnailFallbackUrl, engine);
    for (const plan of item.plans) {
      if (plan.directUrl) assertSafeResolvedUrl(plan.directUrl, engine);
      if (plan.fetch.via === 'direct') {
        assertSafeResolvedUrl(plan.fetch.url, engine);
      } else if (plan.fetch.target) {
        assertSafeResolvedUrl(plan.fetch.target, engine);
      }
      if (plan.fetch.headers?.referer) assertSafeResolvedUrl(plan.fetch.headers.referer, engine);
      if (plan.fetch.headers?.origin) assertSafeResolvedUrl(plan.fetch.headers.origin, engine);
    }
  }
}

export function registerExtractionNodeRoutes(
  rootApp: FastifyInstance,
  engine: SeraEngine,
  updates: ExtractionUpdatesService = createExtractionUpdatesService(engine),
): void {
  const { config, logger, extractionNodes } = engine;
  if (!config.extractionNodes.enabled) return;

  const uploads = createTaskUploadManager(engine);
  const dispatchManager = createDispatchManager(engine, uploads);

  const unsubscribeTaskCleanup = extractionNodes.onTaskCleanup((nodeTaskId) => {
    void uploads.cleanupTaskUpload(nodeTaskId);
  });

  const sweep = setInterval(() => {
    const now = Date.now();
    dispatchManager.sweepSettled(now);
    uploads.sweepIdle(now);
  }, 30_000);
  sweep.unref();
  let closing = false;
  rootApp.addHook('preClose', async () => {
    closing = true;
    dispatchManager.close();
    extractionNodes.close();
  });
  rootApp.addHook('onClose', async () => {
    clearInterval(sweep);
    unsubscribeTaskCleanup();
    dispatchManager.close();
    extractionNodes.close();
  });

  void rootApp.register(async (app) => {
    app.addContentTypeParser('application/octet-stream', (_request, payload, done) =>
      done(null, payload),
    );

    const authenticateNode = (
      request: FastifyRequest,
      reply: FastifyReply,
    ): NodeAuthIdentity | undefined => authenticateExtractionNode(request, reply, engine);

    const authenticateWorker = (request: FastifyRequest, reply: FastifyReply): boolean =>
      authenticateExtractionWorker(request, reply, engine);

    const nodeRateLimit = extractionInternalRateLimit(engine, {
      authenticatedMax: 600,
      scope: 'node',
    });
    const workerRateLimit = extractionInternalRateLimit(engine, {
      authenticatedMax: 600,
      scope: 'worker',
    });

    const validateTaskOwnership = (
      taskId: string,
      auth: NodeAuthIdentity,
      reply: FastifyReply,
    ): boolean => {
      if (!/^[a-f0-9]{16,64}$/.test(taskId)) {
        void reply.status(404).send(apiError('NOT_FOUND', 'Not found.'));
        return false;
      }
      const owner = extractionNodes.claimedBy(taskId);
      if (!owner) {
        void reply.status(404).send(apiError('NOT_FOUND', 'Not found.'));
        return false;
      }
      if (!auth.isLegacy && auth.nodeId !== owner) {
        void reply.status(403).send(apiError('FORBIDDEN', 'Forbidden.'));
        return false;
      }
      return true;
    };

    app.post('/internal/extraction/claim', nodeRateLimit, async (request, reply) => {
      const auth = authenticateNode(request, reply);
      if (!auth) return reply;

      const parsed = claimSchema.safeParse(request.body);
      if (!parsed.success) {
        throw seraError('VALIDATION_ERROR', {
          message: 'Malformed claim.',
          detail: 'node: bad claim body',
        });
      }

      const {
        nodeId,
        providers,
        capacity,
        networkClass,
        features,
        transport,
        role,
        priority,
        appVersion,
        ytdlpVersion,
        ffmpegVersion,
        platform,
        lan,
        networkScope,
        acceptKinds,
      } = parsed.data;
      if (!auth.isLegacy && auth.nodeId !== nodeId) {
        void reply.status(403).send(apiError('FORBIDDEN', 'Forbidden.'));
        return reply;
      }

      const effectiveLan =
        lan ??
        (networkScope === 'lan'
          ? true
          : networkScope === 'isolated' || networkScope === 'public'
            ? false
            : undefined);

      const wasHealthy = extractionNodes.isNodeHealthy(nodeId);
      const disconnectSignal = clientAbortSignal(request, reply);
      const claimPromise = extractionNodes.claim(
        nodeId,
        providers,
        capacity,
        config.extractionNodes.claimHoldMs,
        networkClass,
        features,
        {
          ...(transport ? { transport } : {}),
          ...(role ? { role } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(appVersion ? { appVersion } : {}),
          ...(ytdlpVersion ? { ytdlpVersion } : {}),
          ...(ffmpegVersion ? { ffmpegVersion } : {}),
          ...(platform ? { platform } : {}),
          ...(effectiveLan !== undefined ? { lan: effectiveLan } : {}),
          ...(acceptKinds?.length ? { acceptKinds } : {}),
        },
        disconnectSignal,
      );
      if (!wasHealthy) engine.resetHealthCache();
      const task = await claimPromise;
      if (!task && closing) return reply.status(204).send();

      const manifestHash = task
        ? (updates.peekManifestHash?.() ??
          (await updates.currentManifestHash().catch((err: unknown) => {
            logger.warn({ err }, 'failed to resolve extraction manifest hash');
            return undefined;
          })))
        : await updates.currentManifestHash().catch((err: unknown) => {
            logger.warn({ err }, 'failed to resolve extraction manifest hash');
            return undefined;
          });
      if (manifestHash) void reply.header('x-sera-manifest-hash', manifestHash);
      if (!task) return reply.status(204).send();
      return reply.send(task);
    });

    app.post('/internal/extraction/disconnect', nodeRateLimit, async (request, reply) => {
      const auth = authenticateNode(request, reply);
      if (!auth) return reply;

      const parsed = disconnectSchema.safeParse(request.body);
      if (!parsed.success) {
        throw seraError('VALIDATION_ERROR', {
          message: 'Malformed disconnect.',
          detail: 'node: bad disconnect body',
        });
      }

      const { nodeId } = parsed.data;
      if (!auth.isLegacy && auth.nodeId !== nodeId) {
        void reply.status(403).send(apiError('FORBIDDEN', 'Forbidden.'));
        return reply;
      }

      const disconnected = extractionNodes.unregister(nodeId);
      if (disconnected) engine.resetHealthCache();
      return reply.send({ disconnected });
    });

    app.get('/internal/extraction/activity', nodeRateLimit, async (request, reply) => {
      const auth = authenticateNode(request, reply);
      if (!auth) return reply;

      const parsedQuery = activityQuerySchema.safeParse(request.query);
      const limit = parsedQuery.success ? parsedQuery.data.limit : 100;
      const entries = await engine.activity.list(limit);
      return reply.header('cache-control', 'no-store').send({ entries });
    });

    app.delete('/internal/extraction/activity', nodeRateLimit, async (request, reply) => {
      const auth = authenticateNode(request, reply);
      if (!auth) return reply;

      await engine.activity.clear();
      return reply.header('cache-control', 'no-store').send({ cleared: true });
    });

    app.post<{ Params: { taskId: string } }>(
      '/internal/extraction/:taskId/progress',
      nodeRateLimit,
      async (request, reply) => {
        const auth = authenticateNode(request, reply);
        if (!auth) return reply;
        if (!validateTaskOwnership(request.params.taskId, auth, reply)) return reply;

        const parsed = progressSchema.safeParse(request.body);
        if (parsed.success) extractionNodes.reportProgress(request.params.taskId, parsed.data);
        return reply.send({ cancelled: extractionNodes.isCancelled(request.params.taskId) });
      },
    );

    app.post<{ Params: { taskId: string } }>(
      '/internal/extraction/:taskId/resolved',
      { ...nodeRateLimit, bodyLimit: RESOLVED_BODY_LIMIT },
      async (request, reply) => {
        const auth = authenticateNode(request, reply);
        if (!auth) return reply;
        if (!validateTaskOwnership(request.params.taskId, auth, reply)) return reply;

        const parsed = resolvedBodySchema.safeParse(request.body);
        if (!parsed.success) {
          throw seraError('VALIDATION_ERROR', {
            message: 'Malformed resolved media.',
            detail: 'node: bad resolved body',
          });
        }

        const pendingTask = extractionNodes.getTask(request.params.taskId);
        if (!pendingTask) {
          return reply.send({ accepted: false });
        }
        if (pendingTask.kind !== 'resolve') {
          throw seraError('VALIDATION_ERROR', {
            message: 'Task does not accept resolved media.',
            detail: 'node: resolved submitted for non-resolve task',
          });
        }
        if (parsed.data.media.provider !== pendingTask.providerId) {
          throw seraError('VALIDATION_ERROR', {
            message: 'Resolved provider does not match task.',
            detail: `node: provider mismatch ${parsed.data.media.provider} !== ${pendingTask.providerId}`,
          });
        }
        validateResolvedMediaPayload(parsed.data.media, engine);

        const accepted = extractionNodes.completeResolve(
          request.params.taskId,
          parsed.data.media as Parameters<typeof extractionNodes.completeResolve>[1],
        );
        return reply.send({ accepted });
      },
    );

    app.post<{ Params: { taskId: string } }>(
      '/internal/extraction/:taskId/failed',
      nodeRateLimit,
      async (request, reply) => {
        const auth = authenticateNode(request, reply);
        if (!auth) return reply;
        if (!validateTaskOwnership(request.params.taskId, auth, reply)) return reply;

        const parsed = failedSchema.safeParse(request.body);
        const rawCode = parsed.success ? parsed.data.code : '';
        const code: ErrorCode = Object.prototype.hasOwnProperty.call(MESSAGES, rawCode)
          ? (rawCode as ErrorCode)
          : 'PROVIDER_UNAVAILABLE';
        const error = parsed.success
          ? seraError(code, {
              ...(parsed.data.message ? { message: parsed.data.message } : {}),
              ...(parsed.data.detail ? { detail: `node: ${parsed.data.detail}` } : {}),
            })
          : seraError('PROVIDER_UNAVAILABLE', { detail: 'node: malformed failure report' });

        const accepted = extractionNodes.fail(request.params.taskId, error);
        await uploads.cleanupTaskUpload(request.params.taskId);
        return reply.send({ accepted });
      },
    );

    uploads.registerUploadRoutes(app, {
      nodeRateLimit,
      authenticateNode,
      validateTaskOwnership,
    });

    dispatchManager.registerDispatchRoutes(app, {
      workerRateLimit,
      authenticateWorker,
    });

    logger.info(
      {
        claimHoldMs: config.extractionNodes.claimHoldMs,
        primaryGraceMs: config.extractionNodes.primaryGraceMs,
      },
      'extraction node endpoints mounted',
    );
  });
}
