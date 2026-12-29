import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { RemoteTask, TaskActivityResponse } from '@sera/contracts/types';
import { GeoIpResolver, loadConfig, SeraEngine, silentLogger } from '@sera/engine';
import { buildServer } from '../server.js';

const NODE_TOKEN = 'node-activity-secret-token-123456';
const CANARY_TOKEN = 'canary-activity-secret-token-123456';

let app: FastifyInstance;
let engine: SeraEngine;
let dataDir: string;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sera-activity-api-'));
  const geoIp = new GeoIpResolver({
    enabled: true,
    lookup: async (ip) => {
      if (ip === '8.8.8.8') {
        return { place: 'Bratislava, Slovakia', countryCode: 'SK' };
      }
      if (ip === '1.1.1.1') {
        return { place: 'Vienna, Austria', countryCode: 'AT' };
      }
      return undefined;
    },
  });

  engine = await SeraEngine.create({
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_SECRET: 'test-activity-secret-123456789012',
      SERA_DATA_DIR: dataDir,
      SERA_TRUST_PROXY: '1',
      SERA_TRUSTED_EDGE: 'cloudflare',
      SERA_EXTRACTION_NODE_TOKENS: `phone-node:${NODE_TOKEN}`,
      SERA_EXTRACTION_CLAIM_HOLD_SECONDS: '5',
      SERA_EXTRACTION_PREFER_NODES: 'true',
      SERA_CANARY_TOKEN: CANARY_TOKEN,
    }),
    logger: silentLogger(),
    geoIp,
  });
  app = await buildServer(engine);
});

afterAll(async () => {
  await app?.close();
  await engine?.close();
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
});

describe('/internal/extraction/activity and requester propagation', () => {
  it('requires valid node authentication', async () => {
    const missing = await app.inject({ method: 'GET', url: '/internal/extraction/activity' });
    expect(missing.statusCode).toBe(401);

    const wrong = await app.inject({
      method: 'GET',
      url: '/internal/extraction/activity',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrong.statusCode).toBe(401);

    const ok = await app.inject({
      method: 'GET',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as TaskActivityResponse).entries).toEqual([]);
  });

  it('tracks resolve failures and successes with IP, place, and node attribution, and passes requester on RemoteTask', async () => {
    await app.inject({
      method: 'DELETE',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });

    const badResolve = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      headers: { 'x-forwarded-for': '8.8.8.8' },
      payload: { url: 'ftp://example.com/video.mp4' },
    });
    expect(badResolve.statusCode).toBe(400);

    const canaryResolve = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      headers: {
        'x-forwarded-for': '8.8.8.8',
        'x-sera-canary': CANARY_TOKEN,
      },
      payload: { url: 'ftp://example.com/video.mp4' },
    });
    expect(canaryResolve.statusCode).toBe(400);

    engine.extractionNodes.register('phone-node', ['youtube'], 2, 'residential', [
      'trim',
      'subtitles',
      'items',
    ]);

    const claimPromise = app.inject({
      method: 'POST',
      url: '/internal/extraction/claim',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
      payload: {
        nodeId: 'phone-node',
        providers: ['youtube'],
        capacity: 2,
        networkClass: 'residential',
        role: 'primary',
        features: ['trim', 'subtitles', 'items'],
      },
    });

    const resolvePromise = app.inject({
      method: 'POST',
      url: '/api/media/info',
      headers: { 'x-forwarded-for': '1.1.1.1' },
      payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    });

    const claimedRes = await claimPromise;
    expect(claimedRes.statusCode).toBe(200);
    const task = claimedRes.json() as RemoteTask;
    expect(task.activityId).toMatch(/^req_/);
    expect(task.requester).toEqual({
      ip: '1.1.1.1',
      place: 'Vienna, Austria',
      countryCode: 'AT',
    });

    const submitResolved = await app.inject({
      method: 'POST',
      url: `/internal/extraction/${task.id}/resolved`,
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
      payload: {
        media: {
          provider: 'youtube',
          providerLabel: 'YouTube',
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          type: 'single',
          title: 'Test Video',
          items: [
            {
              index: 0,
              kind: 'video',
              plans: [
                {
                  kind: 'video',
                  container: 'mp4',
                  label: '720p',
                  requiresConversion: false,
                  recommended: true,
                  fetch: { via: 'direct', url: 'https://cdn.example.com/video.mp4' },
                },
              ],
            },
          ],
        },
      },
    });
    expect(submitResolved.statusCode).toBe(200);

    const resolveRes = await resolvePromise;
    expect(resolveRes.statusCode).toBe(200);

    const activityRes = await app.inject({
      method: 'GET',
      url: '/internal/extraction/activity?limit=10',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });
    expect(activityRes.statusCode).toBe(200);
    const { entries } = activityRes.json() as TaskActivityResponse;
    expect(entries).toHaveLength(2);

    const [succeededEntry, failedEntry] = entries;
    expect(succeededEntry).toMatchObject({
      id: task.activityId,
      kind: 'resolve',
      status: 'succeeded',
      provider: 'youtube',
      targetHost: 'www.youtube.com',
      ip: '1.1.1.1',
      place: 'Vienna, Austria',
      countryCode: 'AT',
      handledBy: 'phone-node',
    });

    expect(failedEntry).toMatchObject({
      kind: 'resolve',
      status: 'failed',
      ip: '8.8.8.8',
      place: 'Bratislava, Slovakia',
      countryCode: 'SK',
      handledBy: 'server',
      errorCode: 'INVALID_URL',
    });
  });

  it('tracks job creation failures and clears history cleanly', async () => {
    const badJob = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: {
        'cf-connecting-ip': '9.9.9.9',
        'cf-ipcity': 'Ko%C5%A1ice',
        'cf-ipcountry': 'SK',
      },
      payload: { infoId: 'invalid-token', optionIds: ['bad'] },
    });
    expect(badJob.statusCode).toBe(410);

    const listRes = await app.inject({
      method: 'GET',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });
    const { entries } = listRes.json() as TaskActivityResponse;
    expect(entries[0]).toMatchObject({
      kind: 'job',
      status: 'failed',
      ip: '9.9.9.9',
      place: 'Košice, Slovakia',
      countryCode: 'SK',
      errorCode: 'EXPIRED',
    });

    const cleared = await app.inject({
      method: 'DELETE',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });
    expect(cleared.statusCode).toBe(200);

    const afterClear = await app.inject({
      method: 'GET',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });
    expect((afterClear.json() as TaskActivityResponse).entries).toEqual([]);
  });

  it('awaits activity.record before geoIp patches run on job failure and media routes', async () => {
    await app.inject({
      method: 'DELETE',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });

    const originalRecord = engine.activity.record.bind(engine.activity);
    const originalPatch = engine.activity.patch.bind(engine.activity);
    const pendingRecords = new Set<string>();
    const prematurePatches: string[] = [];

    engine.activity.record = async (entry) => {
      pendingRecords.add(entry.id);
      await new Promise((resolve) => setTimeout(resolve, 25));
      try {
        await originalRecord(entry);
      } finally {
        pendingRecords.delete(entry.id);
      }
    };
    engine.activity.patch = async (id, patch) => {
      if (pendingRecords.has(id)) {
        prematurePatches.push(id);
      }
      await originalPatch(id, patch);
    };

    try {
      const badJob = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        headers: { 'x-forwarded-for': '8.8.8.8' },
        payload: { infoId: 'invalid-token', optionIds: ['bad'] },
      });
      expect(badJob.statusCode).toBe(410);

      const badInfo = await app.inject({
        method: 'POST',
        url: '/api/media/info',
        headers: { 'x-forwarded-for': '8.8.8.8' },
        payload: { url: 'ftp://example.com/nope.mp4' },
      });
      expect(badInfo.statusCode).toBe(400);

      const okImport = await app.inject({
        method: 'POST',
        url: '/api/media/import',
        headers: { 'x-forwarded-for': '8.8.8.8' },
        payload: {
          url: 'https://www.instagram.com/p/AwaitOrder1/',
          node: {
            code: 'AwaitOrder1',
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
        },
      });
      expect(okImport.statusCode).toBe(200);

      const badImport = await app.inject({
        method: 'POST',
        url: '/api/media/import',
        headers: { 'x-forwarded-for': '8.8.8.8' },
        payload: { url: 'ftp://example.com/bad', node: {} },
      });
      expect(badImport.statusCode).toBe(400);

      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(prematurePatches).toEqual([]);
      const listRes = await app.inject({
        method: 'GET',
        url: '/internal/extraction/activity?limit=10',
        headers: { authorization: `Bearer ${NODE_TOKEN}` },
      });
      const { entries } = listRes.json() as TaskActivityResponse;
      expect(entries).toHaveLength(4);
      for (const entry of entries) {
        expect(entry.place).toBe('Bratislava, Slovakia');
        expect(entry.countryCode).toBe('SK');
      }
    } finally {
      engine.activity.record = originalRecord;
      engine.activity.patch = originalPatch;
    }
  });

  it('includes the field path on Zod job validation failures and attributes provider/host from valid infoId without duplicate submit failure entries', async () => {
    await app.inject({
      method: 'DELETE',
      url: '/internal/extraction/activity',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });

    const missingInfo = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { 'x-forwarded-for': '8.8.8.8' },
      payload: { optionIds: ['opt1'] },
    });
    expect(missingInfo.statusCode).toBe(400);
    expect(missingInfo.json()).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: expect.stringMatching(/^infoId: /),
      },
    });

    const imported = await app.inject({
      method: 'POST',
      url: '/api/media/import',
      headers: { 'x-forwarded-for': '8.8.8.8' },
      payload: {
        url: 'https://www.instagram.com/p/AttrCheck1/',
        node: {
          code: 'AttrCheck1',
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
      },
    });
    expect(imported.statusCode).toBe(200);
    const info = imported.json() as {
      id: string;
      items: { options: { id: string }[] }[];
    };

    const badJobWithInfo = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { 'x-forwarded-for': '8.8.8.8' },
      payload: { infoId: info.id, optionIds: [] },
    });
    expect(badJobWithInfo.statusCode).toBe(400);
    expect(badJobWithInfo.json()).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: expect.stringMatching(/^optionIds: /),
      },
    });

    const listRes = await app.inject({
      method: 'GET',
      url: '/internal/extraction/activity?limit=10',
      headers: { authorization: `Bearer ${NODE_TOKEN}` },
    });
    const { entries } = listRes.json() as TaskActivityResponse;
    expect(entries[0]).toMatchObject({
      kind: 'job',
      status: 'failed',
      provider: 'instagram',
      targetHost: 'www.instagram.com',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: expect.stringMatching(/^optionIds: /),
    });
    expect(entries[2]).toMatchObject({
      kind: 'job',
      status: 'failed',
      provider: 'other',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: expect.stringMatching(/^infoId: /),
    });
  });
});
