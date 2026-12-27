import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadDirect } from '../extract/direct-download.js';
import { createSafeDispatcher, safeFetch } from './http.js';

let server: Server;
let port: number;
const seen: {
  path: string;
  host: string;
  cookie?: string;
  authorization?: string;
  xApiKey?: string;
  acceptEncoding?: string;
}[] = [];

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response) => {
    const path = request.url ?? '/';
    const xApiKeyHeader = request.headers['x-api-key'];
    const acceptEncodingHeader = request.headers['accept-encoding'];
    seen.push({
      path,
      host: request.headers.host ?? '',
      ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
      ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
      ...(typeof xApiKeyHeader === 'string' ? { xApiKey: xApiKeyHeader } : {}),
      ...(typeof acceptEncodingHeader === 'string' ? { acceptEncoding: acceptEncodingHeader } : {}),
    });
    if (path === '/check') {
      if (!request.headers.cookie?.includes('mid=')) {
        response.writeHead(302, {
          location: '/check',
          'set-cookie': ['mid=abc; Path=/; Secure', 'ig_did=xyz; Path=/'],
        });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [1] }));
      return;
    }
    if (path === '/away') {
      response.writeHead(302, { location: `http://localhost:${String(port)}/landed` });
      response.end();
      return;
    }
    if (path === '/away-to-evil') {
      response.writeHead(302, { location: `http://localhost:${String(port)}/evil` });
      response.end();
      return;
    }
    if (path === '/evil') {
      response.writeHead(302, {
        location: `http://127.0.0.1:${String(port)}/back`,
        'set-cookie': ['evil=1; Path=/'],
      });
      response.end();
      return;
    }
    if (path === '/gzip') {
      const payload = gzipSync(Buffer.from('hello gzip world'));
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-encoding': 'gzip',
        'content-length': String(payload.length),
      });
      response.end(payload);
      return;
    }
    if (path === '/deflate') {
      const payload = deflateSync(Buffer.from('hello deflate world'));
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-encoding': 'deflate',
        'content-length': String(payload.length),
      });
      response.end(payload);
      return;
    }
    if (path === '/br') {
      const payload = brotliCompressSync(Buffer.from('hello brotli world'));
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-encoding': 'br',
        'content-length': String(payload.length),
      });
      response.end(payload);
      return;
    }
    if (path === '/gzip-bomb') {
      const payload = gzipSync(Buffer.alloc(32 * 1024, 0x41));
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
        'content-length': String(payload.length),
      });
      response.end(payload);
      return;
    }
    response.writeHead(200);
    response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const dispatcher = createSafeDispatcher({ allowPrivateAddresses: true });

describe('keepCookies', () => {
  it('carries the cookies a redirect sets to the next hop, with the one given', async () => {
    seen.length = 0;
    const response = await safeFetch(new URL(`http://127.0.0.1:${String(port)}/check`), {
      dispatcher,
      headers: { cookie: 'sessionid=secret' },
      keepCookies: true,
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.cookie).toBe('sessionid=secret; mid=abc; ig_did=xyz');
  });

  it('without it, the redirect repeats until the hop budget runs out', async () => {
    await expect(
      safeFetch(new URL(`http://127.0.0.1:${String(port)}/check`), {
        dispatcher,
        headers: { cookie: 'sessionid=secret' },
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('never sends a cookie to another host a redirect points at', async () => {
    seen.length = 0;
    await safeFetch(new URL(`http://127.0.0.1:${String(port)}/away`), {
      dispatcher,
      headers: { cookie: 'sessionid=secret' },
      keepCookies: true,
    });
    expect(seen.map((hop) => hop.path)).toEqual(['/away', '/landed']);
    expect(seen[0]!.cookie).toBe('sessionid=secret');
    expect(seen[1]!.cookie).toBeUndefined();
  });

  it('does not keep cookies set by another host on a redirect hop', async () => {
    seen.length = 0;
    await safeFetch(new URL(`http://127.0.0.1:${String(port)}/away-to-evil`), {
      dispatcher,
      keepCookies: true,
    });
    const backHop = seen.find((hop) => hop.path === '/back');
    expect(backHop).toBeDefined();
    expect(backHop?.cookie).toBeUndefined();
  });

  it('strips authorization and api-key headers when redirecting cross-origin', async () => {
    seen.length = 0;
    await safeFetch(new URL(`http://127.0.0.1:${String(port)}/away`), {
      dispatcher,
      headers: {
        authorization: 'Bearer super-secret',
        'x-api-key': 'secret-key',
      },
    });
    expect(seen.map((hop) => hop.path)).toEqual(['/away', '/landed']);
    expect(seen[0]!.authorization).toBe('Bearer super-secret');
    expect(seen[0]!.xApiKey).toBe('secret-key');
    expect(seen[1]!.authorization).toBeUndefined();
    expect(seen[1]!.xApiKey).toBeUndefined();
  });

  it('aborts redirects when allowUrl rejects the redirect target', async () => {
    seen.length = 0;
    await expect(
      safeFetch(new URL(`http://127.0.0.1:${String(port)}/away`), {
        dispatcher,
        allowUrl: (candidate) => candidate.pathname !== '/landed',
      }),
    ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
    expect(seen.map((hop) => hop.path)).toEqual(['/away']);
  });

  it('rejects non-standard ports when private addresses are disallowed', async () => {
    const strictDispatcher = createSafeDispatcher();
    try {
      await expect(
        safeFetch(new URL('http://93.184.216.34:8080/'), {
          dispatcher: strictDispatcher,
        }),
      ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
    } finally {
      await strictDispatcher.close();
    }
  });
});

describe('content-encoding decompression and size caps', () => {
  it('requests gzip, deflate, br and transparently decompresses responses in safeFetch', async () => {
    seen.length = 0;
    const gzipRes = await safeFetch(new URL(`http://127.0.0.1:${String(port)}/gzip`), {
      dispatcher,
    });
    expect(gzipRes.body.toString('utf8')).toBe('hello gzip world');
    expect(seen.at(-1)?.acceptEncoding).toBe('gzip, deflate, br');

    const deflateRes = await safeFetch(new URL(`http://127.0.0.1:${String(port)}/deflate`), {
      dispatcher,
    });
    expect(deflateRes.body.toString('utf8')).toBe('hello deflate world');

    const brRes = await safeFetch(new URL(`http://127.0.0.1:${String(port)}/br`), {
      dispatcher,
    });
    expect(brRes.body.toString('utf8')).toBe('hello brotli world');
  });

  it('enforces maxBytes on decompressed output in safeFetch', async () => {
    await expect(
      safeFetch(new URL(`http://127.0.0.1:${String(port)}/gzip-bomb`), {
        dispatcher,
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('requests identity in downloadDirect and still decompresses and caps compressed origin payloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-http-enc-'));
    try {
      seen.length = 0;
      const dest = join(dir, 'file.txt');
      const result = await downloadDirect({
        url: `http://127.0.0.1:${String(port)}/gzip`,
        destination: dest,
        dispatcher,
        maxBytes: 1024,
        timeoutMs: 5_000,
        allowPrivateAddresses: true,
      });
      expect(seen.at(-1)?.acceptEncoding).toBe('identity');
      expect(result.bytes).toBe(Buffer.byteLength('hello gzip world'));
      expect(await readFile(dest, 'utf8')).toBe('hello gzip world');

      const bombDest = join(dir, 'bomb.bin');
      await expect(
        downloadDirect({
          url: `http://127.0.0.1:${String(port)}/gzip-bomb`,
          destination: bombDest,
          dispatcher,
          maxBytes: 1024,
          timeoutMs: 5_000,
          allowPrivateAddresses: true,
        }),
      ).rejects.toMatchObject({ code: 'TOO_LARGE' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('handles repeated Content-Encoding headers and rejects unknown or overly deep chains', async () => {
    const multiServer = createServer((req, res) => {
      if (req.url === '/multi-enc') {
        const inner = gzipSync(Buffer.from('layered payload'));
        const outer = brotliCompressSync(inner);
        res.setHeader('Content-Encoding', ['gzip', 'br']);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(outer);
        return;
      }
      if (req.url === '/identity-gzip') {
        res.setHeader('Content-Encoding', ['identity', 'gzip']);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(gzipSync(Buffer.from('identity then gzip')));
        return;
      }
      if (req.url === '/unknown-enc') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'zstd' });
        res.end(Buffer.from('opaque'));
        return;
      }
      if (req.url === '/deep-enc') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip, gzip, gzip, gzip',
        });
        res.end(Buffer.from('opaque'));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => multiServer.listen(0, '127.0.0.1', () => resolve()));
    const multiPort = (multiServer.address() as AddressInfo).port;
    const dir = await mkdtemp(join(tmpdir(), 'sera-http-multi-'));
    try {
      const layered = await safeFetch(new URL(`http://127.0.0.1:${String(multiPort)}/multi-enc`), {
        dispatcher,
      });
      expect(layered.body.toString('utf8')).toBe('layered payload');

      const dest = join(dir, 'id-gzip.txt');
      const directRes = await downloadDirect({
        url: `http://127.0.0.1:${String(multiPort)}/identity-gzip`,
        destination: dest,
        dispatcher,
        maxBytes: 1024,
        timeoutMs: 5_000,
        allowPrivateAddresses: true,
      });
      expect(directRes.bytes).toBe(Buffer.byteLength('identity then gzip'));
      expect(await readFile(dest, 'utf8')).toBe('identity then gzip');

      await expect(
        safeFetch(new URL(`http://127.0.0.1:${String(multiPort)}/unknown-enc`), { dispatcher }),
      ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

      await expect(
        safeFetch(new URL(`http://127.0.0.1:${String(multiPort)}/deep-enc`), { dispatcher }),
      ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => multiServer.close(() => resolve()));
    }
  });
});
