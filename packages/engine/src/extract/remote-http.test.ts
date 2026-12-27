import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { silentLogger } from '../logging.js';
import type { ResolvedMedia } from '../providers/types.js';
import { RemoteOverHttp } from './remote-http.js';
import { remoteBackends } from './remote.js';

const TOKEN = 'over-http-token';

const media: ResolvedMedia = {
  provider: 'youtube',
  providerLabel: 'YouTube',
  url: 'https://www.youtube.com/watch?v=x',
  type: 'single',
  title: 'Resolved on the node',
  items: [
    {
      index: 0,
      kind: 'video',
      plans: [
        {
          kind: 'video',
          container: 'mp4',
          label: '1080p',
          requiresConversion: false,
          recommended: true,
          fetch: { via: 'ytdlp', selector: 'best' },
        },
      ],
    },
  ],
};

let app: FastifyInstance;
let base: string;
let behaviour: 'resolve' | 'job' | 'fail' | 'slow' | 'stalled' = 'resolve';
let nodes: unknown[] = [];
const seen: { method: string; path: string; body?: unknown }[] = [];

beforeAll(async () => {
  app = Fastify({ logger: false });

  app.addHook('onRequest', (request, reply, done) => {
    seen.push({ method: request.method, path: request.url });
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      void reply.status(401).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
      return;
    }
    done();
  });

  app.get('/internal/extraction/nodes', () => ({ nodes }));

  let polls = 0;

  app.post('/internal/extraction/dispatch', (request) => {
    seen[seen.length - 1]!.body = request.body;
    polls = 0;
    return { taskId: 'task-1', nodeTaskId: 'node-task-1' };
  });

  app.get('/internal/extraction/dispatch/:taskId', () => {
    polls += 1;
    if (behaviour === 'stalled') {
      return {
        state: 'pending',
        nodeTaskId: 'node-task-1',
        claimedBy: 'node-a',
        progress: { percent: 10, step: 'Working' },
      };
    }
    if (behaviour === 'slow' && polls < 3) {
      return {
        state: 'pending',
        nodeTaskId: 'node-task-1',
        progress: { percent: polls * 25, step: 'Downloading' },
      };
    }
    if (behaviour === 'fail') {
      return {
        state: 'failed',
        nodeTaskId: 'node-task-1',
        error: {
          code: 'PRIVATE_CONTENT',
          message: 'That post is private.',
          detail: 'node said so',
        },
      };
    }
    if (behaviour === 'job') {
      return {
        state: 'done',
        nodeTaskId: 'node-task-1',
        files: [{ name: 'clip.mp4', mimeType: 'video/mp4', path: '/data/remote-1/clip.mp4' }],
      };
    }
    return { state: 'done', nodeTaskId: 'node-task-1', media };
  });

  app.post('/internal/extraction/dispatch/:taskId/ack', () => ({ acknowledged: true }));

  app.delete('/internal/extraction/dispatch/:taskId', () => ({ cancelled: true }));

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  base = `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`;
});

afterAll(async () => {
  await app.close();
});

const clientFor = () => new RemoteOverHttp(base, TOKEN, silentLogger(), 0, 10);

async function withStatus(client: RemoteOverHttp): Promise<RemoteOverHttp> {
  client.status();
  await (client as unknown as { refresh(): Promise<void> }).refresh();
  return client;
}

describe('a worker reaching the node through the API', () => {
  it('reports the nodes the API can see', async () => {
    nodes = [
      {
        id: 'home',
        providers: ['youtube'],
        networkClass: 'residential',
        capacity: 1,
        inFlight: 0,
        lastSeenMs: 100,
        healthy: true,
      },
    ];
    const client = await withStatus(clientFor());

    expect(client.hasHealthyNode()).toBe(true);
    expect(client.availableProviders()).toEqual(['youtube']);
    expect(client.networkClasses()).toEqual(['residential']);
  });

  it('propagates node role/priority and preserves wildcard provider lists', async () => {
    nodes = [
      {
        id: 'pc',
        providers: ['*'],
        networkClass: 'residential',
        capacity: 1,
        role: 'primary',
        priority: 10,
        inFlight: 0,
        lastSeenMs: 25,
        healthy: true,
      },
      {
        id: 'phone',
        providers: ['youtube'],
        networkClass: 'residential',
        capacity: 2,
        role: 'backup',
        priority: 0,
        inFlight: 0,
        lastSeenMs: 50,
        healthy: true,
      },
    ];
    const client = await withStatus(clientFor());

    expect(client.availableProviders('residential')).toEqual(['*']);
    expect(client.status()).toMatchObject([
      { id: 'pc', role: 'primary', priority: 10 },
      { id: 'phone', role: 'backup', priority: 0 },
    ]);
    nodes = [
      {
        id: 'home',
        providers: ['youtube'],
        networkClass: 'residential',
        capacity: 1,
        inFlight: 0,
        lastSeenMs: 100,
        healthy: true,
      },
    ];
  });

  it('offers the router a backend, which is the whole point', async () => {
    const client = await withStatus(clientFor());
    const backends = remoteBackends(client);

    expect(backends).toHaveLength(1);
    expect(backends[0]?.kind).toBe('remote');
    expect(backends[0]?.networkClass).toBe('residential');
    expect(backends[0]?.providers).toEqual(['youtube']);
  });

  it('counts an unhealthy or absent node as no fallback', async () => {
    nodes = [];
    const empty = await withStatus(clientFor());
    expect(empty.hasHealthyNode()).toBe(false);
    expect(remoteBackends(empty)).toEqual([]);

    nodes = [
      {
        id: 'stale',
        providers: ['youtube'],
        networkClass: 'residential',
        capacity: 1,
        inFlight: 0,
        lastSeenMs: 999_999,
        healthy: false,
      },
    ];
    const stale = await withStatus(clientFor());
    expect(stale.hasHealthyNode()).toBe(false);
  });

  it('treats an unreachable control plane as no nodes, not as an error', async () => {
    const unreachable = new RemoteOverHttp('http://127.0.0.1:1', TOKEN, silentLogger(), 0, 10);
    await withStatus(unreachable);
    expect(unreachable.hasHealthyNode()).toBe(false);
  });

  it('dispatches a resolve and gets the media back', async () => {
    behaviour = 'resolve';
    const resolved = await clientFor().dispatch({
      kind: 'resolve',
      url: 'https://www.youtube.com/watch?v=x',
      providerId: 'youtube',
    });
    expect(resolved.title).toBe('Resolved on the node');

    const post = seen.find((entry) => entry.method === 'POST');
    expect(post?.body).toMatchObject({ kind: 'resolve', providerId: 'youtube' });
  });

  it('dispatches a job and gets the files the node uploaded', async () => {
    behaviour = 'job';
    const files = await clientFor().dispatchJob({
      kind: 'job',
      url: 'https://www.youtube.com/watch?v=x',
      providerId: 'youtube',
      planKeys: ['video/mp4/1080p'],
    });
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe('/data/remote-1/clip.mp4');
  });

  it('passes progress through while it waits', async () => {
    behaviour = 'slow';
    const percents: number[] = [];
    await clientFor().dispatch(
      { kind: 'resolve', url: 'https://www.youtube.com/watch?v=x', providerId: 'youtube' },
      { onProgress: (progress) => percents.push(progress.percent) },
    );
    expect(percents.length).toBeGreaterThan(0);
  });

  it('brings back the failure the node reported, not a generic one', async () => {
    behaviour = 'fail';
    await expect(
      clientFor().dispatch({
        kind: 'resolve',
        url: 'https://www.youtube.com/watch?v=x',
        providerId: 'youtube',
      }),
    ).rejects.toMatchObject({ code: 'PRIVATE_CONTENT' });
  });

  it('refuses to work without the token', async () => {
    behaviour = 'resolve';
    const wrong = new RemoteOverHttp(base, 'not-the-token', silentLogger(), 0, 10);
    await expect(
      wrong.dispatch({
        kind: 'resolve',
        url: 'https://www.youtube.com/watch?v=x',
        providerId: 'youtube',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('awaits initial node list refresh via waitForInitialRefresh so cold-start status is populated', async () => {
    nodes = [
      {
        id: 'cold-start-node',
        providers: ['*'],
        networkClass: 'residential',
        capacity: 1,
        inFlight: 0,
        lastSeenMs: 10,
        healthy: true,
      },
    ];
    const client = clientFor();
    try {
      await client.waitForInitialRefresh();
      expect(client.hasHealthyNode('residential')).toBe(true);
      expect(client.availableProviders('residential')).toEqual(['*']);
    } finally {
      client.close();
    }
  });

  it('reports nodeTaskId to onTaskId and acknowledges completed dispatches', async () => {
    behaviour = 'job';
    seen.length = 0;
    const client = clientFor();
    const taskIds: string[] = [];
    const dispatchIds: string[] = [];
    try {
      const files = await client.dispatchJob(
        {
          kind: 'job',
          url: 'https://www.youtube.com/watch?v=x',
          providerId: 'youtube',
          planKeys: ['video/mp4/1080p'],
        },
        {
          onTaskId: (id) => taskIds.push(id),
          onDispatchId: (id) => dispatchIds.push(id),
        },
      );
      expect(files).toHaveLength(1);
      expect(taskIds).toEqual(['node-task-1']);
      expect(dispatchIds).toEqual(['task-1']);
      expect(seen.some((entry) => entry.path === '/internal/extraction/dispatch/task-1/ack')).toBe(
        false,
      );

      await client.acknowledgeDispatch(dispatchIds[0]!);
      expect(
        seen.some(
          (entry) =>
            entry.method === 'POST' && entry.path === '/internal/extraction/dispatch/task-1/ack',
        ),
      ).toBe(true);
    } finally {
      client.close();
    }
  });

  it('continues immediately without sleeping when progress changes in under 200ms', async () => {
    behaviour = 'slow';
    const client = new RemoteOverHttp(base, TOKEN, silentLogger(), 0, 2_000);
    const percents: number[] = [];
    const startedAt = Date.now();
    try {
      await client.dispatch(
        { kind: 'resolve', url: 'https://www.youtube.com/watch?v=x', providerId: 'youtube' },
        { onProgress: (progress) => percents.push(progress.percent) },
      );
      expect(percents).toEqual([25, 50]);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      client.close();
    }
  });

  it('aborts immediately during fallback sleep when state is unchanged', async () => {
    behaviour = 'stalled';
    const client = new RemoteOverHttp(base, TOKEN, silentLogger(), 0, 5_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 80);
    const startedAt = Date.now();
    try {
      await expect(
        client.dispatch(
          { kind: 'resolve', url: 'https://www.youtube.com/watch?v=x', providerId: 'youtube' },
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      clearTimeout(timer);
      client.close();
    }
  });
});
