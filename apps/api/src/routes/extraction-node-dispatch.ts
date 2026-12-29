import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { dispatchSchema, type RemoteProgress } from '@sera/contracts';
import { seraError, SeraError, type SeraEngine } from '@sera/engine';
import { z } from 'zod';
import { clientAbortSignal } from '../plugins/disconnect.js';
import type { TaskUploadManager } from './extraction-node-upload.js';

const dispatchPollQuerySchema = z.object({
  wait: z.string().max(16).optional(),
  seenStep: z.string().max(120).optional(),
  seenPercent: z.string().max(32).optional(),
  seenClaimedBy: z.string().max(128).optional(),
});

const DISPATCH_KEEP_MS = 60_000;
const DISPATCH_FILES_KEEP_MS = 5 * 60_000;

interface Dispatched {
  state: 'pending' | 'done' | 'failed';
  nodeTaskId?: string;
  progress?: RemoteProgress;
  claimedBy?: string;
  media?: unknown;
  files?: readonly { name: string; mimeType: string; path: string }[];
  error?: { code: string; message: string; detail?: string };
  readonly controller: AbortController;
  readonly nodeTaskIds: Set<string>;
  settledAt?: number;
  readonly listeners: Set<() => void>;
}

interface DispatchManager {
  close(): void;
  sweepSettled(now: number): void;
  registerDispatchRoutes(
    app: FastifyInstance,
    deps: {
      readonly workerRateLimit: Record<string, unknown>;
      readonly authenticateWorker: (request: FastifyRequest, reply: FastifyReply) => boolean;
    },
  ): void;
}

export function createDispatchManager(
  engine: SeraEngine,
  uploads: TaskUploadManager,
): DispatchManager {
  const { extractionNodes } = engine;
  const dispatched = new Map<string, Dispatched>();
  let closed = false;

  const close = (): void => {
    closed = true;
    for (const entry of dispatched.values()) {
      for (const listener of entry.listeners) listener();
    }
  };

  const cleanupDispatched = async (entry: Dispatched): Promise<void> => {
    const tasks: Promise<void>[] = [];
    for (const nodeTaskId of entry.nodeTaskIds) {
      tasks.push(uploads.cleanupTaskUpload(nodeTaskId));
    }
    if (entry.files) {
      const dirs = new Set<string>();
      for (const file of entry.files) {
        if (file.path) dirs.add(dirname(file.path));
      }
      for (const dir of dirs) {
        tasks.push(uploads.removeRemoteDir(dir));
      }
    }
    await Promise.allSettled(tasks);
  };

  const sweepSettled = (now: number): void => {
    for (const [id, entry] of dispatched) {
      const keepMs =
        entry.state === 'done' && entry.files?.length ? DISPATCH_FILES_KEEP_MS : DISPATCH_KEEP_MS;
      if (entry.settledAt && now - entry.settledAt > keepMs) {
        dispatched.delete(id);
        void cleanupDispatched(entry);
      }
    }
  };

  const registerDispatchRoutes: DispatchManager['registerDispatchRoutes'] = (app, deps) => {
    const { workerRateLimit, authenticateWorker } = deps;

    app.get('/internal/extraction/nodes', workerRateLimit, (request, reply) => {
      if (!authenticateWorker(request, reply)) return reply;
      return reply.send({ nodes: extractionNodes.status() });
    });

    app.post('/internal/extraction/dispatch', workerRateLimit, (request, reply) => {
      if (!authenticateWorker(request, reply)) return reply;
      if (dispatched.size >= 5_000) {
        throw seraError('QUEUE_FULL', { detail: 'node: dispatch queue full' });
      }

      const parsed = dispatchSchema.safeParse(request.body);
      if (!parsed.success) {
        throw seraError('VALIDATION_ERROR', {
          message: 'Malformed dispatch.',
          detail: 'node: bad dispatch body',
        });
      }

      const taskId = randomUUID().replace(/-/g, '');
      const entry: Dispatched = {
        state: 'pending',
        controller: new AbortController(),
        nodeTaskIds: new Set(),
        listeners: new Set(),
      };
      dispatched.set(taskId, entry);

      const notify = () => {
        for (const listener of entry.listeners) listener();
      };

      const task = parsed.data;
      const options = {
        onProgress: (progress: RemoteProgress) => {
          entry.progress = {
            percent: progress.percent,
            step: progress.step,
            ...(progress.bytesDownloaded !== undefined
              ? { bytesDownloaded: progress.bytesDownloaded }
              : {}),
            ...(progress.bytesTotal !== undefined ? { bytesTotal: progress.bytesTotal } : {}),
            ...(progress.speedBytesPerSecond !== undefined
              ? { speedBytesPerSecond: progress.speedBytesPerSecond }
              : {}),
            ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
          };
          notify();
        },
        onClaimed: (nodeId: string) => {
          entry.claimedBy = nodeId;
          notify();
        },
        onTaskId: (nodeTaskId: string) => {
          entry.nodeTaskId = nodeTaskId;
          entry.nodeTaskIds.add(nodeTaskId);
        },
        signal: entry.controller.signal,
      };

      const running =
        task.kind === 'job'
          ? extractionNodes.dispatchJob(task, options).then((files) => {
              entry.files = files;
            })
          : extractionNodes.dispatch(task, options).then((media) => {
              entry.media = media;
            });

      void running.then(
        () => {
          entry.state = 'done';
          entry.settledAt = Date.now();
          notify();
        },
        (error: unknown) => {
          const failure = SeraError.from(error);
          entry.state = 'failed';
          entry.error = {
            code: failure.code,
            message: failure.message,
            ...(failure.detail ? { detail: failure.detail } : {}),
          };
          entry.settledAt = Date.now();
          notify();
        },
      );

      return reply.send({
        taskId,
        ...(entry.nodeTaskId ? { nodeTaskId: entry.nodeTaskId } : {}),
      });
    });

    app.get<{ Params: { taskId: string } }>(
      '/internal/extraction/dispatch/:taskId',
      workerRateLimit,
      async (request, reply) => {
        if (!authenticateWorker(request, reply)) return reply;

        const entry = dispatched.get(request.params.taskId);
        if (!entry) throw seraError('NOT_FOUND', { detail: 'node: no such dispatch' });

        const query = dispatchPollQuerySchema.parse(request.query);
        const waitParam = Number.parseInt(query.wait ?? '0', 10);
        const waitMs =
          Number.isFinite(waitParam) && waitParam > 0 ? Math.min(20, waitParam) * 1000 : 0;

        if (waitMs > 0 && entry.state === 'pending' && !closed) {
          const seenStep = query.seenStep;
          const rawPercent =
            query.seenPercent !== undefined ? Number.parseFloat(query.seenPercent) : undefined;
          const seenPercent =
            rawPercent !== undefined && Number.isFinite(rawPercent) ? rawPercent : undefined;
          const seenClaimedBy = query.seenClaimedBy;

          const progressUnchanged = () =>
            entry.progress === undefined
              ? seenStep === undefined && seenPercent === undefined
              : (seenStep !== undefined || seenPercent !== undefined) &&
                (seenStep === undefined || entry.progress.step === seenStep) &&
                (seenPercent === undefined || entry.progress.percent === seenPercent);

          const claimedUnchanged = () =>
            seenClaimedBy === undefined || (entry.claimedBy ?? '') === seenClaimedBy;

          const isUnchanged = () => progressUnchanged() && claimedUnchanged();

          if (isUnchanged()) {
            const disconnectSignal = clientAbortSignal(request, reply);
            await new Promise<void>((resolve) => {
              let settled = false;
              const settle = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
              };
              const listener = () => {
                if (closed || !isUnchanged() || entry.state !== 'pending') {
                  settle();
                }
              };
              const onAbort = () => {
                settle();
              };
              const cleanup = () => {
                clearTimeout(timer);
                entry.listeners.delete(listener);
                disconnectSignal.removeEventListener('abort', onAbort);
              };
              const timer = setTimeout(settle, waitMs);
              if (disconnectSignal.aborted) {
                settle();
                return;
              }
              entry.listeners.add(listener);
              disconnectSignal.addEventListener('abort', onAbort, { once: true });
            });
          }
        }

        return reply.send({
          state: entry.state,
          ...(entry.nodeTaskId ? { nodeTaskId: entry.nodeTaskId } : {}),
          ...(entry.progress ? { progress: entry.progress } : {}),
          ...(entry.claimedBy ? { claimedBy: entry.claimedBy } : {}),
          ...(entry.media ? { media: entry.media } : {}),
          ...(entry.files ? { files: entry.files } : {}),
          ...(entry.error ? { error: entry.error } : {}),
        });
      },
    );

    app.post<{ Params: { taskId: string } }>(
      '/internal/extraction/dispatch/:taskId/ack',
      workerRateLimit,
      async (request, reply) => {
        if (!authenticateWorker(request, reply)) return reply;
        const entry = dispatched.get(request.params.taskId);
        if (!entry || entry.state === 'pending') {
          return reply.send({ acknowledged: false });
        }
        dispatched.delete(request.params.taskId);
        await cleanupDispatched(entry);
        return reply.send({ acknowledged: true });
      },
    );

    app.delete<{ Params: { taskId: string } }>(
      '/internal/extraction/dispatch/:taskId',
      workerRateLimit,
      (request, reply) => {
        if (!authenticateWorker(request, reply)) return reply;
        const entry = dispatched.get(request.params.taskId);
        if (entry) {
          entry.controller.abort();
          for (const listener of entry.listeners) listener();
          if (entry.state !== 'pending') {
            dispatched.delete(request.params.taskId);
            void cleanupDispatched(entry);
          }
        }
        return reply.send({ cancelled: entry !== undefined });
      },
    );
  };

  return {
    close,
    sweepSettled,
    registerDispatchRoutes,
  };
}
