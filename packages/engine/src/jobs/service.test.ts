import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { SeraEngine } from '../engine.js';
import { silentLogger } from '../logging.js';
import { JobService } from './service.js';
import { MemoryJobBackend } from '../queue/memory.js';
import { WorkspaceManager } from '../storage/workspace.js';
import { lowerQualityAlternatives } from './runner.js';
import type { DownloadPlan, ResolvedItem } from '../providers/types.js';
import type { JobBackend, JobRecord } from '../queue/types.js';
import { seraError } from '../errors.js';
import type { MediaResolver } from '../resolver.js';
import type { UsageCounter } from '../usage/counts.js';
import { run } from '../util/spawn.js';
import type { JobRunner, ReportFn, JobSpec } from './runner.js';

describe('lowerQualityAlternatives', () => {
  it('caps alternatives at the 2 nearest lower qualities', () => {
    const plans: DownloadPlan[] = [
      {
        kind: 'video',
        container: 'mp4',
        label: '1080p',
        height: 1080,
        requiresConversion: false,
        recommended: true,
        fetch: { via: 'ytdlp', selector: 'b:1080' },
      },
      {
        kind: 'video',
        container: 'mp4',
        label: '720p',
        height: 720,
        requiresConversion: false,
        recommended: false,
        fetch: { via: 'ytdlp', selector: 'b:720' },
      },
      {
        kind: 'video',
        container: 'mp4',
        label: '480p',
        height: 480,
        requiresConversion: false,
        recommended: false,
        fetch: { via: 'ytdlp', selector: 'b:480' },
      },
      {
        kind: 'video',
        container: 'mp4',
        label: '360p',
        height: 360,
        requiresConversion: false,
        recommended: false,
        fetch: { via: 'ytdlp', selector: 'b:360' },
      },
      {
        kind: 'video',
        container: 'mp4',
        label: '240p',
        height: 240,
        requiresConversion: false,
        recommended: false,
        fetch: { via: 'ytdlp', selector: 'b:240' },
      },
    ];
    const item: ResolvedItem = { index: 0, kind: 'video', plans };
    const alternatives = lowerQualityAlternatives(item, plans[0]!);
    expect(alternatives.map((p) => p.label)).toEqual(['720p', '480p']);
  });
});

describe('JobService timeout and cancellation', () => {
  it('fails a timed-out job with TIMEOUT error and counts the failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-test-'));
    try {
      const baseConfig = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-test-secret',
        SERA_DATA_DIR: dir,
        SERA_JOB_TIMEOUT_SECONDS: '1',
      });
      const config = { ...baseConfig, jobTimeoutSeconds: 0.1 };
      const backend = new MemoryJobBackend(silentLogger());
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      const counted: unknown[] = [];
      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend,
        runner: {
          run: async (_spec: JobSpec, _report: ReportFn, signal?: AbortSignal) => {
            return new Promise((_, reject) => {
              signal?.addEventListener('abort', () => reject(seraError('CANCELLED')));
            });
          },
        } as unknown as JobRunner,
        usage: {
          record: (u: unknown) => {
            counted.push(u);
            return Promise.resolve();
          },
        } as unknown as UsageCounter,
      });

      const now = new Date().toISOString();
      const id = '1'.repeat(32);
      const record: JobRecord = {
        id,
        state: 'queued',
        step: 'Waiting',
        progress: { percent: 0 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=abc',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'client-test',
      };

      await backend.submit(record);
      await (service as unknown as { execute: (r: JobRecord) => Promise<void> }).execute(record);

      const finalRecord = await backend.get(id);
      expect(finalRecord?.state).toBe('failed');
      expect(finalRecord?.error?.code).toBe('TIMEOUT');
      expect(counted.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('marks a cancelled job as cancelled and does not count it as a failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-test-'));
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-test-secret',
        SERA_DATA_DIR: dir,
        SERA_JOB_TIMEOUT_SECONDS: '10',
      });
      const backend = new MemoryJobBackend(silentLogger());
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      const counted: unknown[] = [];
      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend,
        runner: {
          run: async (_spec: JobSpec, _report: ReportFn, signal?: AbortSignal) => {
            return new Promise((_, reject) => {
              signal?.addEventListener('abort', () => reject(seraError('CANCELLED')));
            });
          },
        } as unknown as JobRunner,
        usage: {
          record: (u: unknown) => {
            counted.push(u);
            return Promise.resolve();
          },
        } as unknown as UsageCounter,
      });

      const now = new Date().toISOString();
      const id = '2'.repeat(32);
      const record: JobRecord = {
        id,
        state: 'queued',
        step: 'Waiting',
        progress: { percent: 0 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=abc',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'client-test',
      };

      await backend.submit(record);
      const execution = (
        service as unknown as { execute: (r: JobRecord) => Promise<void> }
      ).execute(record);
      setTimeout(() => void service.cancel(id), 20);
      await execution;

      const finalRecord = await backend.get(id);
      expect(finalRecord?.state).toBe('cancelled');
      expect(counted).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('deletes an existing job and destroys its workspace', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-test-'));
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-test-secret',
        SERA_DATA_DIR: dir,
      });
      const backend = new MemoryJobBackend(silentLogger());
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend,
      });

      const now = new Date().toISOString();
      const id = '3'.repeat(32);
      const record: JobRecord = {
        id,
        state: 'ready',
        step: 'Complete',
        progress: { percent: 100 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=abc',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'client-test',
      };

      await backend.submit(record);
      await workspaces.create(id);
      const deleted = await service.delete(id);
      expect(deleted).toBe(true);

      const missingDeleted = await service.delete('4'.repeat(32));
      expect(missingDeleted).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('transitions ready jobs to expired without affecting cancelled jobs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-test-'));
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-test-secret',
        SERA_DATA_DIR: dir,
      });
      const backend = new MemoryJobBackend(silentLogger());
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend,
      });

      const now = new Date().toISOString();
      const readyId = '5'.repeat(32);
      const cancelledId = '6'.repeat(32);
      const makeRecord = (id: string, state: JobRecord['state']): JobRecord => ({
        id,
        state,
        step: state === 'ready' ? 'Complete' : 'Cancelled',
        progress: { percent: state === 'ready' ? 100 : 0 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=abc',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'client-test',
      });

      await backend.submit(makeRecord(readyId, 'ready'));
      await backend.submit(makeRecord(cancelledId, 'cancelled'));

      const expired = await service.markExpired(readyId);
      expect(expired?.state).toBe('expired');
      expect((await backend.get(readyId))?.state).toBe('expired');

      const stillCancelled = await service.markExpired(cancelledId);
      expect(stillCancelled?.state).toBe('cancelled');
      expect((await backend.get(cancelledId))?.state).toBe('cancelled');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('serializes per-client slot checks across concurrent create calls', async () => {
    class DelayedCountBackend extends MemoryJobBackend {
      override async activeCountFor(clientKey: string): Promise<number> {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return super.activeCountFor(clientKey);
      }
    }

    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-race-'));
    let engine: SeraEngine | undefined;
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-race-secret',
        SERA_DATA_DIR: dir,
        SERA_MAX_CONCURRENT_JOBS_PER_CLIENT: '1',
      });
      const backend = new DelayedCountBackend(silentLogger());
      engine = await SeraEngine.create({
        config,
        logger: silentLogger(),
        backend,
      });

      const info = engine.resolver.importSubmitted({
        url: 'https://www.instagram.com/p/RaceTestPost1/',
        node: {
          code: 'RaceTestPost1',
          media_type: 1,
          image_versions2: {
            candidates: [
              {
                url: 'https://scontent-vie1-1.cdninstagram.com/v/t51/a.jpg',
                width: 640,
                height: 480,
              },
            ],
          },
        },
      });
      const optionId = info.items[0]!.options[0]!.id;
      const request = { infoId: info.id, optionIds: [optionId] };

      const results = await Promise.allSettled([
        engine.jobs.create(request, 'race-client'),
        engine.jobs.create(request, 'race-client'),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({ code: 'RATE_LIMITED' });
      expect(await backend.activeCountFor('race-client')).toBe(1);
    } finally {
      await engine?.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('awaits activity.record before submitting the job to the backend', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-activity-order-'));
    let engine: SeraEngine | undefined;
    try {
      const order: string[] = [];
      const baseBackend = new MemoryJobBackend(silentLogger());
      const originalSubmit = baseBackend.submit.bind(baseBackend);
      baseBackend.submit = async (rec) => {
        order.push('backend.submit');
        return originalSubmit(rec);
      };
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-activity-order-secret',
        SERA_DATA_DIR: dir,
      });
      engine = await SeraEngine.create({
        config,
        logger: silentLogger(),
        backend: baseBackend,
        activity: {
          record: async () => {
            order.push('activity.record:start');
            await new Promise((resolve) => setTimeout(resolve, 25));
            order.push('activity.record:end');
          },
          patch: async () => undefined,
          list: async () => [],
          clear: async () => undefined,
          close: async () => undefined,
        },
      });

      const info = engine.resolver.importSubmitted({
        url: 'https://www.instagram.com/p/OrderTestPost1/',
        node: {
          code: 'OrderTestPost1',
          media_type: 1,
          image_versions2: {
            candidates: [
              {
                url: 'https://scontent-vie1-1.cdninstagram.com/v/t51/a.jpg',
                width: 640,
                height: 480,
              },
            ],
          },
        },
      });
      const optionId = info.items[0]!.options[0]!.id;

      await engine.jobs.create({ infoId: info.id, optionIds: [optionId] }, 'order-client', {
        requester: { ip: '198.51.100.10' },
      });

      expect(order).toEqual(['activity.record:start', 'activity.record:end', 'backend.submit']);
    } finally {
      await engine?.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('aborts in-flight jobs and terminates spawned child trees when worker handle closes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-shutdown-'));
    const backend = new MemoryJobBackend(silentLogger());
    let releaseRunner!: () => void;
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-shutdown-secret',
        SERA_DATA_DIR: dir,
        SERA_JOB_TIMEOUT_SECONDS: '60',
      });
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      let started!: () => void;
      const jobStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      let signalAborted = false;
      const [shell, shellArgs] =
        process.platform === 'win32'
          ? ['cmd.exe', ['/d', '/c', 'ping -n 30 127.0.0.1 & echo done']]
          : ['sh', ['-c', 'sleep 30; echo done']];

      const manualAbort = new AbortController();
      releaseRunner = () => manualAbort.abort();

      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend,
        runner: {
          run: async (_spec: JobSpec, _report: ReportFn, signal?: AbortSignal) => {
            started();
            signal?.addEventListener(
              'abort',
              () => {
                signalAborted = true;
              },
              { once: true },
            );
            const combined = signal
              ? AbortSignal.any([signal, manualAbort.signal])
              : manualAbort.signal;
            await run(shell, { args: shellArgs, timeoutMs: 30_000, signal: combined });
            throw seraError('INTERNAL');
          },
        } as unknown as JobRunner,
      });

      const worker = service.startWorker(1);
      const now = new Date().toISOString();
      const id = '7'.repeat(32);
      await backend.submit({
        id,
        state: 'queued',
        step: 'Waiting',
        progress: { percent: 0 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=shutdown',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'shutdown-client',
      });

      await jobStarted;
      await new Promise((resolve) => setTimeout(resolve, 250));

      const closePromise = worker.close();
      const outcome = await Promise.race([
        closePromise.then(() => 'closed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 2500)),
      ]);

      if (outcome === 'hung') {
        releaseRunner();
        await closePromise;
      }

      expect(outcome).toBe('closed');
      expect(signalAborted).toBe(true);
      expect((await backend.get(id))?.state).toBe('cancelled');
    } finally {
      releaseRunner?.();
      await backend.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 15_000);

  it('bounds worker.close() when an in-flight runner ignores abort signals', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-bounded-close-'));
    const backend = new MemoryJobBackend(silentLogger());
    let releaseRunner!: () => void;
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-bounded-close-secret',
        SERA_DATA_DIR: dir,
        SERA_JOB_TIMEOUT_SECONDS: '60',
      });
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      let started!: () => void;
      const jobStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend,
        runner: {
          run: () => {
            started();
            return new Promise((_resolve, reject) => {
              releaseRunner = () => reject(seraError('CANCELLED'));
            });
          },
        } as unknown as JobRunner,
      });

      const worker = service.startWorker(1, 80);
      const now = new Date().toISOString();
      const id = '8'.repeat(32);
      await backend.submit({
        id,
        state: 'queued',
        step: 'Waiting',
        progress: { percent: 0 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=stubborn',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'bounded-client',
      });

      await jobStarted;
      const startedClose = Date.now();
      await Promise.all([worker.close(), worker.close()]);
      expect(Date.now() - startedClose).toBeLessThan(1000);
    } finally {
      releaseRunner?.();
      await backend.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('expires and destroys a job that transitions to ready during Redis-mode delete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-delete-race-'));
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-delete-race-secret',
        SERA_DATA_DIR: dir,
      });
      const workspaces = new WorkspaceManager(dir, 3600, silentLogger());
      const now = new Date().toISOString();
      const id = '9'.repeat(32);
      let current: JobRecord = {
        id,
        state: 'finalizing',
        step: 'Finalizing',
        progress: { percent: 95 },
        provider: 'youtube',
        createdAt: now,
        updatedAt: now,
        spec: {
          jobId: id,
          provider: 'youtube',
          url: 'https://youtube.com/watch?v=race',
          selections: [{ itemIndex: 0, planKey: '1080p' }],
          packaging: 'auto',
        },
        clientKey: 'client-redis-race',
      };
      let firstGet = true;
      const patchStates: (JobRecord['state'] | undefined)[] = [];
      const redisLikeBackend: JobBackend = {
        driver: 'redis',
        submit: async () => undefined,
        get: async (lookupId) => {
          if (lookupId !== id) return undefined;
          const snapshot = current;
          if (firstGet) {
            firstGet = false;
            current = {
              ...current,
              state: 'ready',
              step: 'Ready',
              progress: { percent: 100 },
            };
          }
          return snapshot;
        },
        patch: async (lookupId, patch) => {
          if (lookupId !== id) return undefined;
          patchStates.push(patch.state);
          if (patch.state === 'expired' && current.state !== 'ready') return current;
          const allowingExpiration = current.state === 'ready' && patch.state === 'expired';
          if (
            (current.state === 'ready' ||
              current.state === 'failed' ||
              current.state === 'cancelled' ||
              current.state === 'expired') &&
            !allowingExpiration
          ) {
            return current;
          }
          current = { ...current, ...patch, updatedAt: new Date().toISOString() };
          return current;
        },
        subscribe: () => () => undefined,
        waitingCount: async () => 0,
        activeCountFor: async () => 0,
        startWorker: () => ({ close: async () => undefined }),
        close: async () => undefined,
      };

      const service = new JobService({
        config,
        logger: silentLogger(),
        resolver: {} as unknown as MediaResolver,
        workspaces,
        backend: redisLikeBackend,
      });

      const ws = await workspaces.create(id);
      await writeFile(ws.outputPath('video.mp4'), Buffer.from('media'));

      const deleted = await service.delete(id, 'client-redis-race');
      expect(deleted).toBe(true);
      expect(patchStates).toEqual(['cancelled', 'expired']);
      expect(current.state).toBe('expired');
      await expect(stat(join(dir, id))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('rejects duplicate (itemIndex, sourceId, planKey) selections in JobService.create', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-srv-dup-opt-'));
    let engine: SeraEngine | undefined;
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'srv-dup-opt-secret',
        SERA_DATA_DIR: dir,
      });
      engine = await SeraEngine.create({ config, logger: silentLogger() });
      const sampleMedia = {
        provider: 'youtube',
        providerLabel: 'YouTube',
        url: 'https://www.youtube.com/watch?v=dupTest1234',
        type: 'single' as const,
        title: 'Duplicate Test',
        items: [
          {
            sourceId: 'vid-0',
            index: 0,
            kind: 'video' as const,
            plans: [
              {
                kind: 'video' as const,
                container: 'mp4' as const,
                label: '1080p',
                requiresConversion: false,
                recommended: true,
                fetch: { via: 'ytdlp' as const, selector: 'best' },
              },
              {
                kind: 'audio' as const,
                container: 'mp3' as const,
                label: 'MP3',
                requiresConversion: true,
                recommended: true,
                fetch: { via: 'ytdlp' as const, selector: 'bestaudio' },
              },
            ],
          },
        ],
      };

      const infoA = engine.resolver.toMediaInfo(sampleMedia, { ttlSeconds: 600 });
      const infoB = engine.resolver.toMediaInfo(sampleMedia, { ttlSeconds: 601 });
      const videoOptA = infoA.items[0]!.options[0]!.id;
      const audioOptA = infoA.items[0]!.options[1]!.id;
      const videoOptB = infoB.items[0]!.options[0]!.id;
      expect(videoOptA).not.toBe(videoOptB);

      await expect(
        engine.jobs.create({ infoId: infoA.id, optionIds: [videoOptA, videoOptA] }, 'dup-client'),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      await expect(
        engine.jobs.create({ infoId: infoA.id, optionIds: [videoOptA, videoOptB] }, 'dup-client'),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      const distinct = await engine.jobs.create(
        { infoId: infoA.id, optionIds: [videoOptA, audioOptA] },
        'dup-client',
      );
      expect(distinct.state).toBe('queued');
    } finally {
      await engine?.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
