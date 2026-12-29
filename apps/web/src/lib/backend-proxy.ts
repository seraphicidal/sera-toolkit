import {
  Agent as HttpAgent,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { NextRequest } from 'next/server';
import { resolveSafeApiPath, type SafeApiPathResult } from './proxy-routes';

export { resolveSafeApiPath, type SafeApiPathResult };

const STREAM_HIGH_WATER_MARK = 256 * 1024;
const SMALL_BODY_BUFFER_MAX_BYTES = 64 * 1024;
export const UPSTREAM_HEADER_TIMEOUT_MS = 120_000;
const IDLE_SOCKET_TIMEOUT_MS = 55_000;

const AGENT_OPTIONS = {
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'lifo',
} as const;

const httpAgent = new HttpAgent(AGENT_OPTIONS);
const httpsAgent = new HttpsAgent(AGENT_OPTIONS);

const ALLOWED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-type',
  'content-length',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'user-agent',
  'origin',
]);

const PROXY_REQUEST_HEADERS = new Set([
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
  'forwarded',
]);

const CLOUDFLARE_REQUEST_HEADERS = new Set([
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ipcity',
  'cf-region',
  'cf-region-code',
]);

const VERCEL_REQUEST_HEADERS = new Set([
  'x-vercel-ip-city',
  'x-vercel-ip-country',
  'x-vercel-ip-country-region',
]);

function isEnvEnabled(name: string): boolean {
  const raw = process.env[name];
  if (!raw) return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

export const API_ERROR_CSP = "default-src 'none'; frame-ancestors 'none'";

export function getApiOrigin(): string {
  return (process.env.SERA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
}

function forwardRequestHeaders(request: NextRequest): OutgoingHttpHeaders {
  const headers: Record<string, string> = {};
  const trustProxy = isEnvEnabled('SERA_WEB_TRUST_PROXY');
  const trustCf = isEnvEnabled('SERA_WEB_TRUST_CF');
  const trustVercel = isEnvEnabled('SERA_WEB_TRUST_VERCEL');

  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    const allowed =
      ALLOWED_REQUEST_HEADERS.has(lower) ||
      (trustProxy && PROXY_REQUEST_HEADERS.has(lower)) ||
      (trustCf && CLOUDFLARE_REQUEST_HEADERS.has(lower)) ||
      (trustVercel && VERCEL_REQUEST_HEADERS.has(lower));
    if (!allowed) return;
    headers[lower] = value;
  });

  headers['accept-encoding'] = 'identity';
  return headers;
}

function hasNoTransformDirective(cacheControl: string): boolean {
  return cacheControl
    .split(',')
    .some((directive) => directive.trim().toLowerCase() === 'no-transform');
}

function forwardResponseHeaders(upstream: IncomingHttpHeaders, status: number): Headers {
  const headers = new Headers();
  const rawConnection = upstream.connection;
  const connectionValue = Array.isArray(rawConnection)
    ? rawConnection.join(',')
    : (rawConnection ?? '');
  const connectionNominated = new Set(
    connectionValue
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean),
  );

  for (const [key, value] of Object.entries(upstream)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower) || connectionNominated.has(lower)) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        headers.append(lower, entry);
      }
    } else {
      headers.append(lower, value);
    }
  }

  const contentType = (headers.get('content-type') ?? '').trim().toLowerCase();
  const needsNoTransform =
    status === 206 ||
    headers.has('content-disposition') ||
    contentType.startsWith('text/event-stream');

  if (needsNoTransform) {
    const existing = headers.get('cache-control');
    if (!existing?.trim()) {
      headers.set('cache-control', 'no-transform');
    } else if (!hasNoTransformDirective(existing)) {
      headers.set('cache-control', `${existing}, no-transform`);
    }
  }

  return headers;
}

function notFoundResponse(): Response {
  return Response.json(
    { error: { code: 'NOT_FOUND', message: 'Not found.', retryable: false } },
    { status: 404, headers: { 'content-security-policy': API_ERROR_CSP } },
  );
}

function upstreamUnavailableResponse(): Response {
  return Response.json(
    {
      error: {
        code: 'PROVIDER_UNAVAILABLE',
        message: "The API didn't answer in time.",
        hint: 'Please try again in a moment.',
        retryable: true,
      },
    },
    { status: 502, headers: { 'content-security-policy': API_ERROR_CSP } },
  );
}

function abortedResponse(): Response {
  return new Response(null, {
    status: 499,
    headers: { 'content-security-policy': API_ERROR_CSP },
  });
}

async function pumpRequestBody(
  body: ReadableStream<Uint8Array>,
  upstreamReq: ClientRequest,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  try {
    while (true) {
      if (signal.aborted || upstreamReq.destroyed) {
        await reader.cancel().catch(() => undefined);
        return;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted || upstreamReq.destroyed) {
        await reader.cancel().catch(() => undefined);
        return;
      }
      if (value.byteLength === 0) continue;
      const canContinue = upstreamReq.write(value);
      if (!canContinue) {
        await new Promise<void>((resolve) => {
          const onDone = (): void => {
            upstreamReq.off('drain', onDone);
            upstreamReq.off('close', onDone);
            upstreamReq.off('error', onDone);
            signal.removeEventListener('abort', onDone);
            resolve();
          };
          upstreamReq.once('drain', onDone);
          upstreamReq.once('close', onDone);
          upstreamReq.once('error', onDone);
          signal.addEventListener('abort', onDone, { once: true });
        });
      }
    }
    if (!upstreamReq.destroyed && !upstreamReq.writableEnded) {
      upstreamReq.end();
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (!upstreamReq.destroyed) {
      upstreamReq.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  } finally {
    reader.releaseLock();
  }
}

function sendUpstreamRequest(
  resolved: URL,
  method: string,
  headers: OutgoingHttpHeaders,
  body: ReadableStream<Uint8Array> | Buffer | null,
  signal: AbortSignal,
): Promise<{ readonly req: ClientRequest; readonly res: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const requestFn = resolved.protocol === 'https:' ? httpsRequest : httpRequest;
    const agent = resolved.protocol === 'https:' ? httpsAgent : httpAgent;
    let settled = false;

    const upstreamReq = requestFn(
      resolved,
      {
        method,
        headers,
        agent,
      },
      (upstreamRes) => {
        if (settled) {
          upstreamRes.on('error', () => undefined);
          upstreamRes.destroy();
          return;
        }
        settled = true;
        clearTimeout(headerTimer);
        signal.removeEventListener('abort', onAbort);
        upstreamRes.once('end', () => {
          upstreamRes.socket?.setTimeout(IDLE_SOCKET_TIMEOUT_MS, () => {
            upstreamRes.socket?.destroy();
          });
        });
        resolve({ req: upstreamReq, res: upstreamRes });
      },
    );

    upstreamReq.setNoDelay(true);
    upstreamReq.on('socket', (socket) => {
      socket.setNoDelay(true);
      socket.setTimeout(0);
    });

    const headerTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      upstreamReq.destroy(new Error('Upstream headers timeout'));
      reject(new Error('Upstream headers timeout'));
    }, UPSTREAM_HEADER_TIMEOUT_MS);
    headerTimer.unref();

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(headerTimer);
      upstreamReq.destroy();
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };

    upstreamReq.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(headerTimer);
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });

    upstreamReq.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(headerTimer);
      signal.removeEventListener('abort', onAbort);
      reject(
        signal.aborted
          ? new DOMException('The operation was aborted.', 'AbortError')
          : new Error('Upstream request closed before response'),
      );
    });

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });

    if (Buffer.isBuffer(body)) {
      upstreamReq.end(body);
    } else if (body) {
      void pumpRequestBody(body, upstreamReq, signal);
    } else {
      upstreamReq.end();
    }
  });
}

function createResponseStream(
  upstreamRes: IncomingMessage,
  upstreamReq: ClientRequest,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let closed = false;
  let cleanup = (): void => undefined;

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const onData = (chunk: Buffer | string): void => {
          if (closed) return;
          const bytes =
            typeof chunk === 'string'
              ? Buffer.from(chunk)
              : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          if (bytes.byteLength === 0) return;
          controller.enqueue(bytes);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            upstreamRes.pause();
          }
        };

        const onEnd = (): void => {
          if (closed) return;
          closed = true;
          cleanup();
          controller.close();
        };

        const onError = (error: Error): void => {
          if (closed) return;
          closed = true;
          cleanup();
          controller.error(error);
        };

        const onClose = (): void => {
          if (closed) return;
          closed = true;
          cleanup();
          if (upstreamRes.complete) {
            controller.close();
          } else {
            controller.error(new Error('Upstream response closed prematurely'));
          }
        };

        const onAbort = (): void => {
          if (closed) return;
          closed = true;
          cleanup();
          upstreamRes.destroy();
          upstreamReq.destroy();
          try {
            controller.close();
          } catch {
            return;
          }
        };

        cleanup = () => {
          upstreamRes.off('data', onData);
          upstreamRes.off('end', onEnd);
          upstreamRes.off('close', onClose);
          signal.removeEventListener('abort', onAbort);
        };

        upstreamRes.on('data', onData);
        upstreamRes.on('end', onEnd);
        upstreamRes.on('error', onError);
        upstreamRes.on('close', onClose);

        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      },
      pull() {
        if (!closed && !upstreamRes.destroyed) {
          upstreamRes.resume();
        }
      },
      cancel() {
        if (closed) return;
        closed = true;
        cleanup();
        upstreamRes.destroy();
        upstreamReq.destroy();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER_MARK }),
  );
}

export async function proxyToBackend(request: NextRequest, targetPath: string): Promise<Response> {
  if (!targetPath.startsWith('/') || targetPath.startsWith('//')) {
    return notFoundResponse();
  }
  const origin = getApiOrigin();
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      throw new Error(`Unsupported API origin protocol: ${originUrl.protocol}`);
    }
  } catch (error) {
    console.error('[sera-web] upstream proxy error', error);
    return upstreamUnavailableResponse();
  }

  let resolved: URL;
  try {
    resolved = new URL(`${targetPath}${request.nextUrl.search}`, originUrl);
  } catch {
    return notFoundResponse();
  }
  if (resolved.origin !== originUrl.origin || resolved.pathname !== targetPath) {
    return notFoundResponse();
  }

  if (request.signal.aborted) {
    return abortedResponse();
  }

  const method = request.method.toUpperCase();
  const headers = forwardRequestHeaders(request);
  let body: ReadableStream<Uint8Array> | Buffer | null =
    method !== 'GET' && method !== 'HEAD' ? request.body : null;

  const declaredLength = Number(headers['content-length']);
  if (
    body &&
    Number.isFinite(declaredLength) &&
    declaredLength >= 0 &&
    declaredLength <= SMALL_BODY_BUFFER_MAX_BYTES
  ) {
    try {
      const buf = Buffer.from(await request.arrayBuffer());
      body = buf;
      headers['content-length'] = String(buf.byteLength);
    } catch {
      if (request.signal.aborted) return abortedResponse();
      return upstreamUnavailableResponse();
    }
  }

  try {
    const { req: upstreamReq, res: upstreamRes } = await sendUpstreamRequest(
      resolved,
      method,
      headers,
      body,
      request.signal,
    );
    const status = upstreamRes.statusCode ?? 502;
    if (status < 200 || status > 599) {
      upstreamRes.on('error', () => undefined);
      upstreamRes.resume();
      return upstreamUnavailableResponse();
    }
    const responseHeaders = forwardResponseHeaders(upstreamRes.headers, status);
    const hasNoResponseBody =
      method === 'HEAD' || status === 204 || status === 205 || status === 304;
    if (hasNoResponseBody) {
      upstreamRes.on('error', () => undefined);
      upstreamRes.resume();
      return new Response(null, {
        status,
        statusText: upstreamRes.statusMessage ?? '',
        headers: responseHeaders,
      });
    }
    const stream = createResponseStream(upstreamRes, upstreamReq, request.signal);
    return new Response(stream, {
      status,
      statusText: upstreamRes.statusMessage ?? '',
      headers: responseHeaders,
    });
  } catch (error) {
    if (request.signal.aborted) {
      return abortedResponse();
    }
    console.error('[sera-web] upstream proxy error', error);
    return upstreamUnavailableResponse();
  }
}
