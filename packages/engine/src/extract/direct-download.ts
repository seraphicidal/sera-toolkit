import { createWriteStream } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import type { Dispatcher } from 'undici';
import { seraError, SeraError } from '../errors.js';
import { sanitizeFetchHeaders, toRequestHeaders, type FetchHeaders } from '../providers/types.js';
import {
  createDecompressors,
  discard,
  header,
  headerJoined,
  parseContentEncodings,
  safeOpen,
  type OpenResponse,
} from '../security/http.js';

interface DirectDownloadRequest {
  readonly url: string;
  readonly destination: string;
  readonly dispatcher: Dispatcher;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly allowUrl?: (url: URL) => boolean;
  readonly allowPrivateAddresses?: boolean;
  readonly headers?: FetchHeaders;
  readonly parallelThresholdBytes?: number;
  readonly parallelConnections?: number;
  readonly onBytes?: (bytesDownloaded: number) => void;
  readonly onProgress?: (progress: {
    bytesDownloaded: number;
    bytesTotal?: number;
    speedBytesPerSecond?: number;
    etaSeconds?: number;
  }) => void;
}

interface DirectDownloadResult {
  readonly bytes: number;
  readonly contentType?: string;
  readonly url: string;
}

const PROGRESS_INTERVAL_MS = 250;
const STREAM_HIGH_WATER_MARK = 512 * 1024;
const DEFAULT_PARALLEL_THRESHOLD_BYTES = 4 * 1024 * 1024;
const DEFAULT_PARALLEL_CONNECTIONS = 4;

interface ByteRangePart {
  readonly start: number;
  readonly end: number;
}

function acceptsByteRanges(headers: OpenResponse['headers']): boolean {
  const raw = headerJoined(headers, 'accept-ranges');
  if (!raw) return false;
  return raw
    .toLowerCase()
    .split(',')
    .some((token) => token.trim() === 'bytes');
}

function strongRangeValidator(headers: OpenResponse['headers']): string | undefined {
  const rawEtag = header(headers, 'etag')?.trim();
  if (rawEtag && !/^w\//i.test(rawEtag)) return rawEtag;
  const lastModified = header(headers, 'last-modified')?.trim();
  return lastModified && lastModified.length > 0 ? lastModified : undefined;
}

function matchesExpectedContentRange(
  headers: OpenResponse['headers'],
  range: ByteRangePart,
  totalBytes: number,
): boolean {
  const raw = header(headers, 'content-range')?.trim();
  if (!raw) return false;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(raw);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start !== range.start || end !== range.end) return false;
  if (match[3] === '*') return true;
  return Number(match[3]) === totalBytes;
}

function sanitizeRangeHeadersForTarget(
  requestHeaders: Readonly<Record<string, string>>,
  originalUrl: string,
  resolvedUrl: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  let crossOrigin: boolean;
  try {
    crossOrigin = new URL(originalUrl).origin !== new URL(resolvedUrl).origin;
  } catch {
    crossOrigin = true;
  }
  for (const [key, value] of Object.entries(requestHeaders)) {
    const lower = key.toLowerCase();
    if (
      crossOrigin &&
      (lower === 'cookie' ||
        lower === 'authorization' ||
        lower === 'proxy-authorization' ||
        lower === 'x-api-key')
    ) {
      continue;
    }
    out[lower] = value;
  }
  return out;
}

function mapDownloadError(cause: unknown, signal?: AbortSignal): SeraError {
  if (cause instanceof SeraError) return cause;
  if (signal?.aborted) {
    const reason: unknown = signal.reason;
    if (reason instanceof SeraError) {
      return reason;
    }
    if (reason instanceof Error && reason.name === 'TimeoutError') {
      return seraError('TIMEOUT', { cause });
    }
    return seraError('CANCELLED', { cause });
  }
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) {
    return seraError('TIMEOUT', { cause });
  }
  return seraError('NETWORK_ERROR', { cause, detail: 'stream to disk failed' });
}

async function writeBufferAt(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesWritten <= 0) {
      throw seraError('NETWORK_ERROR', { detail: 'short write to disk' });
    }
    offset += bytesWritten;
  }
}

function destroyStreamQuietly(stream: Readable): void {
  discard(stream, { drain: false });
}

async function tryParallelRangeDownload(
  request: DirectDownloadRequest,
  opened: OpenResponse,
  requestHeaders: Readonly<Record<string, string>>,
  bytesTotal: number,
  validator: string,
  connections: number,
): Promise<DirectDownloadResult | undefined> {
  const partCount = Math.min(connections, Math.floor(bytesTotal / 4));
  if (partCount < 2) return undefined;

  const partSize = Math.ceil(bytesTotal / partCount);
  const ranges: ByteRangePart[] = [];
  for (let i = 0; i < partCount; i += 1) {
    const start = i * partSize;
    if (start >= bytesTotal) break;
    const end = Math.min(bytesTotal - 1, start + partSize - 1);
    ranges.push({ start, end });
  }
  if (ranges.length < 2) return undefined;

  const targetUrl = new URL(opened.url);
  const baseRangeHeaders = sanitizeRangeHeadersForTarget(requestHeaders, request.url, opened.url);

  const settled = await Promise.allSettled(
    ranges.slice(1).map((range) =>
      safeOpen(targetUrl, {
        dispatcher: request.dispatcher,
        timeoutMs: request.timeoutMs,
        ...(request.allowUrl ? { allowUrl: request.allowUrl } : {}),
        ...(request.allowPrivateAddresses !== undefined
          ? { allowPrivateAddresses: request.allowPrivateAddresses }
          : {}),
        headers: {
          ...baseRangeHeaders,
          range: `bytes=${String(range.start)}-${String(range.end)}`,
          'if-range': validator,
        },
        ...(request.signal ? { signal: request.signal } : {}),
      }),
    ),
  );

  const extraResponses: OpenResponse[] = [];
  let fatalError: unknown;
  let allPartsValid = true;

  for (let i = 0; i < settled.length; i += 1) {
    const outcome = settled[i]!;
    const range = ranges[i + 1]!;
    if (outcome.status === 'rejected') {
      allPartsValid = false;
      const reason: unknown = outcome.reason;
      if (
        !fatalError &&
        reason instanceof SeraError &&
        (reason.code === 'BLOCKED_ADDRESS' ||
          reason.code === 'TOO_LARGE' ||
          reason.code === 'CANCELLED' ||
          reason.code === 'TIMEOUT')
      ) {
        fatalError = reason;
      }
      continue;
    }
    const partResponse = outcome.value;
    extraResponses.push(partResponse);
    const encoded =
      parseContentEncodings(headerJoined(partResponse.headers, 'content-encoding')).length > 0;
    if (
      partResponse.status !== 206 ||
      encoded ||
      !matchesExpectedContentRange(partResponse.headers, range, bytesTotal)
    ) {
      allPartsValid = false;
    }
  }

  if (request.signal?.aborted || fatalError) {
    destroyStreamQuietly(opened.body);
    for (const partResponse of extraResponses) {
      destroyStreamQuietly(partResponse.body);
    }
    throw mapDownloadError(fatalError ?? request.signal?.reason, request.signal);
  }

  if (!allPartsValid) {
    for (const partResponse of extraResponses) {
      destroyStreamQuietly(partResponse.body);
    }
    return undefined;
  }

  const partController = new AbortController();
  const allBodies: Readable[] = [opened.body, ...extraResponses.map((res) => res.body)];
  const abortAllBodies = (): void => {
    for (const body of allBodies) {
      destroyStreamQuietly(body);
    }
  };
  const onExternalAbort = (): void => {
    partController.abort(request.signal?.reason);
  };
  partController.signal.addEventListener('abort', abortAllBodies, { once: true });
  request.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let handle: FileHandle | undefined;
  let received = 0;
  const startedAt = Date.now();
  let lastReport = 0;

  const reportProgress = (): void => {
    if (!request.onProgress) return;
    const now = Date.now();
    if (now - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    const elapsed = (now - startedAt) / 1000;
    const speed = elapsed > 0 ? received / elapsed : undefined;
    request.onProgress({
      bytesDownloaded: received,
      bytesTotal,
      ...(speed ? { speedBytesPerSecond: speed } : {}),
      ...(speed && speed > 0 ? { etaSeconds: Math.max(0, (bytesTotal - received) / speed) } : {}),
    });
  };

  try {
    handle = await open(request.destination, 'w');
    if (partController.signal.aborted) {
      throw partController.signal.reason ?? seraError('CANCELLED');
    }
    const fileHandle = handle;

    const writePartZero = async (): Promise<void> => {
      const range = ranges[0]!;
      const expectedLength = range.end - range.start + 1;
      let written = 0;
      try {
        for await (const rawChunk of opened.body) {
          if (partController.signal.aborted) {
            throw partController.signal.reason ?? seraError('CANCELLED');
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          const remaining = expectedLength - written;
          if (remaining <= 0) break;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          if (received + slice.length > request.maxBytes) {
            const err = seraError('TOO_LARGE', {
              detail: `body exceeded ${request.maxBytes} bytes`,
            });
            partController.abort(err);
            throw err;
          }
          received += slice.length;
          request.onBytes?.(received);
          if (partController.signal.aborted) {
            throw partController.signal.reason ?? seraError('CANCELLED');
          }
          await writeBufferAt(fileHandle, slice, range.start + written);
          written += slice.length;
          reportProgress();
          if (written >= expectedLength) break;
        }
      } finally {
        destroyStreamQuietly(opened.body);
      }
      if (partController.signal.aborted) {
        throw partController.signal.reason ?? seraError('CANCELLED');
      }
      if (written !== expectedLength) {
        throw seraError('NETWORK_ERROR', {
          detail: `incomplete download: received ${written} of ${expectedLength} bytes in part 0`,
        });
      }
    };

    const writeRangePart = async (partIndex: number): Promise<void> => {
      const range = ranges[partIndex]!;
      const partResponse = extraResponses[partIndex - 1]!;
      const expectedLength = range.end - range.start + 1;
      let written = 0;
      try {
        for await (const rawChunk of partResponse.body) {
          if (partController.signal.aborted) {
            throw partController.signal.reason ?? seraError('CANCELLED');
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          if (written + chunk.length > expectedLength) {
            const err = seraError('NETWORK_ERROR', {
              detail: `range part ${partIndex} exceeded expected length`,
            });
            partController.abort(err);
            throw err;
          }
          if (received + chunk.length > request.maxBytes) {
            const err = seraError('TOO_LARGE', {
              detail: `body exceeded ${request.maxBytes} bytes`,
            });
            partController.abort(err);
            throw err;
          }
          received += chunk.length;
          request.onBytes?.(received);
          if (partController.signal.aborted) {
            throw partController.signal.reason ?? seraError('CANCELLED');
          }
          await writeBufferAt(fileHandle, chunk, range.start + written);
          written += chunk.length;
          reportProgress();
        }
      } finally {
        destroyStreamQuietly(partResponse.body);
      }
      if (partController.signal.aborted) {
        throw partController.signal.reason ?? seraError('CANCELLED');
      }
      if (written !== expectedLength) {
        throw seraError('NETWORK_ERROR', {
          detail: `incomplete download: received ${written} of ${expectedLength} bytes in part ${partIndex}`,
        });
      }
    };

    const tasks: Promise<void>[] = [
      writePartZero(),
      ...extraResponses.map((_, idx) => writeRangePart(idx + 1)),
    ];

    try {
      await Promise.all(tasks);
    } catch (error) {
      if (!partController.signal.aborted) {
        partController.abort(error);
      }
      await Promise.allSettled(tasks);
      throw error;
    }

    await fileHandle.close();
    handle = undefined;

    if (received !== bytesTotal) {
      await rm(request.destination, { force: true }).catch(() => undefined);
      throw seraError('NETWORK_ERROR', {
        detail: `incomplete download: received ${received} of ${bytesTotal} bytes`,
      });
    }

    request.onProgress?.({ bytesDownloaded: received, bytesTotal });
    const contentType = header(opened.headers, 'content-type');
    return { bytes: received, ...(contentType ? { contentType } : {}), url: opened.url };
  } catch (cause) {
    abortAllBodies();
    if (handle) {
      await handle.close().catch(() => undefined);
      handle = undefined;
    }
    await rm(request.destination, { force: true }).catch(() => undefined);
    throw mapDownloadError(cause, request.signal);
  } finally {
    partController.signal.removeEventListener('abort', abortAllBodies);
    request.signal?.removeEventListener('abort', onExternalAbort);
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}

export async function downloadDirect(
  request: DirectDownloadRequest,
): Promise<DirectDownloadResult> {
  const safeHeaders = sanitizeFetchHeaders(request.headers, {
    allowPrivateAddresses: request.allowPrivateAddresses ?? true,
    ...(request.allowUrl
      ? {
          allowUrl: (candidate: string | URL) => {
            const parsed = typeof candidate === 'string' ? new URL(candidate) : candidate;
            if (!request.allowUrl!(parsed)) {
              throw seraError('BLOCKED_ADDRESS', { detail: 'header url is not allowed' });
            }
            return parsed;
          },
        }
      : {}),
  });
  const requestHeaders: Record<string, string> = {
    ...(toRequestHeaders(safeHeaders) ?? {}),
    'accept-encoding': 'identity',
  };
  const opened = await safeOpen(new URL(request.url), {
    dispatcher: request.dispatcher,
    timeoutMs: request.timeoutMs,
    ...(request.allowUrl ? { allowUrl: request.allowUrl } : {}),
    ...(request.allowPrivateAddresses !== undefined
      ? { allowPrivateAddresses: request.allowPrivateAddresses }
      : {}),
    headers: requestHeaders,
    ...(request.signal ? { signal: request.signal } : {}),
  });

  if (opened.status >= 400) {
    discard(opened.body);
    throw seraError(opened.status === 404 ? 'MEDIA_UNAVAILABLE' : 'NETWORK_ERROR', {
      detail: `GET ${opened.status}`,
    });
  }

  const contentEncoding = headerJoined(opened.headers, 'content-encoding');
  let decoders: Transform[];
  try {
    decoders = createDecompressors(contentEncoding);
  } catch (error) {
    discard(opened.body, { drain: false });
    throw error;
  }
  const isEncoded = parseContentEncodings(contentEncoding).length > 0;
  const declared = Number(header(opened.headers, 'content-length'));
  const bytesTotal = !isEncoded && Number.isFinite(declared) && declared > 0 ? declared : undefined;
  if (bytesTotal && bytesTotal > request.maxBytes) {
    discard(opened.body, { drain: false });
    throw seraError('TOO_LARGE', { detail: `content-length ${bytesTotal} > ${request.maxBytes}` });
  }

  const parallelThreshold = request.parallelThresholdBytes ?? DEFAULT_PARALLEL_THRESHOLD_BYTES;
  const parallelConnections = Math.max(
    1,
    Math.min(8, Math.floor(request.parallelConnections ?? DEFAULT_PARALLEL_CONNECTIONS)),
  );
  const validator = strongRangeValidator(opened.headers);
  if (
    opened.status === 200 &&
    !isEncoded &&
    decoders.length === 0 &&
    bytesTotal !== undefined &&
    bytesTotal >= parallelThreshold &&
    parallelConnections > 1 &&
    acceptsByteRanges(opened.headers) &&
    validator !== undefined
  ) {
    const parallelResult = await tryParallelRangeDownload(
      request,
      opened,
      requestHeaders,
      bytesTotal,
      validator,
      parallelConnections,
    );
    if (parallelResult) return parallelResult;
  }

  let received = 0;
  const startedAt = Date.now();
  let lastReport = 0;

  const meter = new Transform({
    highWaterMark: STREAM_HIGH_WATER_MARK,
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > request.maxBytes) {
        callback(seraError('TOO_LARGE', { detail: `body exceeded ${request.maxBytes} bytes` }));
        return;
      }
      try {
        request.onBytes?.(received);
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (request.signal?.aborted) {
        callback(
          this.destroyed ? undefined : mapDownloadError(request.signal.reason, request.signal),
        );
        return;
      }
      const now = Date.now();
      if (request.onProgress && now - lastReport >= PROGRESS_INTERVAL_MS) {
        lastReport = now;
        const elapsed = (now - startedAt) / 1000;
        const speed = elapsed > 0 ? received / elapsed : undefined;
        request.onProgress({
          bytesDownloaded: received,
          ...(bytesTotal ? { bytesTotal } : {}),
          ...(speed ? { speedBytesPerSecond: speed } : {}),
          ...(speed && bytesTotal && speed > 0
            ? { etaSeconds: Math.max(0, (bytesTotal - received) / speed) }
            : {}),
        });
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      [
        opened.body,
        ...decoders,
        meter,
        createWriteStream(request.destination, { highWaterMark: STREAM_HIGH_WATER_MARK }),
      ],
      {
        ...(request.signal ? { signal: request.signal } : {}),
      },
    );
  } catch (cause) {
    await rm(request.destination, { force: true }).catch(() => undefined);
    throw mapDownloadError(cause, request.signal);
  }

  if (received === 0) {
    await rm(request.destination, { force: true }).catch(() => undefined);
    throw seraError('MEDIA_UNAVAILABLE', { detail: 'server returned an empty file' });
  }

  if (bytesTotal !== undefined && !isEncoded && received !== bytesTotal) {
    await rm(request.destination, { force: true }).catch(() => undefined);
    throw seraError('NETWORK_ERROR', {
      detail: `incomplete download: received ${received} of ${bytesTotal} bytes`,
    });
  }

  request.onProgress?.({ bytesDownloaded: received, ...(bytesTotal ? { bytesTotal } : {}) });

  const contentType = header(opened.headers, 'content-type');
  return { bytes: received, ...(contentType ? { contentType } : {}), url: opened.url };
}
