import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SeraEngine } from '@sera/engine';
import { header, hostMatchesAny, InFlightCoalescer, safeFetch, seraError } from '@sera/engine';
import { clientAbortSignal } from '../plugins/disconnect.js';

const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024;

const IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

interface CachedThumbnail {
  readonly body: Buffer;
  readonly contentType: string;
  readonly expiresAt: number;
  readonly sizeBytes: number;
}

export class ThumbnailCache {
  private readonly entries = new Map<string, CachedThumbnail>();
  private readonly coalescer = new InFlightCoalescer<{ body: Buffer; contentType: string }>();
  private currentBytes = 0;

  constructor(
    private readonly maxEntries = 128,
    private readonly maxBytes = 32 * 1024 * 1024,
    private readonly ttlMs = 10 * 60_000,
  ) {}

  get(url: string, now = Date.now()): CachedThumbnail | undefined {
    const entry = this.entries.get(url);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(url);
      this.currentBytes -= entry.sizeBytes;
      return undefined;
    }
    this.entries.delete(url);
    this.entries.set(url, entry);
    return entry;
  }

  set(url: string, body: Buffer, contentType: string, now = Date.now()): void {
    const existing = this.entries.get(url);
    if (existing) {
      this.entries.delete(url);
      this.currentBytes -= existing.sizeBytes;
    }
    const sizeBytes = body.byteLength;
    if (sizeBytes > this.maxBytes) return;
    this.entries.set(url, {
      body,
      contentType,
      sizeBytes,
      expiresAt: now + this.ttlMs,
    });
    this.currentBytes += sizeBytes;
    this.evict(now);
  }

  private evict(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        this.currentBytes -= entry.sizeBytes;
      }
    }
    while (this.entries.size > this.maxEntries || this.currentBytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      const entry = this.entries.get(oldest.value);
      if (entry) this.currentBytes -= entry.sizeBytes;
      this.entries.delete(oldest.value);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.currentBytes;
  }

  coalesce(
    url: string,
    start: (signal: AbortSignal) => Promise<{ body: Buffer; contentType: string }>,
    signal?: AbortSignal,
  ): Promise<{ body: Buffer; contentType: string }> {
    return this.coalescer.run(url, start, signal);
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}

export function createThumbnailHandler(engine: SeraEngine, thumbnailCache: ThumbnailCache) {
  return async (request: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    const source = engine.resolver.verifyThumbnailToken(request.params.token);
    let target: URL;
    try {
      target = new URL(source);
    } catch {
      throw seraError('NOT_FOUND');
    }

    const cached = thumbnailCache.get(source);
    if (cached) {
      return reply
        .header('content-type', cached.contentType)
        .header('cache-control', 'public, max-age=3600, immutable')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('x-content-type-options', 'nosniff')
        .send(cached.body);
    }

    const abortSignal = clientAbortSignal(request, reply);
    let data: { readonly body: Buffer; readonly contentType: string };
    try {
      data = await thumbnailCache.coalesce(
        source,
        async (coalescedSignal) => {
          const response = await safeFetch(target, {
            dispatcher: engine.resolver.dispatcher,
            timeoutMs: 10_000,
            maxBytes: MAX_THUMBNAIL_BYTES,
            signal: coalescedSignal,
            allowUrl: (url) =>
              !hostMatchesAny(url.hostname, engine.config.blockedHosts) &&
              !engine.resolver.isBlocked(url),
          });

          if (response.status >= 400) throw seraError('NOT_FOUND');

          const contentType =
            (header(response.headers, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() ??
            '';
          if (!IMAGE_TYPES.has(contentType))
            throw seraError('NOT_FOUND', { detail: `thumb type ${contentType}` });

          thumbnailCache.set(source, response.body, contentType);
          return { body: response.body, contentType };
        },
        abortSignal,
      );
    } catch (error) {
      if (abortSignal.aborted) {
        throw seraError('CANCELLED', { cause: error });
      }
      throw error;
    }

    return reply
      .header('content-type', data.contentType)
      .header('cache-control', 'public, max-age=3600, immutable')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .send(data.body);
  };
}
