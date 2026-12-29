import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, truncate } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiErrorBody, ErrorCode } from '@sera/contracts';
import {
  buildFilename,
  sanitizeExtension,
  sanitizeStem,
  seraError,
  SeraError,
  type SeraEngine,
} from '@sera/engine';
import { z } from 'zod';
import type { NodeAuthIdentity } from '../plugins/extraction-auth.js';

const fileUploadQuerySchema = z.object({
  name: z.string().max(240).optional(),
  mime: z.string().max(120).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const fileStatusQuerySchema = z.object({
  name: z.string().max(240).optional(),
});

const UPLOAD_LEASE_RENEW_INTERVAL_MS = 5_000;
const UPLOAD_HIGH_WATER_MARK = 512 * 1024;
const TASK_UPLOAD_IDLE_MS = 15 * 60_000;

interface ParsedContentRange {
  readonly start: number;
  readonly end?: number;
  readonly total?: number;
}

interface FileUploadEntry {
  name: string;
  path: string;
  sizeBytes: number;
  complete: boolean;
  generation: number;
  activeAbort?: AbortController;
  donePromise?: Promise<void>;
}

interface TaskUploadState {
  readonly files: Map<string, FileUploadEntry>;
  updatedAt: number;
  completing?: boolean;
  init?: Promise<void>;
}

function apiError(code: ErrorCode, message: string): ApiErrorBody {
  return { error: { code, message, retryable: false } };
}

function parseContentRange(
  rawHeader: string | undefined,
): ParsedContentRange | 'invalid' | undefined {
  if (rawHeader === undefined) return undefined;
  const match = /^bytes\s+(\d+)-(\d+|\*)\/(\d+|\*)$/i.exec(rawHeader.trim());
  if (!match?.[1] || !match[2] || !match[3]) return 'invalid';
  const start = Number.parseInt(match[1], 10);
  const end = match[2] === '*' ? undefined : Number.parseInt(match[2], 10);
  const total = match[3] === '*' ? undefined : Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(start) || start < 0) return 'invalid';
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) return 'invalid';
  if (total !== undefined) {
    if (!Number.isSafeInteger(total) || total <= 0) return 'invalid';
    if (start >= total) return 'invalid';
    if (end !== undefined && end >= total) return 'invalid';
  }
  return {
    start,
    ...(end !== undefined ? { end } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

function sanitizeUploadedFilename(requested: string): string {
  const dot = requested.lastIndexOf('.');
  const rawStem = dot > 0 ? requested.slice(0, dot) : requested;
  const ext = sanitizeExtension(dot > 0 ? requested.slice(dot + 1) : 'bin');
  if (ext === 'srt' || ext === 'vtt') {
    const subMatch = /^(.+)\.([A-Za-z0-9][A-Za-z0-9_-]{0,39})$/.exec(rawStem);
    if (subMatch?.[1] && subMatch[2]) {
      return `${sanitizeStem(subMatch[1])}.${subMatch[2]}.${ext}`;
    }
  }
  return buildFilename(rawStem, ext);
}

function totalTaskBytes(state: TaskUploadState): number {
  let total = 0;
  for (const file of state.files.values()) {
    total += file.sizeBytes;
  }
  return total;
}

async function cleanupEmptyTaskDir(directory: string): Promise<void> {
  const remaining = await readdir(directory).catch(() => [] as string[]);
  if (remaining.length === 0) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface TaskUploadManager {
  removeRemoteDir(dirPath: string): Promise<void>;
  cleanupTaskUpload(taskId: string): Promise<void>;
  sweepIdle(now: number): void;
  registerUploadRoutes(
    app: FastifyInstance,
    deps: {
      readonly nodeRateLimit: Record<string, unknown>;
      readonly authenticateNode: (
        request: FastifyRequest,
        reply: FastifyReply,
      ) => NodeAuthIdentity | undefined;
      readonly validateTaskOwnership: (
        taskId: string,
        auth: NodeAuthIdentity,
        reply: FastifyReply,
      ) => boolean;
    },
  ): void;
}

export function createTaskUploadManager(engine: SeraEngine): TaskUploadManager {
  const { config, extractionNodes } = engine;
  const taskUploads = new Map<string, TaskUploadState>();
  const resolvedDataDir = resolve(config.dataDir);

  const removeRemoteDir = async (dirPath: string): Promise<void> => {
    const target = resolve(dirPath);
    if (!target.startsWith(resolvedDataDir + sep)) return;
    if (!basename(target).startsWith('remote-')) return;
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
  };

  const cleanupTaskUpload = async (taskId: string): Promise<void> => {
    const upload = taskUploads.get(taskId);
    taskUploads.delete(taskId);
    if (upload) {
      const waiters: Promise<void>[] = [];
      for (const file of upload.files.values()) {
        file.activeAbort?.abort();
        if (file.donePromise) {
          waiters.push(file.donePromise.catch(() => undefined));
        }
      }
      if (waiters.length > 0) {
        await Promise.allSettled(waiters);
      }
    }
    await removeRemoteDir(join(config.dataDir, `remote-${taskId}`));
  };

  const getOrInitUploadState = async (
    taskId: string,
    directory: string,
  ): Promise<TaskUploadState> => {
    let uploadState = taskUploads.get(taskId);
    if (!uploadState) {
      const created: TaskUploadState = {
        files: new Map<string, FileUploadEntry>(),
        updatedAt: Date.now(),
      };
      created.init = (async () => {
        try {
          await mkdir(directory, { recursive: true });
          const existing = await readdir(directory).catch(() => [] as string[]);
          for (const entryName of existing) {
            const entryPath = join(directory, entryName);
            const sizeBytes = await stat(entryPath).then(
              (info) => (info.isFile() ? info.size : 0),
              () => 0,
            );
            created.files.set(entryName.toLowerCase(), {
              name: entryName,
              path: entryPath,
              sizeBytes,
              complete: false,
              generation: 0,
            });
          }
        } catch (error) {
          if (taskUploads.get(taskId) === created) taskUploads.delete(taskId);
          throw error;
        }
      })();
      taskUploads.set(taskId, created);
      uploadState = created;
    }
    uploadState.updatedAt = Date.now();
    await uploadState.init;
    uploadState.updatedAt = Date.now();
    return uploadState;
  };

  const sweepIdle = (now: number): void => {
    for (const [id, upload] of taskUploads) {
      if (now - upload.updatedAt > TASK_UPLOAD_IDLE_MS) {
        void cleanupTaskUpload(id);
      }
    }
  };

  const registerUploadRoutes: TaskUploadManager['registerUploadRoutes'] = (app, deps) => {
    const { nodeRateLimit, authenticateNode, validateTaskOwnership } = deps;

    app.get<{ Params: { taskId: string } }>(
      '/internal/extraction/:taskId/file',
      nodeRateLimit,
      async (request, reply) => {
        const auth = authenticateNode(request, reply);
        if (!auth) return reply;

        const { taskId } = request.params;
        if (!validateTaskOwnership(taskId, auth, reply)) return reply;

        const pendingTask = extractionNodes.getTask(taskId);
        if (pendingTask && pendingTask.kind !== 'job') {
          throw seraError('VALIDATION_ERROR', {
            message: 'Task does not accept uploaded files.',
            detail: 'node: file status requested for non-job task',
          });
        }

        const query = fileStatusQuerySchema.parse(request.query);
        const name = sanitizeUploadedFilename(query.name ?? 'media.bin');
        const directory = join(config.dataDir, `remote-${taskId}`);
        const uploadState = taskUploads.get(taskId);
        const entry = uploadState?.files.get(name.toLowerCase());
        const diskPath = entry?.path ?? join(directory, name);
        const diskInfo = await stat(diskPath).catch(() => undefined);
        const exists = Boolean(diskInfo?.isFile());
        const sizeBytes = diskInfo?.isFile() ? diskInfo.size : 0;
        const complete = Boolean(exists && entry?.complete);
        return reply.send({ exists, complete, sizeBytes });
      },
    );

    app.post<{ Params: { taskId: string } }>(
      '/internal/extraction/:taskId/file',
      nodeRateLimit,
      async (request, reply) => {
        const auth = authenticateNode(request, reply);
        if (!auth) return reply;

        const query = fileUploadQuerySchema.parse(request.query);
        const rawContentType = (request.headers['content-type'] ?? '')
          .split(';')[0]
          ?.trim()
          .toLowerCase();
        if (rawContentType && rawContentType !== 'application/octet-stream') {
          return reply
            .status(415)
            .send(apiError('VALIDATION_ERROR', 'Expected application/octet-stream.'));
        }

        const rawContentLength = request.headers['content-length'];
        let declaredContentLength: number | undefined;
        if (typeof rawContentLength === 'string' && rawContentLength.trim().length > 0) {
          const trimmedLength = rawContentLength.trim();
          if (!/^\d+$/.test(trimmedLength)) {
            throw seraError('VALIDATION_ERROR', {
              message: 'Malformed Content-Length.',
              detail: 'node: invalid Content-Length header',
            });
          }
          declaredContentLength = Number.parseInt(trimmedLength, 10);
          if (!Number.isSafeInteger(declaredContentLength) || declaredContentLength < 0) {
            throw seraError('VALIDATION_ERROR', {
              message: 'Malformed Content-Length.',
              detail: 'node: invalid Content-Length value',
            });
          }
        }

        const rawContentRange = request.headers['content-range'];
        const contentRange = parseContentRange(
          typeof rawContentRange === 'string' ? rawContentRange : undefined,
        );
        if (contentRange === 'invalid') {
          throw seraError('VALIDATION_ERROR', {
            message: 'Malformed Content-Range.',
            detail: 'node: invalid Content-Range header',
          });
        }
        if (
          query.offset !== undefined &&
          contentRange !== undefined &&
          query.offset !== contentRange.start
        ) {
          throw seraError('VALIDATION_ERROR', {
            message: 'Conflicting upload offset.',
            detail: 'node: offset query disagrees with Content-Range',
          });
        }

        const expectedChunkBytes =
          contentRange?.end !== undefined ? contentRange.end - contentRange.start + 1 : undefined;
        if (
          expectedChunkBytes !== undefined &&
          declaredContentLength !== undefined &&
          declaredContentLength !== expectedChunkBytes
        ) {
          throw seraError('VALIDATION_ERROR', {
            message: 'Content-Length does not match Content-Range.',
            detail: 'node: content-length disagrees with content-range',
          });
        }

        const startOffset = contentRange?.start ?? query.offset ?? 0;
        if (contentRange?.total !== undefined && contentRange.total > config.maxFilesizeBytes) {
          throw seraError('TOO_LARGE', { detail: 'node: upload exceeds the size limit' });
        }

        const { taskId } = request.params;
        if (!validateTaskOwnership(taskId, auth, reply)) return reply;
        if (extractionNodes.isCancelled(taskId)) {
          return reply.status(409).send({ accepted: false, cancelled: true });
        }
        const pendingTask = extractionNodes.getTask(taskId);
        if (!pendingTask) {
          return reply.status(409).send({ accepted: false, cancelled: true });
        }
        if (pendingTask.kind !== 'job') {
          throw seraError('VALIDATION_ERROR', {
            message: 'Task does not accept uploaded files.',
            detail: 'node: file uploaded for non-job task',
          });
        }

        const directory = join(config.dataDir, `remote-${taskId}`);
        const uploadState = await getOrInitUploadState(taskId, directory);

        const name = sanitizeUploadedFilename(query.name ?? 'media.bin');
        const key = name.toLowerCase();
        const path = join(directory, name);

        let existing = uploadState.files.get(key);
        if (!existing && uploadState.files.size >= config.maxItemsPerJob * 2) {
          throw seraError('TOO_LARGE', { detail: 'node: too many uploaded files' });
        }

        while (existing?.activeAbort) {
          existing.generation += 1;
          existing.activeAbort.abort();
          await existing.donePromise?.catch(() => undefined);
          existing = uploadState.files.get(key);
        }

        if (
          uploadState.completing ||
          extractionNodes.isCancelled(taskId) ||
          extractionNodes.getTask(taskId)?.kind !== 'job'
        ) {
          return reply.status(409).send({ accepted: false, cancelled: true });
        }

        const previousPath = existing?.path;
        const myGeneration = (existing?.generation ?? 0) + 1;
        const uploadAbort = new AbortController();
        let resolveDone!: () => void;
        const donePromise = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });

        const entry: FileUploadEntry = existing ?? {
          name,
          path,
          sizeBytes: 0,
          complete: false,
          generation: myGeneration,
        };
        entry.name = name;
        entry.path = path;
        entry.generation = myGeneration;
        entry.complete = false;
        entry.activeAbort = uploadAbort;
        entry.donePromise = donePromise;
        uploadState.files.set(key, entry);

        try {
          if (previousPath && previousPath !== path) {
            await rm(previousPath, { force: true }).catch(() => undefined);
            entry.sizeBytes = 0;
          }
          const diskSize = await stat(path).then(
            (info) => (info.isFile() ? info.size : 0),
            () => 0,
          );
          if (startOffset > diskSize) {
            entry.sizeBytes = diskSize;
            return await reply
              .status(416)
              .header('x-sera-received-bytes', String(diskSize))
              .send({
                ...apiError('VALIDATION_ERROR', 'Upload offset exceeds received bytes.'),
                receivedBytes: diskSize,
              });
          }
          if (startOffset > 0 && startOffset < diskSize) {
            await truncate(path, startOffset);
          }

          entry.sizeBytes = startOffset;
          if (
            totalTaskBytes(uploadState) > config.maxFilesizeBytes ||
            (declaredContentLength !== undefined &&
              totalTaskBytes(uploadState) + declaredContentLength > config.maxFilesizeBytes) ||
            (expectedChunkBytes !== undefined &&
              totalTaskBytes(uploadState) + expectedChunkBytes > config.maxFilesizeBytes)
          ) {
            if (startOffset === 0) {
              await rm(path, { force: true }).catch(() => undefined);
              uploadState.files.delete(key);
              await cleanupEmptyTaskDir(directory);
            }
            throw seraError('TOO_LARGE', { detail: 'node: upload exceeds the size limit' });
          }

          let receivedThisRequest = 0;
          let lastLeaseRenewAt = Date.now();
          const limiter = new Transform({
            highWaterMark: UPLOAD_HIGH_WATER_MARK,
            transform(chunk: Buffer, _encoding, done) {
              if (extractionNodes.isCancelled(taskId) || entry.generation !== myGeneration) {
                done(seraError('CANCELLED'));
                return;
              }
              receivedThisRequest += chunk.length;
              if (expectedChunkBytes !== undefined && receivedThisRequest > expectedChunkBytes) {
                done(
                  seraError('VALIDATION_ERROR', {
                    message: 'Upload exceeded Content-Range length.',
                    detail: 'node: chunk exceeded Content-Range',
                  }),
                );
                return;
              }
              if (
                declaredContentLength !== undefined &&
                receivedThisRequest > declaredContentLength
              ) {
                done(
                  seraError('VALIDATION_ERROR', {
                    message: 'Upload exceeded Content-Length.',
                    detail: 'node: upload exceeded Content-Length',
                  }),
                );
                return;
              }
              if (
                contentRange?.total !== undefined &&
                entry.sizeBytes + chunk.length > contentRange.total
              ) {
                done(
                  seraError('VALIDATION_ERROR', {
                    message: 'Upload exceeded Content-Range total.',
                    detail: 'node: upload exceeded Content-Range total',
                  }),
                );
                return;
              }
              entry.sizeBytes += chunk.length;
              uploadState.updatedAt = Date.now();
              const now = uploadState.updatedAt;
              if (now - lastLeaseRenewAt >= UPLOAD_LEASE_RENEW_INTERVAL_MS) {
                lastLeaseRenewAt = now;
                extractionNodes.renewLease(taskId);
              }
              if (totalTaskBytes(uploadState) > config.maxFilesizeBytes) {
                done(seraError('TOO_LARGE', { detail: 'node: upload exceeds the size limit' }));
                return;
              }
              done(null, chunk);
            },
          });

          const writeStream =
            startOffset === 0
              ? createWriteStream(path, { flags: 'w', highWaterMark: UPLOAD_HIGH_WATER_MARK })
              : createWriteStream(path, { flags: 'a', highWaterMark: UPLOAD_HIGH_WATER_MARK });

          try {
            await pipeline(request.raw, limiter, writeStream, {
              signal: AbortSignal.any([
                AbortSignal.timeout(config.jobTimeoutSeconds * 1000),
                uploadAbort.signal,
              ]),
            });
          } catch (error) {
            if (entry.generation !== myGeneration) {
              return await reply.status(409).send({ accepted: false, superseded: true });
            }
            if (
              uploadAbort.signal.aborted ||
              (error instanceof SeraError && error.code === 'CANCELLED')
            ) {
              uploadState.files.delete(key);
              await rm(path, { force: true }).catch(() => undefined);
              await cleanupEmptyTaskDir(directory);
              return await reply.status(409).send({ accepted: false, cancelled: true });
            }
            if (error instanceof SeraError && error.code === 'TOO_LARGE') {
              await rm(path, { force: true }).catch(() => undefined);
              uploadState.files.delete(key);
              await cleanupEmptyTaskDir(directory);
              throw error;
            }
            if (error instanceof SeraError) {
              entry.sizeBytes = await stat(path).then(
                (info) => (info.isFile() ? info.size : 0),
                () => 0,
              );
              entry.complete = false;
              throw error;
            }
            entry.sizeBytes = await stat(path).then(
              (info) => (info.isFile() ? info.size : 0),
              () => 0,
            );
            entry.complete = false;
            throw seraError('NETWORK_ERROR', {
              detail: `node: upload failed: ${error instanceof Error ? error.message : 'unknown'}`,
            });
          }

          if (entry.generation !== myGeneration) {
            return await reply.status(409).send({ accepted: false, superseded: true });
          }
          if (uploadAbort.signal.aborted || extractionNodes.isCancelled(taskId)) {
            uploadState.files.delete(key);
            await rm(path, { force: true }).catch(() => undefined);
            await cleanupEmptyTaskDir(directory);
            return await reply.status(409).send({ accepted: false, cancelled: true });
          }

          const written = await stat(path);
          entry.sizeBytes = written.size;

          if (expectedChunkBytes !== undefined && receivedThisRequest !== expectedChunkBytes) {
            entry.complete = false;
            throw seraError('NETWORK_ERROR', {
              message: 'Upload did not match Content-Range length.',
              detail: 'node: truncated Content-Range chunk',
            });
          }
          if (
            declaredContentLength !== undefined &&
            receivedThisRequest !== declaredContentLength
          ) {
            entry.complete = false;
            throw seraError('NETWORK_ERROR', {
              message: 'Upload did not match Content-Length.',
              detail: 'node: truncated Content-Length upload',
            });
          }
          if (contentRange?.total !== undefined) {
            if (written.size > contentRange.total) {
              entry.complete = false;
              throw seraError('VALIDATION_ERROR', {
                message: 'Upload exceeded Content-Range total.',
                detail: 'node: uploaded bytes exceeded Content-Range total',
              });
            }
            if (written.size < contentRange.total) {
              return await reply.send({ accepted: true, complete: false, sizeBytes: written.size });
            }
          }

          if (
            uploadAbort.signal.aborted ||
            uploadState.completing ||
            extractionNodes.isCancelled(taskId)
          ) {
            await rm(path, { force: true }).catch(() => undefined);
            uploadState.files.delete(key);
            await cleanupEmptyTaskDir(directory);
            return await reply.status(409).send({ accepted: false, cancelled: true });
          }

          const accepted = extractionNodes.acceptFile(taskId, {
            name,
            mimeType: query.mime ?? 'application/octet-stream',
            path,
          });
          if (!accepted) {
            await rm(path, { force: true }).catch(() => undefined);
            uploadState.files.delete(key);
            await cleanupEmptyTaskDir(directory);
          } else {
            entry.complete = true;
          }
          return await reply.send({ accepted, sizeBytes: written.size });
        } finally {
          if (entry.activeAbort === uploadAbort) {
            entry.activeAbort = undefined;
            entry.donePromise = undefined;
          }
          resolveDone();
        }
      },
    );

    app.post<{ Params: { taskId: string } }>(
      '/internal/extraction/:taskId/complete',
      nodeRateLimit,
      async (request, reply) => {
        const auth = authenticateNode(request, reply);
        if (!auth) return reply;
        const { taskId } = request.params;
        if (!validateTaskOwnership(taskId, auth, reply)) return reply;

        const pendingTask = extractionNodes.getTask(taskId);
        if (!pendingTask) {
          taskUploads.delete(taskId);
          return reply.send({ accepted: false });
        }
        if (pendingTask.kind !== 'job') {
          throw seraError('VALIDATION_ERROR', {
            message: 'Task cannot be completed as a job.',
            detail: 'node: complete submitted for non-job task',
          });
        }

        const uploadState = taskUploads.get(taskId);
        if (uploadState) {
          uploadState.completing = true;
          await uploadState.init?.catch(() => undefined);
          for (;;) {
            const waiters: Promise<void>[] = [];
            for (const file of uploadState.files.values()) {
              if (file.activeAbort) {
                file.activeAbort.abort();
                if (file.donePromise) {
                  waiters.push(file.donePromise.catch(() => undefined));
                }
              }
            }
            if (waiters.length === 0) break;
            await Promise.allSettled(waiters);
          }
        }

        const accepted = extractionNodes.completeJob(taskId);
        taskUploads.delete(taskId);
        return reply.send({ accepted });
      },
    );
  };

  return {
    removeRemoteDir,
    cleanupTaskUpload,
    sweepIdle,
    registerUploadRoutes,
  };
}
