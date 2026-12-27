import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { silentLogger } from '../logging.js';
import type { DownloadPlan, ResolvedItem, ResolvedMedia } from '../providers/types.js';
import { WorkspaceManager } from '../storage/workspace.js';
import { JobRunner, type JobSpec } from './runner.js';
import { JobService } from './service.js';
import { MediaResolver } from '../resolver.js';
import { MemoryJobBackend } from '../queue/memory.js';
import * as ytdlpModule from '../extract/ytdlp.js';

const run = promisify(execFile);
const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  SERA_SECRET: 'faster-downloads-secret',
  SERA_DATA_DIR: '.data/test',
  SERA_ITEM_CONCURRENCY: '2',
});

let dataDir: string;
let workspaces: WorkspaceManager;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sera-faster-'));
  workspaces = new WorkspaceManager(dataDir, 3600, silentLogger());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

async function realVideo(directory: string, name = 'media.mp4'): Promise<string> {
  const path = join(directory, name);
  await run(config.ffmpegPath, [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=64x64:rate=5:duration=1',
    '-pix_fmt',
    'yuv420p',
    path,
  ]);
  return path;
}

function plan(label: string): DownloadPlan {
  return {
    kind: 'video',
    container: 'mp4',
    label,
    requiresConversion: false,
    recommended: true,
    fetch: { via: 'ytdlp', selector: 'best' },
  };
}

const item0: ResolvedItem = {
  index: 0,
  kind: 'video',
  title: 'Item 1',
  plans: [plan('1080p')],
};

const item1: ResolvedItem = {
  index: 1,
  kind: 'video',
  title: 'Item 2',
  plans: [plan('1080p')],
};

const item2: ResolvedItem = {
  index: 2,
  kind: 'video',
  title: 'Item 3',
  plans: [plan('1080p')],
};

const item3: ResolvedItem = {
  index: 3,
  kind: 'video',
  title: 'Item 4',
  plans: [plan('1080p')],
};

const multiMedia: ResolvedMedia = {
  provider: 'youtube',
  providerLabel: 'YouTube',
  url: 'https://www.youtube.com/playlist?list=PL123',
  type: 'playlist',
  title: 'A playlist',
  items: [item0, item1, item2, item3],
};

describe('download acceleration and efficiency', () => {
  it('reuses spec.resolvedMedia without calling resolver.resolveCanonical when fresh', async () => {
    const resolveCanonical = vi.fn().mockRejectedValue(new Error('should not be called'));
    const runner = new JobRunner({
      config: { ...config, dataDir },
      logger: silentLogger(),
      resolver: { resolveCanonical, dispatcher: undefined } as never,
      workspaces,
    });

    const internals = runner as unknown as {
      fetchOne: (args: {
        plan: DownloadPlan;
        workspace: { scratchDir: string };
      }) => Promise<string>;
    };
    internals.fetchOne = (args) => realVideo(args.workspace.scratchDir);

    const spec: JobSpec = {
      jobId: '11111111111111111111111111111111',
      provider: 'youtube',
      url: multiMedia.url,
      selections: [{ itemIndex: 0, planKey: 'video/mp4/1080p' }],
      packaging: 'auto',
      resolvedMedia: multiMedia,
      resolvedAt: Date.now() - 5_000,
    };

    const result = await runner.run(spec, () => undefined);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(resolveCanonical).not.toHaveBeenCalled();
  });

  it('falls back to resolver.resolveCanonical when spec.resolvedAt is older than 30 minutes', async () => {
    const resolveCanonical = vi.fn().mockResolvedValue(multiMedia);
    const runner = new JobRunner({
      config: { ...config, dataDir },
      logger: silentLogger(),
      resolver: { resolveCanonical, dispatcher: undefined } as never,
      workspaces,
    });

    const internals = runner as unknown as {
      fetchOne: (args: {
        plan: DownloadPlan;
        workspace: { scratchDir: string };
      }) => Promise<string>;
    };
    internals.fetchOne = (args) => realVideo(args.workspace.scratchDir);

    const spec: JobSpec = {
      jobId: '22222222222222222222222222222222',
      provider: 'youtube',
      url: multiMedia.url,
      selections: [{ itemIndex: 0, planKey: 'video/mp4/1080p' }],
      packaging: 'auto',
      resolvedMedia: multiMedia,
      resolvedAt: Date.now() - 31 * 60_000,
    };

    const result = await runner.run(spec, () => undefined);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(resolveCanonical).toHaveBeenCalledTimes(1);
  });

  it('runs items with bounded concurrency, keeps progress monotonic, and preserves order', async () => {
    const runner = new JobRunner({
      config: { ...config, dataDir, itemConcurrency: 2 },
      logger: silentLogger(),
      resolver: {
        resolveCanonical: vi.fn().mockResolvedValue(multiMedia),
        dispatcher: undefined,
      } as never,
      workspaces,
    });

    let currentInFlight = 0;
    let maxInFlight = 0;
    const internals = runner as unknown as {
      fetchOne: (args: {
        plan: DownloadPlan;
        workspace: { scratchDir: string };
        index: number;
      }) => Promise<string>;
    };
    internals.fetchOne = async (args) => {
      currentInFlight++;
      maxInFlight = Math.max(maxInFlight, currentInFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
      currentInFlight--;
      return realVideo(args.workspace.scratchDir, `out-${args.index}.mp4`);
    };

    const percents: number[] = [];
    const spec: JobSpec = {
      jobId: '33333333333333333333333333333333',
      provider: 'youtube',
      url: multiMedia.url,
      selections: [
        { itemIndex: 0, planKey: 'video/mp4/1080p' },
        { itemIndex: 1, planKey: 'video/mp4/1080p' },
        { itemIndex: 2, planKey: 'video/mp4/1080p' },
        { itemIndex: 3, planKey: 'video/mp4/1080p' },
      ],
      packaging: 'individual',
      resolvedMedia: multiMedia,
      resolvedAt: Date.now(),
    };

    const result = await runner.run(spec, (update) => {
      percents.push(update.progress.percent);
    });

    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(result.files).toBeDefined();
    expect(result.files?.length).toBe(4);

    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]!).toBeGreaterThanOrEqual(percents[i - 1]!);
    }

    const names = result.files!.map((f) => f.name);
    expect(names[0]).toContain('Item 1');
    expect(names[1]).toContain('Item 2');
    expect(names[2]).toContain('Item 3');
    expect(names[3]).toContain('Item 4');
  });

  it('uses loadInfoJsonPath with ytdlp download and retries on 403', async () => {
    let callCount = 0;
    const pathsPassed: (string | undefined)[] = [];

    vi.spyOn(ytdlpModule, 'download').mockImplementation(async (req) => {
      callCount++;
      pathsPassed.push(req.loadInfoJsonPath);
      if (callCount === 1) {
        throw Object.assign(new Error('HTTP Error 403: Forbidden'), { code: 'NETWORK_ERROR' });
      }
      await realVideo(req.workdir, 'media.mp4');
    });

    const runner = new JobRunner({
      config: { ...config, dataDir },
      logger: silentLogger(),
      resolver: {
        resolveCanonical: vi.fn().mockResolvedValue(multiMedia),
        dispatcher: undefined,
      } as never,
      workspaces,
    });

    const spec: JobSpec = {
      jobId: '44444444444444444444444444444444',
      provider: 'youtube',
      url: multiMedia.url,
      selections: [{ itemIndex: 0, planKey: 'video/mp4/1080p' }],
      packaging: 'auto',
      resolvedMedia: multiMedia,
      rawInfoJson: JSON.stringify({ id: 'test', title: 'test' }),
      resolvedAt: Date.now(),
    };

    const result = await runner.run(spec, () => undefined);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(callCount).toBe(2);
    expect(pathsPassed[0]).toContain('info.json');
    expect(pathsPassed[1]).toBeUndefined();
  });

  it('attaches cached resolution to spec in JobService.create', async () => {
    const resolver = new MediaResolver({ config, logger: silentLogger() });
    const info = resolver.toMediaInfo(multiMedia);
    resolver.setCached('youtube', multiMedia.url, {
      media: multiMedia,
      backend: 'local',
      networkClass: 'datacenter',
      remote: false,
      fallbackUsed: false,
      attempts: 1,
      rawInfoJson: '{"id":"xyz"}',
      rawInfoUrl: multiMedia.url,
      resolvedAt: 123456789,
    });

    const backend = new MemoryJobBackend(silentLogger());
    const service = new JobService({
      config,
      logger: silentLogger(),
      resolver,
      workspaces,
      backend,
    });

    const job = await service.create(
      { infoId: info.id, optionIds: [info.items[0]!.options[0]!.id] },
      'test-client',
    );

    const record = await backend.get(job.id);
    expect(record?.spec.resolvedMedia).toEqual(multiMedia);
    expect(record?.spec.rawInfoJson).toBe('{"id":"xyz"}');
    expect(record?.spec.rawInfoUrl).toBe(multiMedia.url);
    expect(record?.spec.resolvedAt).toBe(123456789);
  });

  it('skips loadInfoJsonPath when rawInfoUrl does not match item target URL', async () => {
    const pathsPassed: (string | undefined)[] = [];
    vi.spyOn(ytdlpModule, 'download').mockImplementation(async (req) => {
      pathsPassed.push(req.loadInfoJsonPath);
      await realVideo(req.workdir, 'media.mp4');
    });

    const singleWithDifferentTarget: ResolvedMedia = {
      provider: 'generic',
      providerLabel: 'Web page',
      url: 'https://blog.example/post',
      type: 'single',
      title: 'Embedded Clip',
      items: [
        {
          index: 0,
          kind: 'video',
          title: 'Clip',
          plans: [
            {
              kind: 'video',
              container: 'mp4',
              label: '1080p',
              requiresConversion: false,
              recommended: true,
              fetch: {
                via: 'ytdlp',
                selector: 'best',
                target: 'https://cdn.example/actual.m3u8',
              },
            },
          ],
        },
      ],
    };

    const runner = new JobRunner({
      config: { ...config, dataDir },
      logger: silentLogger(),
      resolver: {
        resolveCanonical: vi.fn().mockResolvedValue(singleWithDifferentTarget),
        dispatcher: undefined,
      } as never,
      workspaces,
    });

    await runner.run(
      {
        jobId: '44444444444444444444444444444445',
        provider: 'generic',
        url: singleWithDifferentTarget.url,
        selections: [{ itemIndex: 0, planKey: 'video/mp4/1080p' }],
        packaging: 'auto',
        resolvedMedia: singleWithDifferentTarget,
        rawInfoJson: JSON.stringify({ id: 'stale', webpage_url: 'https://blog.example/post' }),
        rawInfoUrl: 'https://blog.example/post',
        resolvedAt: Date.now(),
      },
      () => undefined,
    );

    expect(pathsPassed).toEqual([undefined]);

    await runner.run(
      {
        jobId: '44444444444444444444444444444446',
        provider: 'generic',
        url: singleWithDifferentTarget.url,
        selections: [{ itemIndex: 0, planKey: 'video/mp4/1080p' }],
        packaging: 'auto',
        resolvedMedia: singleWithDifferentTarget,
        rawInfoJson: JSON.stringify({
          id: 'exact',
          webpage_url: 'https://cdn.example/actual.m3u8',
        }),
        rawInfoUrl: 'https://cdn.example/actual.m3u8',
        resolvedAt: Date.now(),
      },
      () => undefined,
    );

    expect(pathsPassed[1]).toContain('info.json');
  });

  it('enforces shared cumulative byte budget across sequential items before fetching remaining items', async () => {
    const requested: string[] = [];
    const payload = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(10 * 1024 - 4, 0x22),
    ]);
    const server = createServer((req, res) => {
      requested.push(req.url ?? '');
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': String(payload.length),
      });
      res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = 'http://127.0.0.1:' + String(port);

    const budgetConfig = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_SECRET: 'budget-seq-secret',
      SERA_DATA_DIR: dataDir,
      SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
      SERA_MAX_FILESIZE_BYTES: String(15 * 1024),
      SERA_ITEM_CONCURRENCY: '1',
    });
    const resolver = new MediaResolver({ config: budgetConfig, logger: silentLogger() });
    try {
      const names = ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg'];
      const directMulti: ResolvedMedia = {
        provider: 'direct',
        providerLabel: 'Direct',
        url: `${baseUrl}/a.jpg`,
        type: 'collection',
        title: 'Four Photos',
        items: names.map((path, index) => ({
          index,
          kind: 'image',
          title: `Photo ${String(index + 1)}`,
          plans: [
            {
              kind: 'image',
              container: 'jpg',
              label: 'Original',
              requiresConversion: false,
              recommended: true,
              fetch: { via: 'direct', url: `${baseUrl}${path}` },
            },
          ],
        })),
      };

      const runner = new JobRunner({
        config: budgetConfig,
        logger: silentLogger(),
        resolver,
        workspaces,
      });

      await expect(
        runner.run(
          {
            jobId: '55555555555555555555555555555555',
            provider: 'direct',
            url: directMulti.url,
            selections: names.map((_, index) => ({
              itemIndex: index,
              planKey: 'image/jpg/Original',
            })),
            packaging: 'individual',
            resolvedMedia: directMulti,
            resolvedAt: Date.now(),
          },
          () => undefined,
        ),
      ).rejects.toMatchObject({ code: 'TOO_LARGE' });

      expect(requested).toEqual(['/a.jpg', '/b.jpg']);
    } finally {
      await resolver.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts concurrent chunked downloads as soon as cumulative bytes exceed maxFilesizeBytes', async () => {
    const requested: string[] = [];
    let thirdChunksWritten = 0;
    const headChunk = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(5 * 1024 - 4, 0x33),
    ]);
    const bodyChunk = Buffer.alloc(5 * 1024, 0x34);
    const timers: ReturnType<typeof setTimeout>[] = [];

    const server = createServer((req, res) => {
      requested.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.write(headChunk);
      const t1 = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.write(bodyChunk);
        const t2 = setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          thirdChunksWritten += 1;
          res.end(bodyChunk);
        }, 280);
        timers.push(t2);
      }, 280);
      timers.push(t1);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = 'http://127.0.0.1:' + String(port);

    const budgetConfig = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_SECRET: 'budget-conc-secret',
      SERA_DATA_DIR: dataDir,
      SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
      SERA_MAX_FILESIZE_BYTES: String(16 * 1024),
      SERA_ITEM_CONCURRENCY: '2',
    });
    const resolver = new MediaResolver({ config: budgetConfig, logger: silentLogger() });
    try {
      const names = ['/s1.jpg', '/s2.jpg', '/s3.jpg'];
      const directMulti: ResolvedMedia = {
        provider: 'direct',
        providerLabel: 'Direct',
        url: `${baseUrl}/s1.jpg`,
        type: 'collection',
        title: 'Concurrent Photos',
        items: names.map((path, index) => ({
          index,
          kind: 'image',
          title: `Stream ${String(index + 1)}`,
          plans: [
            {
              kind: 'image',
              container: 'jpg',
              label: 'Original',
              requiresConversion: false,
              recommended: true,
              fetch: { via: 'direct', url: `${baseUrl}${path}` },
            },
          ],
        })),
      };

      const runner = new JobRunner({
        config: budgetConfig,
        logger: silentLogger(),
        resolver,
        workspaces,
      });

      await expect(
        runner.run(
          {
            jobId: '66666666666666666666666666666666',
            provider: 'direct',
            url: directMulti.url,
            selections: names.map((_, index) => ({
              itemIndex: index,
              planKey: 'image/jpg/Original',
            })),
            packaging: 'individual',
            resolvedMedia: directMulti,
            resolvedAt: Date.now(),
          },
          () => undefined,
        ),
      ).rejects.toMatchObject({ code: 'TOO_LARGE' });

      expect(requested).not.toContain('/s3.jpg');
      expect(thirdChunksWritten).toBe(0);
    } finally {
      for (const timer of timers) clearTimeout(timer);
      await resolver.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reuses resolver.getCached rawInfoJson after resolveCanonical and caches subtitles with retry fallback', async () => {
    const mediaWithSubtitles: ResolvedMedia = {
      ...multiMedia,
      items: [
        {
          ...item0,
          subtitles: [{ lang: 'en', label: 'English', auto: false }],
        },
      ],
    };
    const rawInfo = JSON.stringify({
      id: 'sub1',
      title: 'Item 1',
      webpage_url: mediaWithSubtitles.url,
    });
    const downloadPaths: (string | undefined)[] = [];
    const subtitlePaths: (string | undefined)[] = [];

    vi.spyOn(ytdlpModule, 'download').mockImplementation(async (req) => {
      downloadPaths.push(req.loadInfoJsonPath);
      await realVideo(req.workdir, 'media.mp4');
    });
    vi.spyOn(ytdlpModule, 'downloadSubtitles').mockImplementation(async (req) => {
      subtitlePaths.push(req.loadInfoJsonPath);
      if (subtitlePaths.length === 1) {
        throw Object.assign(new Error('expired cached subtitle URL'), { code: 'NETWORK_ERROR' });
      }
      const subPath = join(req.workdir, 'sub.en.vtt');
      await writeFile(subPath, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n', 'utf8');
      return subPath;
    });

    const getCached = vi.fn().mockReturnValue({
      media: mediaWithSubtitles,
      rawInfoJson: rawInfo,
      rawInfoUrl: mediaWithSubtitles.url,
      resolvedAt: Date.now(),
    });
    const runner = new JobRunner({
      config: { ...config, dataDir },
      logger: silentLogger(),
      resolver: {
        resolveCanonical: vi.fn().mockResolvedValue(mediaWithSubtitles),
        getCached,
        dispatcher: undefined,
      } as never,
      workspaces,
    });

    const result = await runner.run(
      {
        jobId: '77777777777777777777777777777777',
        provider: 'youtube',
        url: mediaWithSubtitles.url,
        selections: [{ itemIndex: 0, planKey: 'video/mp4/1080p' }],
        packaging: 'individual',
        subtitles: { lang: 'en', auto: false, format: 'vtt', only: false },
      },
      () => undefined,
    );

    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(getCached).toHaveBeenCalledWith('youtube', mediaWithSubtitles.url);
    expect(downloadPaths).toEqual([expect.stringContaining('info.json')]);
    expect(subtitlePaths).toEqual([expect.stringContaining('info.json'), undefined]);
  });

  it('attaches cached resolution snapshot for redis backends and hydrates in execute when needed', async () => {
    const resolver = new MediaResolver({ config, logger: silentLogger() });
    const info = resolver.toMediaInfo(multiMedia);
    resolver.setCached('youtube', multiMedia.url, {
      media: multiMedia,
      backend: 'local',
      networkClass: 'datacenter',
      remote: false,
      fallbackUsed: false,
      attempts: 1,
      rawInfoJson: '{"id":"redis-snap"}',
      rawInfoUrl: multiMedia.url,
      resolvedAt: 987654321,
    });

    let submittedSpec: JobSpec | undefined;
    const consumeSnapshot = vi.fn(async () => ({
      resolvedMedia: multiMedia,
      rawInfoJson: '{"id":"redis-snap"}',
      rawInfoUrl: multiMedia.url,
      resolvedAt: 987654321,
    }));
    const memoryBackend = new MemoryJobBackend(silentLogger());
    const redisLikeBackend = {
      driver: 'redis' as const,
      submit: vi.fn(async (record: { spec: JobSpec }) => {
        submittedSpec = record.spec;
        await memoryBackend.submit(record as never);
      }),
      get: memoryBackend.get.bind(memoryBackend),
      patch: memoryBackend.patch.bind(memoryBackend),
      subscribe: memoryBackend.subscribe.bind(memoryBackend),
      startWorker: memoryBackend.startWorker.bind(memoryBackend),
      waitingCount: memoryBackend.waitingCount.bind(memoryBackend),
      activeCountFor: memoryBackend.activeCountFor.bind(memoryBackend),
      consumeSnapshot,
      close: memoryBackend.close.bind(memoryBackend),
    };

    const service = new JobService({
      config,
      logger: silentLogger(),
      resolver,
      workspaces,
      backend: redisLikeBackend,
    });

    await service.create(
      { infoId: info.id, optionIds: [info.items[0]!.options[0]!.id] },
      'redis-client',
    );
    expect(submittedSpec?.resolvedMedia).toEqual(multiMedia);
    expect(submittedSpec?.rawInfoJson).toBe('{"id":"redis-snap"}');
    expect(submittedSpec?.rawInfoUrl).toBe(multiMedia.url);
    expect(submittedSpec?.resolvedAt).toBe(987654321);
  });
});
