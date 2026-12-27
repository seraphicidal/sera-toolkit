import { Queue, Worker, type Job as BullJob } from 'bullmq';
import { Redis } from 'ioredis';
import { MESSAGES } from '../errors.js';
import type { Logger } from '../logging.js';
import {
  isActive,
  type JobBackend,
  type JobHandler,
  type JobPatch,
  type JobRecord,
  type JobResolutionSnapshot,
  type WorkerHandle,
} from './types.js';

export const QUEUE_NAME = 'sera-jobs';
export const WORKER_LOCK_DURATION_MS = 120_000;
export const WORKER_STALLED_INTERVAL_MS = 60_000;

const WORKER_CLOSE_TIMEOUT_MS = 7_500;
const RESUBSCRIBE_RETRY_MS = 1_000;
const RECORD_PREFIX = 'sera:job:';
const SNAPSHOT_PREFIX = 'sera:job:snapshot:';
const SNAPSHOT_TTL_SECONDS = 1800;
const CLIENT_PREFIX = 'sera:client:';
const UPDATE_CHANNEL = 'sera:job-updates';

export const PATCH_LUA = `
local raw = redis.call('get', KEYS[1])
if not raw then return nil end
local current = cjson.decode(raw)
local patch = cjson.decode(ARGV[1])
local st = current.state
if patch.state == 'expired' and st ~= 'ready' then
  return raw
end
local allowingExpiration = (st == 'ready' and patch.state == 'expired')
if (st == 'ready' or st == 'failed' or st == 'cancelled' or st == 'expired') and not allowingExpiration then
  return raw
end
for k, v in pairs(patch) do
  if k ~= 'progress' then current[k] = v end
end
if patch.progress then
  local maxPercent = (current.progress and current.progress.percent) or 0
  if patch.progress.percent and patch.progress.percent > maxPercent then
    maxPercent = patch.progress.percent
  end
  current.progress = patch.progress
  current.progress.percent = maxPercent
end
current.updatedAt = ARGV[4]
if current.spec then
  current.spec.resolvedMedia = nil
  current.spec.rawInfoJson = nil
  current.spec.rawInfoUrl = nil
end
local encoded = cjson.encode(current)
redis.call('set', KEYS[1], encoded, 'EX', ARGV[2])
redis.call('publish', ARGV[3], encoded)
return encoded
`;

export class RedisJobBackend implements JobBackend {
  readonly driver = 'redis' as const;

  private readonly connection: Redis;
  private readonly subscriber: Redis;
  private readonly queue: Queue<{ jobId: string }>;
  private readonly listeners = new Map<string, Set<(record: JobRecord) => void>>();
  private worker: Worker<{ jobId: string }> | undefined;
  private workerConnection: Redis | undefined;
  private isSubscribed = false;
  private closed = false;
  private subscribeGeneration = 0;
  private subscribeInFlight: Promise<void> | undefined;
  private subscribeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly lockDurationMs: number;
  private readonly stalledIntervalMs: number;
  private readonly closeTimeoutMs: number;
  private readonly resubscribeRetryMs: number;

  constructor(
    redisUrl: string,
    private readonly logger: Logger,
    private readonly recordTtlSeconds = 24 * 60 * 60,
    options: {
      readonly lockDurationMs?: number;
      readonly stalledIntervalMs?: number;
      readonly closeTimeoutMs?: number;
      readonly resubscribeRetryMs?: number;
    } = {},
  ) {
    this.lockDurationMs = options.lockDurationMs ?? WORKER_LOCK_DURATION_MS;
    this.stalledIntervalMs = options.stalledIntervalMs ?? WORKER_STALLED_INTERVAL_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? WORKER_CLOSE_TIMEOUT_MS;
    this.resubscribeRetryMs = options.resubscribeRetryMs ?? RESUBSCRIBE_RETRY_MS;
    this.connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.subscriber = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.connection.on('error', (error: unknown) => {
      this.logger.warn({ err: error }, 'redis connection error');
    });
    this.subscriber.on('error', (error: unknown) => {
      this.logger.warn({ err: error }, 'redis subscriber error');
    });
    const onDisconnect = (): void => {
      this.subscribeGeneration += 1;
      this.isSubscribed = false;
      this.subscribeInFlight = undefined;
    };
    this.subscriber.on('close', onDisconnect);
    this.subscriber.on('end', onDisconnect);
    this.subscriber.on('ready', () => {
      if (this.closed) return;
      if (!this.subscribeInFlight) {
        this.isSubscribed = false;
      }
      void this.ensureSubscribed().catch(() => undefined);
    });
    this.queue = new Queue(QUEUE_NAME, { connection: this.connection });

    void this.ensureSubscribed().catch(() => undefined);
    this.subscriber.on('message', (_channel, payload) => {
      const record = parseRedisRecord(payload);
      if (!record) return;
      for (const listener of this.listeners.get(record.id) ?? []) listener(record);
    });
  }

  private scheduleResubscribe(): void {
    if (this.closed || this.isSubscribed || this.subscribeRetryTimer) return;
    this.subscribeRetryTimer = setTimeout(() => {
      this.subscribeRetryTimer = undefined;
      if (this.closed || this.isSubscribed) return;
      void this.ensureSubscribed().catch(() => undefined);
    }, this.resubscribeRetryMs);
    this.subscribeRetryTimer.unref();
  }

  private ensureSubscribed(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('RedisJobBackend is closed'));
    if (this.isSubscribed) return Promise.resolve();
    if (this.subscribeInFlight) return this.subscribeInFlight;
    if (this.subscribeRetryTimer) {
      clearTimeout(this.subscribeRetryTimer);
      this.subscribeRetryTimer = undefined;
    }
    const generation = this.subscribeGeneration;
    const attempt = this.subscriber
      .subscribe(UPDATE_CHANNEL)
      .then(() => {
        if (!this.closed && generation === this.subscribeGeneration) {
          this.isSubscribed = true;
        }
      })
      .catch((error: unknown) => {
        if (generation === this.subscribeGeneration) {
          this.isSubscribed = false;
        }
        this.logger.error({ err: error }, 'failed to subscribe to job updates');
        this.scheduleResubscribe();
        throw error;
      })
      .finally(() => {
        if (this.subscribeInFlight === attempt) {
          this.subscribeInFlight = undefined;
        }
      });
    this.subscribeInFlight = attempt;
    return attempt;
  }

  async submit(record: JobRecord): Promise<void> {
    await this.ready();
    const { resolvedMedia, rawInfoJson, rawInfoUrl, resolvedAt, ...slimSpec } = record.spec;
    const storedRecord: JobRecord = {
      ...record,
      spec: slimSpec,
    };
    const hasSnapshot = resolvedMedia !== undefined || rawInfoJson !== undefined;
    const multi = this.connection
      .multi()
      .set(RECORD_PREFIX + record.id, JSON.stringify(storedRecord), 'EX', this.recordTtlSeconds)
      .sadd(CLIENT_PREFIX + record.clientKey, record.id)
      .expire(CLIENT_PREFIX + record.clientKey, this.recordTtlSeconds);
    if (hasSnapshot) {
      const snapshot: JobResolutionSnapshot = {
        ...(resolvedMedia !== undefined ? { resolvedMedia } : {}),
        ...(rawInfoJson !== undefined ? { rawInfoJson } : {}),
        ...(rawInfoJson !== undefined && rawInfoUrl !== undefined ? { rawInfoUrl } : {}),
        ...(resolvedAt !== undefined ? { resolvedAt } : {}),
      };
      multi.set(SNAPSHOT_PREFIX + record.id, JSON.stringify(snapshot), 'EX', SNAPSHOT_TTL_SECONDS);
    }
    await multi.exec();
    try {
      await this.queue.add(
        'download',
        { jobId: record.id },
        {
          jobId: record.id,
          attempts: 1,
          removeOnComplete: { age: 3600, count: 1000 },
          removeOnFail: { age: 86_400 },
        },
      );
    } catch (error) {
      await Promise.allSettled([
        this.connection.del(RECORD_PREFIX + record.id),
        ...(hasSnapshot ? [this.connection.del(SNAPSHOT_PREFIX + record.id)] : []),
        this.connection.srem(CLIENT_PREFIX + record.clientKey, record.id),
      ]);
      throw error;
    }
  }

  async get(id: string): Promise<JobRecord | undefined> {
    const raw = await this.connection.get(RECORD_PREFIX + id);
    if (!raw) return undefined;
    return parseRedisRecord(raw);
  }

  async consumeSnapshot(id: string): Promise<JobResolutionSnapshot | undefined> {
    const key = SNAPSHOT_PREFIX + id;
    const results = await this.connection.multi().get(key).del(key).exec();
    const raw = results?.[0]?.[1];
    if (typeof raw !== 'string') return undefined;
    try {
      const parsed = JSON.parse(raw) as JobResolutionSnapshot;
      if (!parsed || typeof parsed !== 'object') return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  async patch(id: string, patch: JobPatch): Promise<JobRecord | undefined> {
    const key = RECORD_PREFIX + id;
    const res = await this.connection.eval(
      PATCH_LUA,
      1,
      key,
      JSON.stringify(patch),
      this.recordTtlSeconds,
      UPDATE_CHANNEL,
      new Date().toISOString(),
    );
    if (typeof res !== 'string') return undefined;
    const updated = parseRedisRecord(res);
    if (!updated) return undefined;
    if (!isActive(updated.state)) {
      await Promise.allSettled([
        this.connection.srem(CLIENT_PREFIX + updated.clientKey, updated.id),
        this.connection.del(SNAPSHOT_PREFIX + updated.id),
      ]);
    }
    return updated;
  }

  ready(): Promise<void> {
    return this.ensureSubscribed();
  }

  subscribe(id: string, listener: (record: JobRecord) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      const current = this.listeners.get(id);
      current?.delete(listener);
      if (current?.size === 0) this.listeners.delete(id);
    };
  }

  async waitingCount(): Promise<number> {
    return this.queue.getWaitingCount();
  }

  async activeCountFor(clientKey: string): Promise<number> {
    const ids = await this.connection.smembers(CLIENT_PREFIX + clientKey);
    if (!ids.length) return 0;

    const rawRecords = await this.connection.mget(...ids.map((id) => RECORD_PREFIX + id));
    const records = rawRecords.map((raw) => (raw ? parseRedisRecord(raw) : undefined));
    let count = 0;
    const stale: string[] = [];
    for (const [index, record] of records.entries()) {
      if (record && isActive(record.state)) count += 1;
      else stale.push(ids[index]!);
    }
    if (stale.length) await this.connection.srem(CLIENT_PREFIX + clientKey, ...stale);
    return count;
  }

  startWorker(handler: JobHandler, concurrency: number): WorkerHandle {
    const workerConnection = new Redis(this.connection.options);
    workerConnection.on('error', (error: unknown) => {
      this.logger.warn({ err: error }, 'redis worker connection error');
    });
    this.workerConnection = workerConnection;
    this.worker = new Worker<{ jobId: string }>(
      QUEUE_NAME,
      async (job: BullJob<{ jobId: string }>) => {
        await this.ready();
        const record = await this.get(job.data.jobId);
        if (!record) {
          this.logger.warn({ jobId: job.data.jobId }, 'queued job has no record; skipping');
          return;
        }
        const snapshot = await this.consumeSnapshot(record.id).catch(() => undefined);
        const hydrated: JobRecord = snapshot
          ? {
              ...record,
              spec: {
                ...record.spec,
                ...(snapshot.resolvedMedia !== undefined
                  ? { resolvedMedia: snapshot.resolvedMedia }
                  : {}),
                ...(snapshot.rawInfoJson !== undefined
                  ? { rawInfoJson: snapshot.rawInfoJson }
                  : {}),
                ...(snapshot.rawInfoJson !== undefined && snapshot.rawInfoUrl !== undefined
                  ? { rawInfoUrl: snapshot.rawInfoUrl }
                  : {}),
                ...(snapshot.resolvedAt !== undefined ? { resolvedAt: snapshot.resolvedAt } : {}),
              },
            }
          : record;
        await handler(hydrated);
      },
      {
        connection: workerConnection,
        concurrency: Math.max(1, concurrency),
        lockDuration: this.lockDurationMs,
        stalledInterval: this.stalledIntervalMs,
        maxStalledCount: 1,
      },
    );

    this.worker.on('failed', (job, error) => {
      this.logger.error({ err: error, jobId: job?.data.jobId }, 'worker reported failure');
      if (job?.data.jobId) {
        void this.patch(job.data.jobId, {
          state: 'failed',
          step: 'Failed',
          progress: { percent: 0 },
          error: {
            code: 'INTERNAL',
            message: MESSAGES.INTERNAL,
            retryable: true,
          },
        }).catch((err: unknown) => {
          this.logger.warn({ err, jobId: job.data.jobId }, 'failed to transition failed job');
        });
      }
    });

    return {
      close: () => this.closeWorkerBounded(),
    };
  }

  private async closeWorkerBounded(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        worker.close(false).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, this.closeTimeoutMs);
          timer.unref();
        }),
      ]);
      if (timedOut) {
        this.logger.warn('bullmq worker graceful close timed out; forcing close');
        worker.cancelAllJobs('worker shutting down');
        await worker.close(true).catch(() => undefined);
      }
    } finally {
      if (timer) clearTimeout(timer);
      this.workerConnection?.disconnect();
      this.workerConnection = undefined;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.subscribeGeneration += 1;
    this.isSubscribed = false;
    this.subscribeInFlight = undefined;
    if (this.subscribeRetryTimer) {
      clearTimeout(this.subscribeRetryTimer);
      this.subscribeRetryTimer = undefined;
    }
    await this.closeWorkerBounded();
    await this.queue.close().catch(() => undefined);
    this.subscriber.disconnect();
    this.connection.disconnect();
  }
}

function isArrayValue<T>(value: readonly T[] | undefined): value is readonly T[] {
  return Array.isArray(value);
}

function asArray<T>(value: readonly T[] | undefined): T[] {
  return isArrayValue(value) ? [...value] : [];
}

export function parseRedisRecord(raw: string): JobRecord | undefined {
  let parsed: JobRecord;
  try {
    parsed = JSON.parse(raw) as JobRecord;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const spec = parsed.spec
    ? {
        ...parsed.spec,
        selections: asArray(parsed.spec.selections),
        ...(parsed.spec.imported
          ? {
              imported: {
                ...parsed.spec.imported,
                entries: asArray(parsed.spec.imported.entries),
              },
            }
          : {}),
      }
    : parsed.spec;
  const result = parsed.result
    ? {
        ...parsed.result,
        ...(parsed.result.files !== undefined ? { files: asArray(parsed.result.files) } : {}),
        ...(parsed.result.delivery?.substituted !== undefined
          ? {
              delivery: {
                ...parsed.result.delivery,
                substituted: asArray(parsed.result.delivery.substituted),
              },
            }
          : {}),
      }
    : parsed.result;
  return {
    ...parsed,
    ...(spec ? { spec } : {}),
    ...(result ? { result } : {}),
  };
}
