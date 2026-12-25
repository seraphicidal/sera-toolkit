import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logging.js';

let onWorkspaceStat: ((targetPath: string) => Promise<void>) | undefined;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const target = String(args[0]);
      const result = await actual.stat(...args);
      if (onWorkspaceStat) {
        await onWorkspaceStat(target);
      }
      return result;
    },
  };
});

const fsPromises = await import('node:fs/promises');
const { WorkspaceManager } = await import('./workspace.js');

const RETENTION_SECONDS = 60;
const jobId = (n: number) => n.toString(16).padStart(32, '0');

describe('WorkspaceManager download lease and reap TOCTOU protection', () => {
  let root: string;
  let manager: InstanceType<typeof WorkspaceManager>;

  beforeEach(async () => {
    onWorkspaceStat = undefined;
    root = await fsPromises.mkdtemp(join(tmpdir(), 'sera-ws-toctou-'));
    manager = new WorkspaceManager(root, RETENTION_SECONDS, silentLogger());
  });

  afterEach(async () => {
    onWorkspaceStat = undefined;
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  async function age(id: string, secondsAgo: number): Promise<void> {
    const when = new Date(Date.now() - secondsAgo * 1000);
    await fsPromises.utimes(join(root, id), when, when);
  }

  it('awaits .dl-* lease creation before acquireDownload resolves', async () => {
    const id = jobId(101);
    await manager.create(id);

    const leaseResult = manager.acquireDownload(id);
    expect(leaseResult).toBeInstanceOf(Promise);
    const release = await leaseResult;
    const entries = await fsPromises.readdir(join(root, id));
    expect(entries.some((name) => name.startsWith('.dl-'))).toBe(true);
    release();
  });

  it('re-checks activeJobs before rm during reap', async () => {
    const id = jobId(102);
    await manager.create(id);
    await age(id, RETENTION_SECONDS + 30);
    const wsPath = join(root, id);

    onWorkspaceStat = async (targetPath) => {
      if (targetPath === wsPath) {
        onWorkspaceStat = undefined;
        manager.markActive(id);
      }
    };

    expect(await manager.reap()).toBe(0);
    expect(await fsPromises.readdir(root)).toContain(id);
    manager.markInactive(id);
  });

  it('re-checks activeDownloads before rm during reap', async () => {
    const id = jobId(103);
    await manager.create(id);
    await age(id, RETENTION_SECONDS + 30);
    const wsPath = join(root, id);
    let release: (() => void) | undefined;

    onWorkspaceStat = async (targetPath) => {
      if (targetPath === wsPath) {
        onWorkspaceStat = undefined;
        release = await manager.acquireDownload(id);
      }
    };

    expect(await manager.reap()).toBe(0);
    expect(await fsPromises.readdir(root)).toContain(id);
    release?.();
  });

  it('re-checks cross-process .dl-* lease files before rm during reap', async () => {
    const id = jobId(104);
    await manager.create(id);
    await age(id, RETENTION_SECONDS + 30);
    const wsPath = join(root, id);

    onWorkspaceStat = async (targetPath) => {
      if (targetPath === wsPath) {
        onWorkspaceStat = undefined;
        await fsPromises.writeFile(join(wsPath, '.dl-99999-aabbccddeeff'), '99999');
      }
    };

    expect(await manager.reap()).toBe(0);
    expect(await fsPromises.readdir(root)).toContain(id);
  });
});
