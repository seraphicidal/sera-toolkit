import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { seraError } from '../errors.js';
import { silentLogger } from '../logging.js';
import { declare } from '../providers/capabilities.js';
import { buildMediaInfo } from '../resolver-tokens.js';
import type { ResolvedMedia } from '../providers/types.js';
import { ExtractionNodeRegistry } from './remote.js';
import { ExtractionRouter, type ExtractionBackend } from './router.js';
import { closeYtdlpWorkers, dumpInfo } from './ytdlp.js';

function makeResolved(overrides: Partial<ResolvedMedia> = {}): ResolvedMedia {
  return {
    provider: 'youtube',
    providerLabel: 'YouTube',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    type: 'single',
    title: 'Sample',
    items: [
      {
        index: 0,
        kind: 'video',
        title: 'Sample',
        container: 'mp4',
        plans: [
          {
            kind: 'video',
            container: 'mp4',
            label: '720p',
            directUrl: 'https://video.twimg.com/ext_tw_video/123/pu/vid/720.mp4',
            requiresConversion: false,
            recommended: true,
            fetch: { via: 'ytdlp', selector: '22' },
          },
          {
            kind: 'audio',
            container: 'mp3',
            label: 'Original',
            requiresConversion: false,
            recommended: true,
            fetch: { via: 'direct', url: 'https://media.example.com/track.mp3' },
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('Phase 1 speed upgrades', () => {
  afterAll(() => {
    closeYtdlpWorkers();
  });

  it('opens adaptive egress circuit breaker after primary egress failure and recovers via half-open probe', async () => {
    let now = 1_000_000;
    let primaryCalls = 0;
    let residentialCalls = 0;
    let primaryShouldFail = true;

    const primary: ExtractionBackend = {
      id: 'local',
      kind: 'local',
      networkClass: 'datacenter',
      providers: ['*'],
      isHealthy: () => true,
      resolve: async () => {
        primaryCalls += 1;
        if (primaryShouldFail) {
          throw seraError('SOURCE_BLOCKED', { detail: 'bot check' });
        }
        return makeResolved();
      },
    };
    const residential: ExtractionBackend = {
      id: 'residential-node',
      kind: 'remote',
      networkClass: 'residential',
      providers: ['*'],
      isHealthy: () => true,
      resolve: async () => {
        residentialCalls += 1;
        return makeResolved({ remoteBackend: 'residential-node', preferredNodeId: 'phone-1' });
      },
    };

    const router = new ExtractionRouter({
      primary,
      fallbacks: () => [residential],
      capabilitiesOf: () => declare({ residentialFallback: true, cloudExtraction: true }),
      preferRemote: false,
      logger: silentLogger(),
      now: () => now,
    });
    const url = new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    await router.resolve(url, 'youtube');
    expect(primaryCalls).toBe(1);
    expect(residentialCalls).toBe(1);

    now += 10_000;
    await router.resolve(url, 'youtube');
    expect(primaryCalls).toBe(1);
    expect(residentialCalls).toBe(2);

    primaryShouldFail = false;
    now += 5 * 60_000 + 1;
    const recovered = await router.resolve(url, 'youtube');
    expect(primaryCalls).toBe(2);
    expect(recovered.backend).toBe('local');

    now += 1_000;
    await router.resolve(url, 'youtube');
    expect(primaryCalls).toBe(3);
  });

  it('routes jobs to preferredNodeId when healthy and skips primary grace when primaries are saturated', async () => {
    const registry = new ExtractionNodeRegistry(silentLogger(), 60_000, 500);
    registry.register('primary-a', ['youtube'], 1, 'residential', ['trim'], {
      role: 'primary',
      priority: 100,
    });
    registry.register('primary-b', ['youtube'], 1, 'residential', ['trim'], {
      role: 'primary',
      priority: 100,
    });
    registry.register('backup-phone', ['youtube'], 2, 'residential', ['trim'], {
      role: 'backup',
      priority: 10,
    });

    const jobA = registry.dispatchJob({
      kind: 'job',
      url: 'https://www.youtube.com/watch?v=1',
      providerId: 'youtube',
      planKeys: ['video/mp4/720p'],
      preferredNodeId: 'primary-b',
    });

    const claimB = await registry.claim('primary-b', ['youtube'], 1, 50, 'residential', ['trim'], {
      role: 'primary',
      priority: 100,
    });
    expect(claimB?.preferredNodeId).toBe('primary-b');

    const jobB = registry.dispatchJob({
      kind: 'job',
      url: 'https://www.youtube.com/watch?v=2',
      providerId: 'youtube',
      planKeys: ['video/mp4/720p'],
    });
    const claimA = await registry.claim('primary-a', ['youtube'], 1, 50, 'residential', ['trim'], {
      role: 'primary',
      priority: 100,
    });
    expect(claimA).toBeDefined();

    const jobC = registry.dispatchJob({
      kind: 'job',
      url: 'https://www.youtube.com/watch?v=3',
      providerId: 'youtube',
      planKeys: ['video/mp4/720p'],
    });
    const startedAt = Date.now();
    const backupClaim = await registry.claim(
      'backup-phone',
      ['youtube'],
      2,
      400,
      'residential',
      ['trim'],
      { role: 'backup', priority: 10 },
    );
    const elapsedMs = Date.now() - startedAt;
    expect(backupClaim).toBeDefined();
    expect(elapsedMs).toBeLessThan(300);

    registry.fail(claimB!.id, seraError('CANCELLED'));
    registry.fail(claimA!.id, seraError('CANCELLED'));
    registry.fail(backupClaim!.id, seraError('CANCELLED'));
    await Promise.allSettled([jobA, jobB, jobC]);
  });

  it('generates direct streamUrl for direct audio, progressive yt-dlp, and allowlisted remote CDNs', () => {
    const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', SERA_SECRET: 'stream-sec' });
    const localInfo = buildMediaInfo(makeResolved(), config);
    const localOpts = localInfo.items[0]?.options ?? [];
    expect(localOpts[0]?.streamUrl).toMatch(/^\/api\/media\/stream\//);
    expect(localOpts[1]?.streamUrl).toMatch(/^\/api\/media\/stream\//);

    const remoteAllowlisted = buildMediaInfo(
      makeResolved({ remoteBackend: 'residential-node' }),
      config,
    );
    const remoteOpts = remoteAllowlisted.items[0]?.options ?? [];
    expect(remoteOpts[0]?.streamUrl).toMatch(/^\/api\/media\/stream\//);
    expect(remoteOpts[1]?.streamUrl).toBeUndefined();
  });

  it('uses persistent warm Python yt_dlp worker for Python zipapp binaries across repeated dumpInfo calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-ytdlp-worker-'));
    try {
      const modPath = join(dir, 'yt_dlp_init.py');
      const zipPath = join(dir, 'yt-dlp');
      await writeFile(
        modPath,
        [
          'import os',
          'class _Parsed:',
          '    def __init__(self, ydl_opts):',
          '        self.ydl_opts = ydl_opts',
          'def parse_options(args):',
          '    return _Parsed({"args": list(args)})',
          'class YoutubeDL:',
          '    def __init__(self, opts):',
          '        self.opts = opts',
          '    def __enter__(self):',
          '        return self',
          '    def __exit__(self, *args):',
          '        return False',
          '    def extract_info(self, url, download=False):',
          '        return {"id": "warm123", "title": f"pid-{os.getpid()}", "webpage_url": url, "ext": "mp4"}',
          '    def sanitize_info(self, info):',
          '        return info',
          '',
        ].join('\n'),
        'utf8',
      );
      const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
      execFileSync(
        pythonBin,
        [
          '-c',
          'import sys, zipfile; zf = zipfile.ZipFile(sys.argv[1], "w"); zf.write(sys.argv[2], "yt_dlp/__init__.py"); zf.close()',
          zipPath,
          modPath,
        ],
        { stdio: 'ignore' },
      );
      const rawZip = await import('node:fs/promises').then((fs) => fs.readFile(zipPath));
      const zipapp = Buffer.concat([Buffer.from('#!/usr/bin/env python3\n', 'utf8'), rawZip]);
      await writeFile(zipPath, zipapp);
      await chmod(zipPath, 0o755).catch(() => undefined);

      const first = await dumpInfo('https://example.com/v1', {
        binary: zipPath,
        timeoutMs: 15_000,
      });
      const second = await dumpInfo('https://example.com/v2', {
        binary: zipPath,
        timeoutMs: 15_000,
      });
      expect(first.id).toBe('warm123');
      expect(second.id).toBe('warm123');
      expect(first.title).toBe(second.title);
      expect(first.title).toMatch(/^pid-\d+$/);

      const exeSiblingPath = join(dir, 'yt-dlp.exe');
      const pyzSiblingPath = join(dir, 'yt-dlp.pyz');
      await writeFile(exeSiblingPath, Buffer.from('MZfake-exe', 'utf8'));
      await writeFile(pyzSiblingPath, zipapp);
      const viaSibling = await dumpInfo('https://example.com/v3', {
        binary: exeSiblingPath,
        timeoutMs: 15_000,
      });
      expect(viaSibling.id).toBe('warm123');
      expect(viaSibling.title).toMatch(/^pid-\d+$/);
    } finally {
      closeYtdlpWorkers();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
