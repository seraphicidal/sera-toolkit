import { createServer } from 'node:http';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as apiRouteGet, POST as apiRoutePost } from '../app/api/[...path]/route';
import { getApiOrigin, proxyToBackend, resolveSafeApiPath } from './backend-proxy';

describe('resolveSafeApiPath', () => {
  it('allows public web API routes with their permitted HTTP methods', () => {
    expect(resolveSafeApiPath(['info'], 'GET')).toEqual({ ok: true, path: '/api/info' });
    expect(resolveSafeApiPath(['info'], 'HEAD')).toEqual({ ok: true, path: '/api/info' });
    expect(resolveSafeApiPath(['media', 'info'], 'POST')).toEqual({
      ok: true,
      path: '/api/media/info',
    });
    expect(resolveSafeApiPath(['media', 'import'], 'POST')).toEqual({
      ok: true,
      path: '/api/media/import',
    });
    expect(resolveSafeApiPath(['thumb', 'tok_123'], 'GET')).toEqual({
      ok: true,
      path: '/api/thumb/tok_123',
    });
    expect(resolveSafeApiPath(['media', 'thumbnail', 'tok_123'], 'GET')).toEqual({
      ok: true,
      path: '/api/media/thumbnail/tok_123',
    });
    expect(resolveSafeApiPath(['media', 'stream', 'tok_123'], 'GET')).toEqual({
      ok: true,
      path: '/api/media/stream/tok_123',
    });
    expect(resolveSafeApiPath(['media', 'stream', 'tok_123'], 'HEAD')).toEqual({
      ok: true,
      path: '/api/media/stream/tok_123',
    });
    expect(resolveSafeApiPath(['jobs'], 'POST')).toEqual({ ok: true, path: '/api/jobs' });
    expect(resolveSafeApiPath(['jobs', 'abc123'], 'GET')).toEqual({
      ok: true,
      path: '/api/jobs/abc123',
    });
    expect(resolveSafeApiPath(['jobs', 'abc123'], 'DELETE')).toEqual({
      ok: true,
      path: '/api/jobs/abc123',
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'events'], 'GET')).toEqual({
      ok: true,
      path: '/api/jobs/abc123/events',
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'download'], 'GET')).toEqual({
      ok: true,
      path: '/api/jobs/abc123/download',
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'files', 'video 1.mp4'], 'GET')).toEqual({
      ok: true,
      path: '/api/jobs/abc123/files/video%201.mp4',
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'files', '100% Real.mp4'], 'GET')).toEqual({
      ok: true,
      path: '/api/jobs/abc123/files/100%25%20Real.mp4',
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'files', '50% Off (1).mp4'], 'GET')).toEqual({
      ok: true,
      path: '/api/jobs/abc123/files/50%25%20Off%20(1).mp4',
    });
    expect(resolveSafeApiPath(['legal', 'report'], 'POST')).toEqual({
      ok: true,
      path: '/api/legal/report',
    });
  });

  it('rejects path traversal, dot segments, encoded traversal, admin routes, and internal escapes', () => {
    expect(resolveSafeApiPath(['..', 'internal', 'extraction', 'nodes'], 'GET')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeApiPath(['%2e%2e', 'internal', 'extraction', 'nodes'], 'GET')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeApiPath(['jobs', '..', '..', 'admin', 'reports'], 'GET')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeApiPath(['.'], 'GET')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath([''], 'GET')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath(['admin', 'usage'], 'GET')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath(['admin', 'reports'], 'GET')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath(['admin', 'denylist'], 'POST')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath(['jobs', 'abc/def'], 'GET')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath(['jobs', 'abc\\def'], 'GET')).toEqual({ ok: false, status: 404 });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'files', '100% %2f bad.mp4'], 'GET')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'files', 'a%5cb.mp4'], 'GET')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeApiPath(['jobs', 'abc123', 'files', 'a%00b.mp4'], 'GET')).toEqual({
      ok: false,
      status: 404,
    });
  });

  it('rejects disallowed HTTP methods on valid routes with 405', () => {
    expect(resolveSafeApiPath(['info'], 'POST')).toEqual({
      ok: false,
      status: 405,
      allow: ['GET', 'HEAD'],
    });
    expect(resolveSafeApiPath(['jobs'], 'GET')).toEqual({
      ok: false,
      status: 405,
      allow: ['POST'],
    });
    expect(resolveSafeApiPath(['jobs', 'abc123'], 'PUT')).toEqual({
      ok: false,
      status: 405,
      allow: ['GET', 'HEAD', 'DELETE'],
    });
  });
});

describe('backend-proxy runtime routing', () => {
  const originalUrl = process.env.SERA_API_URL;
  const originalTrustProxy = process.env.SERA_WEB_TRUST_PROXY;
  const originalTrustCf = process.env.SERA_WEB_TRUST_CF;
  const originalTrustVercel = process.env.SERA_WEB_TRUST_VERCEL;

  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  afterEach(() => {
    restoreEnv('SERA_API_URL', originalUrl);
    restoreEnv('SERA_WEB_TRUST_PROXY', originalTrustProxy);
    restoreEnv('SERA_WEB_TRUST_CF', originalTrustCf);
    restoreEnv('SERA_WEB_TRUST_VERCEL', originalTrustVercel);
    vi.restoreAllMocks();
  });

  it('strips proxy and CDN identity/geo headers by default and enforces the request-header allowlist', async () => {
    delete process.env.SERA_WEB_TRUST_PROXY;
    delete process.env.SERA_WEB_TRUST_CF;
    delete process.env.SERA_WEB_TRUST_VERCEL;

    let seenHeaders: Record<string, string | string[] | undefined> = {};
    let seenUrl = '';
    const srv = createServer((req, res) => {
      seenHeaders = req.headers;
      seenUrl = req.url ?? '';
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'x-upstream': 'ok',
      });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as { port: number }).port;

    try {
      const apiOrigin = 'http://127.0.0.1:' + String(port);
      process.env.SERA_API_URL = apiOrigin + '/';
      expect(getApiOrigin()).toBe(apiOrigin);

      const req = new NextRequest('http://localhost:3000/api/info?v=1', {
        headers: {
          'accept-encoding': 'br, gzip',
          accept: 'application/json',
          connection: 'x-forwarded-for, x-real-ip, cf-connecting-ip, forwarded',
          'x-forwarded-for': '203.0.113.10',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'spoof.example',
          'x-real-ip': '203.0.113.10',
          forwarded: 'for=203.0.113.10;proto=https',
          'cf-connecting-ip': '198.51.100.44',
          'cf-ipcountry': 'SK',
          'cf-ipcity': 'Bratislava',
          'cf-region': 'Bratislava Region',
          'cf-region-code': 'BL',
          'x-vercel-ip-city': 'Vienna',
          'x-vercel-ip-country': 'AT',
          'x-vercel-ip-country-region': '9',
          cookie: 'session=secret',
          authorization: 'Bearer admin-secret',
          'x-sera-canary': 'canary-secret',
          'x-unlisted': 'drop-me',
        },
      });
      const res = await proxyToBackend(req, '/api/info');
      expect(res.status).toBe(200);
      expect(res.headers.get('x-upstream')).toBe('ok');
      expect(res.headers.get('connection')).toBeNull();
      expect(seenUrl).toBe('/api/info?v=1');
      expect(seenHeaders['accept-encoding']).toBe('identity');
      expect(seenHeaders.accept).toBe('application/json');
      for (const stripped of [
        'x-forwarded-for',
        'x-forwarded-proto',
        'x-forwarded-host',
        'x-real-ip',
        'forwarded',
        'cf-connecting-ip',
        'cf-ipcountry',
        'cf-ipcity',
        'cf-region',
        'cf-region-code',
        'x-vercel-ip-city',
        'x-vercel-ip-country',
        'x-vercel-ip-country-region',
        'cookie',
        'authorization',
        'x-sera-canary',
        'x-unlisted',
      ]) {
        expect(seenHeaders[stripped], stripped).toBeUndefined();
      }
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('forwards proxy, Cloudflare, and Vercel headers only when their respective opt-in flags are enabled', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const srv = createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as { port: number }).port;

    const allSpoofableHeaders = {
      connection: 'x-forwarded-for, x-real-ip, cf-connecting-ip, forwarded',
      'x-forwarded-for': '203.0.113.10',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'edge.example',
      'x-real-ip': '203.0.113.10',
      forwarded: 'for=203.0.113.10',
      'cf-connecting-ip': '198.51.100.44',
      'cf-ipcountry': 'SK',
      'cf-ipcity': 'Bratislava',
      'cf-region': 'Bratislava Region',
      'cf-region-code': 'BL',
      'x-vercel-ip-city': 'Vienna',
      'x-vercel-ip-country': 'AT',
      'x-vercel-ip-country-region': '9',
    };

    try {
      process.env.SERA_API_URL = 'http://127.0.0.1:' + String(port);

      process.env.SERA_WEB_TRUST_PROXY = 'true';
      delete process.env.SERA_WEB_TRUST_CF;
      delete process.env.SERA_WEB_TRUST_VERCEL;
      await proxyToBackend(
        new NextRequest('http://localhost:3000/api/info', { headers: allSpoofableHeaders }),
        '/api/info',
      );
      expect(seenHeaders['x-forwarded-for']).toBe('203.0.113.10');
      expect(seenHeaders['x-forwarded-proto']).toBe('https');
      expect(seenHeaders['x-forwarded-host']).toBe('edge.example');
      expect(seenHeaders['x-real-ip']).toBe('203.0.113.10');
      expect(seenHeaders.forwarded).toBe('for=203.0.113.10');
      expect(seenHeaders['cf-connecting-ip']).toBeUndefined();
      expect(seenHeaders['cf-ipcountry']).toBeUndefined();
      expect(seenHeaders['cf-ipcity']).toBeUndefined();
      expect(seenHeaders['cf-region']).toBeUndefined();
      expect(seenHeaders['cf-region-code']).toBeUndefined();
      expect(seenHeaders['x-vercel-ip-city']).toBeUndefined();
      expect(seenHeaders['x-vercel-ip-country']).toBeUndefined();
      expect(seenHeaders['x-vercel-ip-country-region']).toBeUndefined();

      delete process.env.SERA_WEB_TRUST_PROXY;
      process.env.SERA_WEB_TRUST_CF = '1';
      delete process.env.SERA_WEB_TRUST_VERCEL;
      await proxyToBackend(
        new NextRequest('http://localhost:3000/api/info', { headers: allSpoofableHeaders }),
        '/api/info',
      );
      expect(seenHeaders['cf-connecting-ip']).toBe('198.51.100.44');
      expect(seenHeaders['cf-ipcountry']).toBe('SK');
      expect(seenHeaders['cf-ipcity']).toBe('Bratislava');
      expect(seenHeaders['cf-region']).toBe('Bratislava Region');
      expect(seenHeaders['cf-region-code']).toBe('BL');
      expect(seenHeaders['x-forwarded-for']).toBeUndefined();
      expect(seenHeaders['x-real-ip']).toBeUndefined();
      expect(seenHeaders.forwarded).toBeUndefined();
      expect(seenHeaders['x-vercel-ip-city']).toBeUndefined();
      expect(seenHeaders['x-vercel-ip-country']).toBeUndefined();
      expect(seenHeaders['x-vercel-ip-country-region']).toBeUndefined();

      delete process.env.SERA_WEB_TRUST_PROXY;
      delete process.env.SERA_WEB_TRUST_CF;
      process.env.SERA_WEB_TRUST_VERCEL = 'true';
      await proxyToBackend(
        new NextRequest('http://localhost:3000/api/info', { headers: allSpoofableHeaders }),
        '/api/info',
      );
      expect(seenHeaders['x-vercel-ip-city']).toBe('Vienna');
      expect(seenHeaders['x-vercel-ip-country']).toBe('AT');
      expect(seenHeaders['x-vercel-ip-country-region']).toBe('9');
      expect(seenHeaders['x-forwarded-for']).toBeUndefined();
      expect(seenHeaders['x-real-ip']).toBeUndefined();
      expect(seenHeaders['cf-connecting-ip']).toBeUndefined();
      expect(seenHeaders['cf-ipcountry']).toBeUndefined();
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('scrubs internal upstream error details from 502 responses and sets restrictive CSP', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.SERA_API_URL = 'http://127.0.0.1:1';
    const req = new NextRequest('http://localhost:3000/api/info');
    const res = await proxyToBackend(req, '/api/info');
    expect(res.status).toBe(502);
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    const body = (await res.json()) as { error: { code: string; hint: string } };
    expect(body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(body.error.hint).toBe('Please try again in a moment.');
    expect(body.error.hint).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|fetch failed/i);
  });

  it('sets restrictive CSP on synthetic 404, 405, and 499 proxy and API route responses', async () => {
    const badPathRes = await proxyToBackend(
      new NextRequest('http://localhost:3000/api/info'),
      '//evil.example/api/info',
    );
    expect(badPathRes.status).toBe(404);
    expect(badPathRes.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );

    const route404 = await apiRouteGet(new NextRequest('http://localhost:3000/api/admin/reports'), {
      params: Promise.resolve({ path: ['admin', 'reports'] }),
    });
    expect(route404.status).toBe(404);
    expect(route404.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );

    const route405 = await apiRoutePost(
      new NextRequest('http://localhost:3000/api/info', { method: 'POST' }),
      { params: Promise.resolve({ path: ['info'] }) },
    );
    expect(route405.status).toBe(405);
    expect(route405.headers.get('allow')).toBe('GET, HEAD');
    expect(route405.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );

    const controller = new AbortController();
    controller.abort();
    const abortedReq = new NextRequest('http://localhost:3000/api/info', {
      signal: controller.signal,
    });
    const abortedRes = await proxyToBackend(abortedReq, '/api/info');
    expect(abortedRes.status).toBe(499);
    expect(abortedRes.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
  });

  it('preserves upstream sandbox CSP on proxied download responses', async () => {
    const srv = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-disposition': 'attachment; filename="clip.mp4"',
        'content-security-policy': "default-src 'none'; sandbox",
      });
      res.end('mp4bytes');
    });
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as { port: number }).port;

    try {
      process.env.SERA_API_URL = 'http://127.0.0.1:' + String(port);
      const res = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/jobs/abc123/download'),
        '/api/jobs/abc123/download',
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('adds Cache-Control: no-transform for 206, SSE, and content-disposition responses without duplicating it', async () => {
    const srv = createServer((req, res) => {
      if (req.url === '/api/jobs/j1/download?case=206') {
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-3/8',
        });
        res.end('abcd');
        return;
      }
      if (req.url === '/api/jobs/j1/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.end('event: state\ndata: {}\n\n');
        return;
      }
      if (req.url === '/api/jobs/j1/download?case=disp') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="clip.mp4"',
          'cache-control': 'private, no-transform',
        });
        res.end('ok');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=60',
      });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as { port: number }).port;

    try {
      process.env.SERA_API_URL = 'http://127.0.0.1:' + String(port);

      const partialRes = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/jobs/j1/download?case=206'),
        '/api/jobs/j1/download',
      );
      expect(partialRes.status).toBe(206);
      expect(partialRes.headers.get('cache-control')).toBe('no-transform');
      expect(await partialRes.text()).toBe('abcd');

      const sseRes = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/jobs/j1/events'),
        '/api/jobs/j1/events',
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(await sseRes.text()).toContain('event: state');

      const dispRes = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/jobs/j1/download?case=disp'),
        '/api/jobs/j1/download',
      );
      expect(dispRes.status).toBe(200);
      expect(dispRes.headers.get('cache-control')).toBe('private, no-transform');
      expect(await dispRes.text()).toBe('ok');

      const jsonRes = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/info'),
        '/api/info',
      );
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get('cache-control')).toBe('public, max-age=60');
      expect(await jsonRes.json()).toEqual({ ok: true });
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('returns 502 with restrictive CSP when SERA_API_URL is malformed or uses an unsupported protocol', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    for (const badOrigin of ['not a valid url', 'ftp://127.0.0.1:4000']) {
      process.env.SERA_API_URL = badOrigin;
      const res = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/info'),
        '/api/info',
      );
      expect(res.status, badOrigin).toBe(502);
      expect(res.headers.get('content-security-policy'), badOrigin).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, badOrigin).toBe('PROVIDER_UNAVAILABLE');
    }
  });

  it('forwards POST request bodies intact to upstream', async () => {
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            contentType: req.headers['content-type'],
            body: JSON.parse(raw) as unknown,
          }),
        );
      });
    });
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as { port: number }).port;

    try {
      process.env.SERA_API_URL = 'http://127.0.0.1:' + String(port);
      const payload = { url: 'https://example.com/watch?v=1', options: ['1080p', 'mp4'] };
      const req = new NextRequest('http://localhost:3000/api/media/info', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const res = await proxyToBackend(req, '/api/media/info');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        method: 'POST',
        contentType: 'application/json',
        body: payload,
      });
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('streams large binary downloads intact across the 256 KB stream high-water mark', async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x5a);
    const totalChunks = 12;
    const srv = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="large.bin"',
        'content-length': String(chunk.byteLength * totalChunks),
      });
      for (let i = 0; i < totalChunks; i += 1) {
        res.write(chunk);
      }
      res.end();
    });
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const port = (srv.address() as { port: number }).port;

    try {
      process.env.SERA_API_URL = 'http://127.0.0.1:' + String(port);
      const res = await proxyToBackend(
        new NextRequest('http://localhost:3000/api/jobs/j1/download'),
        '/api/jobs/j1/download',
      );
      expect(res.status).toBe(200);
      const received = new Uint8Array(await res.arrayBuffer());
      expect(received.byteLength).toBe(chunk.byteLength * totalChunks);
      expect(received[0]).toBe(0x5a);
      expect(received[received.byteLength - 1]).toBe(0x5a);
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });
});
