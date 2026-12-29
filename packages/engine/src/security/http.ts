import type { LookupAddress } from 'node:dns';
import type { Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { Agent, buildConnector, request, type Dispatcher } from 'undici';
import { seraError, SeraError } from '../errors.js';
import { lookupCachedDnsCallback } from './dns-cache.js';
import { isIpLiteral, isPublicAddress } from './ip.js';

const permissiveDispatchers = new WeakSet<Dispatcher>();

class BlockedAddressError extends Error {
  constructor(hostname: string) {
    super(`refusing to connect to ${hostname}: no public address`);
    this.name = 'BlockedAddressError';
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function guardedLookup(
  hostname: string,
  options: { family?: number | undefined; all?: boolean | undefined; hints?: number | undefined },
  callback: LookupCallback,
): void {
  lookupCachedDnsCallback(hostname, options, (err, addresses) => {
    if (err) {
      callback(err, '', 4);
      return;
    }
    const safe = addresses.filter((a) => isPublicAddress(a.address));
    if (safe.length === 0) {
      callback(Object.assign(new BlockedAddressError(hostname), { code: 'EBLOCKED' }), '', 4);
      return;
    }
    if (options.all) {
      callback(null, [...safe]);
      return;
    }
    const first = safe[0]!;
    callback(null, first.address, first.family);
  });
}

interface SafeHttpOptions {
  readonly allowPrivateAddresses?: boolean;
  readonly connectTimeoutMs?: number;
  readonly headersTimeoutMs?: number;
  readonly bodyTimeoutMs?: number;
}

export function createSafeDispatcher(options: SafeHttpOptions = {}): Dispatcher {
  const connectOptions = {
    timeout: options.connectTimeoutMs ?? 10_000,
    ...(options.allowPrivateAddresses ? {} : { lookup: guardedLookup }),
  } as Parameters<typeof buildConnector>[0];

  const agent = new Agent({
    connect: buildConnector(connectOptions),
    headersTimeout: options.headersTimeoutMs ?? 15_000,
    bodyTimeout: options.bodyTimeoutMs ?? 60_000,
    pipelining: 1,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
  });
  if (options.allowPrivateAddresses) {
    permissiveDispatchers.add(agent);
  }
  return agent;
}

const DEFAULT_HEADERS: Readonly<Record<string, string>> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
  accept: '*/*',
};

export type ResponseHeaders = Record<string, string | string[] | undefined>;

export function header(headers: ResponseHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

export function headerJoined(headers: ResponseHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .join(', ');
    return joined.length > 0 ? joined : undefined;
  }
  return value;
}

const MAX_CONTENT_ENCODINGS = 3;

export function parseContentEncodings(contentEncoding: string | undefined): string[] {
  if (!contentEncoding) return [];
  return contentEncoding
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== 'identity');
}

interface SafeFetchOptions {
  readonly dispatcher: Dispatcher;
  readonly method?: 'GET' | 'HEAD';
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly followRedirects?: boolean;
  readonly allowUrl?: (url: URL) => boolean;
  readonly allowPrivateAddresses?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly keepCookies?: boolean;
  readonly signal?: AbortSignal;
}

export interface SafeResponse {
  readonly status: number;
  readonly headers: ResponseHeaders;
  readonly url: string;
  readonly body: Buffer;
}

export interface OpenResponse {
  readonly status: number;
  readonly headers: ResponseHeaders;
  readonly url: string;
  readonly body: Readable;
}

const DISCARD_DRAIN_LIMIT_BYTES = 8192;

interface DumpableBody {
  dump: (options?: { limit?: number; signal?: AbortSignal }) => Promise<void>;
}

function isDumpableBody(body: Readable): body is Readable & DumpableBody {
  return 'dump' in body && typeof body.dump === 'function';
}

export function discard(body: Readable, options?: { readonly drain?: boolean }): void {
  if (!body) return;
  body.on?.('error', () => undefined);
  if (options?.drain !== false && isDumpableBody(body)) {
    void body.dump({ limit: DISCARD_DRAIN_LIMIT_BYTES }).catch(() => {
      if (!body.destroyed) body.destroy?.();
    });
    return;
  }
  body.destroy?.();
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;

export async function safeOpen(url: URL, options: SafeFetchOptions): Promise<OpenResponse> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;

  let current = url;
  const allowPrivate =
    options.allowPrivateAddresses ?? permissiveDispatchers.has(options.dispatcher);
  const jar = cookieJar(findHeader(options.headers, 'cookie'));
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw seraError('BLOCKED_ADDRESS', { detail: `redirect to ${current.protocol}` });
    }
    if (current.username || current.password) {
      throw seraError('BLOCKED_ADDRESS', { detail: 'credentials in url' });
    }
    if (!allowPrivate && isIpLiteral(current.hostname)) {
      const bare =
        current.hostname.startsWith('[') && current.hostname.endsWith(']')
          ? current.hostname.slice(1, -1)
          : current.hostname;
      if (!isPublicAddress(bare)) {
        throw seraError('BLOCKED_ADDRESS', { detail: `non-public address ${bare}` });
      }
    }
    if (!allowPrivate && current.port !== '' && current.port !== '80' && current.port !== '443') {
      throw seraError('BLOCKED_ADDRESS', { detail: `port ${current.port}` });
    }
    if (
      hop > 0 &&
      current.port !== '' &&
      current.port !== '80' &&
      current.port !== '443' &&
      current.port !== url.port
    ) {
      throw seraError('BLOCKED_ADDRESS', { detail: `redirect to port ${current.port}` });
    }
    if (options.allowUrl && !options.allowUrl(current)) {
      throw seraError('BLOCKED_ADDRESS', {
        detail:
          hop === 0
            ? 'destination is not on the allowed hosts'
            : `redirect ${hop} left the allowed hosts`,
      });
    }

    let response: Dispatcher.ResponseData;
    try {
      response = await request(current, {
        method: options.method ?? 'GET',
        headers: hopHeaders(options, url, current, jar),
        dispatcher: options.dispatcher,
        signal,
      });
    } catch (cause) {
      if (isBlockedAddress(cause)) throw seraError('BLOCKED_ADDRESS', { cause });
      if (options.signal?.aborted) {
        if (options.signal.reason instanceof SeraError) throw options.signal.reason;
        throw seraError('CANCELLED', { cause });
      }
      if (signal.aborted) throw seraError('TIMEOUT', { cause });
      if (hasErrorCode(cause, 'ENOTFOUND')) {
        throw seraError('INVALID_URL', {
          message: "We couldn't find that site.",
          hint: 'Check the address and try again.',
          detail: describe(cause),
        });
      }
      throw seraError('NETWORK_ERROR', { cause, detail: describe(cause) });
    }

    const headers = response.headers;

    if (response.statusCode >= 300 && response.statusCode < 400) {
      if (options.followRedirects === false) {
        return {
          status: response.statusCode,
          headers,
          url: current.toString(),
          body: response.body,
        };
      }
      const location = header(headers, 'location');
      discard(response.body);
      if (!location) {
        throw seraError('NETWORK_ERROR', {
          detail: `redirect ${response.statusCode} without location`,
        });
      }
      if (options.keepCookies && current.origin === url.origin) {
        keepSetCookies(jar, headers['set-cookie']);
      }
      try {
        current = new URL(location, current);
      } catch (cause) {
        throw seraError('NETWORK_ERROR', { detail: 'invalid redirect location', cause });
      }
      continue;
    }

    return {
      status: response.statusCode,
      headers,
      url: current.toString(),
      body: response.body,
    };
  }

  throw seraError('NETWORK_ERROR', { detail: 'redirect loop' });
}

function findHeader(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function cookieJar(cookie: string | undefined): Map<string, string> {
  const jar = new Map<string, string>();
  for (const pair of (cookie ?? '').split(';')) {
    const index = pair.indexOf('=');
    if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
  return jar;
}

function keepSetCookies(jar: Map<string, string>, setCookie: string | string[] | undefined): void {
  for (const line of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
    const [pair = ''] = line.split(';');
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (value && value !== '""') jar.set(name, value);
  }
}

function hopHeaders(
  options: SafeFetchOptions,
  first: URL,
  current: URL,
  jar: Map<string, string>,
): Record<string, string> {
  const crossOrigin = current.origin !== first.origin;
  const headers: Record<string, string> = { ...DEFAULT_HEADERS };
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    const lower = key.toLowerCase();
    if (lower === 'cookie') continue;
    if (
      crossOrigin &&
      (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'x-api-key')
    ) {
      continue;
    }
    headers[lower] = value;
  }
  if (jar.size && current.origin === first.origin) {
    headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  return headers;
}

export function createDecompressors(contentEncoding: string | undefined): Transform[] {
  const encodings = parseContentEncodings(contentEncoding);
  if (encodings.length === 0) return [];
  if (encodings.length > MAX_CONTENT_ENCODINGS) {
    throw seraError('NETWORK_ERROR', {
      detail: `too many content-encoding layers (${String(encodings.length)})`,
    });
  }
  const decoders: Transform[] = [];
  for (const encoding of encodings.reverse()) {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      decoders.push(createGunzip());
    } else if (encoding === 'deflate') {
      decoders.push(createInflate());
    } else if (encoding === 'br') {
      decoders.push(createBrotliDecompress());
    } else {
      for (const decoder of decoders) decoder.destroy();
      throw seraError('NETWORK_ERROR', {
        detail: `unsupported content-encoding: ${encoding}`,
      });
    }
  }
  return decoders;
}

export async function safeFetch(url: URL, options: SafeFetchOptions): Promise<SafeResponse> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const method = options.method ?? 'GET';
  const hasAcceptEncoding = findHeader(options.headers, 'accept-encoding') !== undefined;
  const fetchOptions: SafeFetchOptions =
    method === 'HEAD' || hasAcceptEncoding
      ? options
      : {
          ...options,
          headers: {
            ...options.headers,
            'accept-encoding': 'gzip, deflate, br',
          },
        };
  const opened = await safeOpen(url, fetchOptions);

  if (method === 'HEAD') {
    discard(opened.body);
    return {
      status: opened.status,
      headers: opened.headers,
      url: opened.url,
      body: Buffer.alloc(0),
    };
  }

  let decoders: Transform[];
  try {
    decoders = createDecompressors(headerJoined(opened.headers, 'content-encoding'));
  } catch (error) {
    discard(opened.body, { drain: false });
    throw error;
  }
  const declared = Number(header(opened.headers, 'content-length'));
  if (
    Number.isFinite(declared) &&
    (decoders.length === 0
      ? declared > maxBytes
      : declared > Math.max(maxBytes * 2, maxBytes + 1024))
  ) {
    discard(opened.body, { drain: false });
    throw seraError('TOO_LARGE', { detail: `content-length ${declared} > ${maxBytes}` });
  }

  let stream: Readable = opened.body;
  const streamsToClean: Readable[] = [opened.body];
  for (const decoder of decoders) {
    stream.on('error', (error) => {
      if (!decoder.destroyed) decoder.destroy(error);
    });
    stream = stream.pipe(decoder);
    streamsToClean.push(decoder);
  }

  let body: Buffer;
  try {
    body = await readCapped(stream, maxBytes);
  } catch (cause) {
    for (const s of streamsToClean) discard(s);
    if (cause instanceof Error && cause.name === 'SeraError') throw cause;
    if (options.signal?.aborted) {
      if (options.signal.reason instanceof SeraError) throw options.signal.reason;
      throw seraError('CANCELLED', { cause });
    }
    if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) {
      throw seraError('TIMEOUT', { cause });
    }
    throw seraError('NETWORK_ERROR', { cause, detail: describe(cause) });
  }
  return { status: opened.status, headers: opened.headers, url: opened.url, body };
}

async function readCapped(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > maxBytes) {
      discard(stream, { drain: false });
      throw seraError('TOO_LARGE', { detail: `body exceeded ${maxBytes} bytes` });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function hasErrorCode(error: unknown, code: string): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if ((current as NodeJS.ErrnoException).code === code) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isBlockedAddress(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof BlockedAddressError) return true;
    if (typeof current === 'object' && (current as { code?: string }).code === 'EBLOCKED') {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

export interface BoundedJsonResponse {
  readonly headers: { get(name: string): string | null };
  readonly body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<unknown>;
    };
    cancel(): Promise<unknown>;
  } | null;
  text(): Promise<string>;
}

export async function readBoundedJson<T>(
  response: BoundedJsonResponse,
  maxBytes = 16 * 1024 * 1024,
  errorDetail = 'invalid JSON response',
  errorCode: 'PROVIDER_UNAVAILABLE' | 'INTERNAL' = 'PROVIDER_UNAVAILABLE',
): Promise<T> {
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw seraError(errorCode, { detail: `${errorDetail}: payload exceeds ${maxBytes} bytes` });
  }
  try {
    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error(`response exceeded ${maxBytes} bytes`);
      }
      return JSON.parse(text) as T;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch (error) {
    throw seraError(errorCode, { detail: errorDetail, cause: error });
  }
}
