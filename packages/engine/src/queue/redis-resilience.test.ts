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
  static nextSubscribeImpl: ((channel: string) => Promise<number>) | undefined;
  readonly options: Record<string, unknown> = {};
  subscribeImpl: (channel: string) => Promise<number>;
  readonly subscribeCalls: string[] = [];
  disconnected = false;

  constructor(_urlOrOpts?: unknown, _extra?: unknown) {
    super();
    this.subscribeImpl = MockRedisClient.nextSubscribeImpl ?? (async () => 1);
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
    MockRedisClient.nextSubscribeImpl = undefined;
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

  it('re-subscribes on subscriber ready after initial subscribe failure and gates ready() on active subscription', async () => {
    let shouldFail = true;
    MockRedisClient.nextSubscribeImpl = async () => {
      if (shouldFail) throw new Error('redis unavailable');
      return 1;
    };

    const backend = new RedisJobBackend('redis://127.0.0.1:6379', silentLogger());
    const subscriber = MockRedisClient.instances[1]!;

    await expect(backend.ready()).rejects.toThrow('redis unavailable');

    shouldFail = false;
    subscriber.emit('ready');
    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(backend.ready()).resolves.toBeUndefined();
    expect(subscriber.subscribeCalls.length).toBeGreaterThanOrEqual(2);

    const seen: string[] = [];
    backend.subscribe('job-pubsub-1', (rec) => seen.push(rec.state));
    subscriber.emit(
      'message',
      'sera:job-updates',
      JSON.stringify({
        id: 'job-pubsub-1',
        state: 'cancelled',
        step: 'Cancelled',
        progress: { percent: 0 },
        provider: 'direct',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        spec: {
          jobId: 'job-pubsub-1',
          provider: 'direct',
          url: 'https://example.com/v.mp4',
          selections: [{ itemIndex: 0, planKey: 'video/mp4/Original' }],
          packaging: 'auto',
        },
        clientKey: 'c1',
      }),
    );
    expect(seen).toEqual(['cancelled']);

    subscriber.emit('close');
    shouldFail = true;
    await expect(backend.ready()).rejects.toThrow('redis unavailable');

    shouldFail = false;
    subscriber.emit('ready');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(backend.ready()).resolves.toBeUndefined();

    await backend.close();
  });

  it('retries failed subscriptions automatically on backoff timer until recovered', async () => {
    let failuresRemaining = 2;
    MockRedisClient.nextSubscribeImpl = async () => {
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error('transient subscribe error');
      }
      return 1;
    };

    const backend = new RedisJobBackend('redis://127.0.0.1:6379', silentLogger(), 3600, {
      resubscribeRetryMs: 25,
    });
    const subscriber = MockRedisClient.instances[1]!;

    await new Promise((resolve) => setTimeout(resolve, 120));
    await expect(backend.ready()).resolves.toBeUndefined();
    expect(subscriber.subscribeCalls.length).toBeGreaterThanOrEqual(3);

    await backend.close();
  });
});
