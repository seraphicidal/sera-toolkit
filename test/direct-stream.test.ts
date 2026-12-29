import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaInfo } from '@sera/contracts/types';
import { loadConfig, SeraEngine } from '@sera/engine';
import { buildServer } from '../apps/api/src/server.js';

const FAKE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
  Buffer.alloc(2048, 0x41),
]);

describe('direct streaming passthrough (/api/media/stream/:token)', () => {
  let mediaServer: Server;
  let mediaPort = 0;
  let dataDir = '';
  let engine: SeraEngine;
  let app: FastifyInstance;

  beforeAll(async () => {
    mediaServer = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (path === '/clip.mp4') {
        const range = req.headers.range;
        if (range === 'bytes=0-127') {
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'content-length': '128',
            'content-range': `bytes 0-127/${FAKE_MP4.byteLength}`,
            'accept-ranges': 'bytes',
          });
          res.end(req.method === 'HEAD' ? undefined : FAKE_MP4.subarray(0, 128));
          return;
        }
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(FAKE_MP4.byteLength),
          'accept-ranges': 'bytes',
        });
        res.end(req.method === 'HEAD' ? undefined : FAKE_MP4);
        return;
      }
      if (path === '/imposter.mp4') {
        const html = Buffer.from('<!doctype html><html><body>blocked login page</body></html>');
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(html.byteLength),
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => {
      mediaServer.listen(0, '127.0.0.1', () => {
        mediaPort = (mediaServer.address() as AddressInfo).port;
        resolve();
      });
    });

    dataDir = await mkdtemp(join(tmpdir(), 'sera-direct-stream-'));
    engine = await SeraEngine.create({
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'direct-stream-test-secret-0123456789',
        SERA_DATA_DIR: dataDir,
        SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
      }),
    });
    app = await buildServer(engine);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await engine.close();
    await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });

  it('emits streamUrl for direct unconverted options and streams GET, HEAD, Range, and filename override', async () => {
    const resolveRes = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: `http://127.0.0.1:${mediaPort}/clip.mp4` },
    });
    expect(resolveRes.statusCode).toBe(200);
    const info = resolveRes.json<MediaInfo>();
    const directOpt = info.items[0]?.options.find(
      (opt) => !opt.requiresConversion && opt.streamUrl,
    );
    expect(directOpt?.streamUrl).toMatch(/^\/api\/media\/stream\/.+/);

    const streamUrl = directOpt!.streamUrl!;

    const headRes = await app.inject({ method: 'HEAD', url: streamUrl });
    expect(headRes.statusCode).toBe(200);
    expect(headRes.headers['content-type']).toBe('video/mp4');
    expect(headRes.headers['content-length']).toBe(String(FAKE_MP4.byteLength));
    expect(headRes.headers['accept-ranges']).toBe('bytes');

    const getRes = await app.inject({
      method: 'GET',
      url: `${streamUrl}?filename=custom-clip.mp4`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.rawPayload.equals(FAKE_MP4)).toBe(true);
    expect(String(getRes.headers['content-disposition'])).toContain('custom-clip.mp4');
    expect(getRes.headers['x-content-type-options']).toBe('nosniff');

    const rangeRes = await app.inject({
      method: 'GET',
      url: streamUrl,
      headers: { range: 'bytes=0-127' },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.rawPayload.byteLength).toBe(128);
    expect(rangeRes.rawPayload.equals(FAKE_MP4.subarray(0, 128))).toBe(true);
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-127/${FAKE_MP4.byteLength}`);
  });

  it('rejects forged stream tokens and HTML imposters', async () => {
    const forged = await app.inject({
      method: 'GET',
      url: '/api/media/stream/invalid-token.signature',
    });
    expect(forged.statusCode).toBe(410);

    const resolveRes = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: `http://127.0.0.1:${mediaPort}/imposter.mp4` },
    });
    expect(resolveRes.statusCode).toBe(200);
    const info = resolveRes.json<MediaInfo>();
    const streamUrl = info.items[0]?.options.find((opt) => opt.streamUrl)?.streamUrl;
    expect(streamUrl).toBeDefined();

    const imposterRes = await app.inject({ method: 'GET', url: streamUrl! });
    expect(imposterRes.statusCode).toBeGreaterThanOrEqual(400);
  });
});
