import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logging.js';

interface MockWorkerRecord {
  readonly queueName: string;
  readonly opts: Record<string, unknown>;
  readonly closeCalls: (boolean | undefined)[];
  readonly cancelAllCalls: (string | undefined)[];
  hangGracefulClose: boolean;
}

class MockRedisClient extends EventEmitter {
  static instances: MockRedisClient[] = [];
  readonly options: Record<string, unknown> = {};
  subscribeImpl: (channel: string) => Promise<number> = async () => 1;
  readonly subscribeCalls: string[] = [];
  disconnected = false;

  constructor(_urlOrOpts?: unknown, _extra?: unknown) {
    super();
    MockRedisClient.instances.push(this);
  }

  subscribe(channel: string): Promise<number> {
    this.subscribeCalls.push(channel);
    return this.subscribeImpl(channel);
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

const workerRecords: MockWorkerRecord[] = [];

class MockQueue {
  close = vi.fn(async () => undefined);
  add = vi.fn(async () => undefined);
  getWaitingCount = vi.fn(async () => 0);
}

class MockWorker extends EventEmitter {
  readonly record: MockWorkerRecord;

  constructor(queueName: string, _processor: unknown, opts: Record<string, unknown>) {
    super();
    this.record = {
      queueName,
      opts,
      closeCalls: [],
      cancelAllCalls: [],
      hangGracefulClose: false,
    };
    workerRecords.push(this.record);
  }

  cancelAllJobs(reason?: string): void {
    this.record.cancelAllCalls.push(reason);
  }

  close(force?: boolean): Promise<void> {
    this.record.closeCalls.push(force);
    if (!force && this.record.hangGracefulClose) {
      return new Promise<void>(() => undefined);
    }
    return Promise.resolve();
  }
}

vi.mock('ioredis', () => ({
  Redis: MockRedisClient,
}));

vi.mock('bullmq', () => ({
  Queue: MockQueue,
  Worker: MockWorker,
}));

const { RedisJobBackend } = await import('./redis.js');

describe('RedisJobBackend worker options and shutdown resilience', () => {
  beforeEach(() => {
    MockRedisClient.instances = [];
    workerRecords.length = 0;
  });

  it('configures BullMQ lockDuration and stalledInterval safely for long jobs', async () => {
    const backend = new RedisJobBackend('redis://127.0.0.1:6379', silentLogger());
    const handle = backend.startWorker(async () => undefined, 2);

    expect(workerRecords).toHaveLength(1);
    const opts = workerRecords[0]!.opts;
    expect(typeof opts.lockDuration).toBe('number');
    expect(typeof opts.stalledInterval).toBe('number');
    expect(Number(opts.lockDuration)).toBeGreaterThanOrEqual(120_000);
    expect(Number(opts.stalledInterval)).toBeGreaterThanOrEqual(60_000);
    expect(Number(opts.lockDuration)).toBeGreaterThanOrEqual(Number(opts.stalledInterval) * 2);

    await handle.close();
    await backend.close();
  });

  it('force-closes BullMQ worker and disconnects workerConnection past shutdown deadline', async () => {
    const backend = new RedisJobBackend('redis://127.0.0.1:6379', silentLogger(), 3600, {
      closeTimeoutMs: 40,
    });
    const handle = backend.startWorker(async () => undefined, 1);
    const workerRec = workerRecords[0]!;
    workerRec.hangGracefulClose = true;
    const workerRedis = MockRedisClient.instances[2]!;

    await handle.close();
    expect(workerRec.closeCalls).toEqual([false, true]);
    expect(workerRec.cancelAllCalls).toHaveLength(1);
    expect(workerRedis.disconnected).toBe(true);
    await backend.close();
  });
});
