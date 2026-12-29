import { PassThrough } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { MAX_FILENAME_LENGTH } from '@sera/contracts';
import type { SeraEngine } from '@sera/engine';
import {
  buildFilename,
  contentDispositionValue,
  discard,
  header,
  hostMatchesAny,
  isExecutableHeader,
  mimeTypeFor,
  safeOpen,
  seraError,
  sniffTextImposter,
  toRequestHeaders,
} from '@sera/engine';
import { abuseGuardFor } from '../plugins/client.js';
import { clientAbortSignal } from '../plugins/disconnect.js';

export function createStreamHandler(engine: SeraEngine) {
  return async (
    request: FastifyRequest<{ Params: { token: string }; Querystring: { filename?: string } }>,
    reply: FastifyReply,
  ) => {
    const abuse = abuseGuardFor(engine, request);
    abuse.assertAllowed();

    const target = engine.resolver.verifyStreamToken(request.params.token);
    const abortSignal = clientAbortSignal(request, reply);
    const rawCustomName =
      typeof request.query?.filename === 'string'
        ? request.query.filename.trim().slice(0, MAX_FILENAME_LENGTH)
        : '';
    const downloadName = buildFilename(rawCustomName || target.filename, target.container);

    const forwardHeaders: Record<string, string> = {
      ...(toRequestHeaders(target.headers) ?? {}),
    };
    const rangeHeader = request.headers.range;
    if (
      typeof rangeHeader === 'string' &&
      /^bytes=\d*-\d*(?:,\s*\d*-\d*)*$/i.test(rangeHeader.trim())
    ) {
      forwardHeaders.range = rangeHeader.trim();
    }
    const ifRangeHeader = request.headers['if-range'];
    if (
      typeof ifRangeHeader === 'string' &&
      ifRangeHeader.trim().length > 0 &&
      ifRangeHeader.length <= 256
    ) {
      forwardHeaders['if-range'] = ifRangeHeader.trim();
    }

    const isHead = request.method === 'HEAD';
    const opened = await safeOpen(new URL(target.url), {
      method: isHead ? 'HEAD' : 'GET',
      dispatcher: engine.resolver.dispatcher,
      allowPrivateAddresses: engine.config.allowPrivateAddresses,
      timeoutMs: engine.config.resolveTimeoutSeconds * 1000,
      headers: forwardHeaders,
      signal: abortSignal,
      allowUrl: (url) =>
        !hostMatchesAny(url.hostname, engine.config.blockedHosts) &&
        !engine.resolver.isBlocked(url),
    });

    if (opened.status === 416) {
      discard(opened.body);
      const contentRange = header(opened.headers, 'content-range');
      if (contentRange) void reply.header('content-range', contentRange);
      return reply.status(416).send();
    }

    if (opened.status !== 200 && opened.status !== 206) {
      discard(opened.body);
      throw seraError('MEDIA_UNAVAILABLE', {
        message: 'The media file could not be downloaded from the source.',
        detail: `stream upstream returned ${opened.status}`,
      });
    }

    const rawLength = header(opened.headers, 'content-length');
    const contentLength = rawLength ? Number(rawLength) : NaN;
    if (Number.isFinite(contentLength) && contentLength > engine.config.maxFilesizeBytes) {
      discard(opened.body);
      throw seraError('TOO_LARGE', {
        detail: `stream content-length ${contentLength} exceeds ${engine.config.maxFilesizeBytes}`,
      });
    }

    const upstreamType = (header(opened.headers, 'content-type') ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    const contentType =
      upstreamType &&
      upstreamType !== 'application/octet-stream' &&
      !upstreamType.startsWith('text/html')
        ? upstreamType
        : mimeTypeFor(downloadName);

    const contentRange = header(opened.headers, 'content-range');
    const acceptRanges = header(opened.headers, 'accept-ranges');
    const etag = header(opened.headers, 'etag');
    const lastModified = header(opened.headers, 'last-modified');

    const applyHeaders = (): void => {
      void reply
        .status(opened.status)
        .header('content-type', contentType)
        .header('content-disposition', contentDispositionValue(downloadName))
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff');
      if (Number.isFinite(contentLength) && contentLength >= 0) {
        void reply.header('content-length', String(contentLength));
      }
      if (contentRange) void reply.header('content-range', contentRange);
      if (acceptRanges) void reply.header('accept-ranges', acceptRanges);
      if (etag) void reply.header('etag', etag);
      if (lastModified) void reply.header('last-modified', lastModified);
    };

    if (isHead) {
      discard(opened.body);
      applyHeaders();
      return reply.send();
    }

    const shouldSniff =
      opened.status === 200 ||
      (opened.status === 206 && Boolean(contentRange?.toLowerCase().startsWith('bytes 0-')));

    const headChunks: Buffer[] = [];
    let headBytes = 0;
    const iterator = opened.body[Symbol.asyncIterator]();
    let doneReading = false;

    if (shouldSniff) {
      try {
        while (headBytes < 4096) {
          const next = await iterator.next();
          if (next.done) {
            doneReading = true;
            break;
          }
          const chunk = Buffer.isBuffer(next.value)
            ? next.value
            : Buffer.from(next.value as Uint8Array);
          if (chunk.byteLength === 0) continue;
          headChunks.push(chunk);
          headBytes += chunk.byteLength;
        }
      } catch (error) {
        discard(opened.body);
        throw error;
      }

      const head = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks);
      if (head.byteLength > 0) {
        const imposter = sniffTextImposter(head);
        if (imposter) {
          discard(opened.body);
          throw seraError('MEDIA_UNAVAILABLE', {
            message: 'The source sent a web page instead of the media file.',
            detail: `stream returned ${imposter} instead of media`,
          });
        }
        if (isExecutableHeader(head)) {
          discard(opened.body);
          throw seraError('MEDIA_UNAVAILABLE', {
            message: 'The source returned an unexpected file type instead of media.',
            detail: 'stream returned an executable header',
          });
        }
      }
    }

    const maxBytes = engine.config.maxFilesizeBytes;
    const output = new PassThrough({ highWaterMark: 256 * 1024 });
    let totalBytes = 0;

    const pump = async (): Promise<void> => {
      try {
        for (const chunk of headChunks) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            output.destroy(seraError('TOO_LARGE', { detail: 'stream exceeded max filesize' }));
            discard(opened.body);
            return;
          }
          if (!output.write(chunk)) {
            await new Promise<void>((resolve) => output.once('drain', resolve));
          }
        }
        if (!doneReading) {
          for (;;) {
            if (abortSignal.aborted || output.destroyed) {
              discard(opened.body);
              return;
            }
            const next = await iterator.next();
            if (next.done) break;
            const chunk = Buffer.isBuffer(next.value)
              ? next.value
              : Buffer.from(next.value as Uint8Array);
            if (chunk.byteLength === 0) continue;
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              output.destroy(seraError('TOO_LARGE', { detail: 'stream exceeded max filesize' }));
              discard(opened.body);
              return;
            }
            if (!output.write(chunk)) {
              await new Promise<void>((resolve) => output.once('drain', resolve));
            }
          }
        }
        output.end();
        abuse.recordSuccess();
        if (!request.canary) {
          void engine.usage.record({
            source: target.provider,
            kind: 'download',
            ok: true,
          });
          if (totalBytes > 0) {
            void engine.usage.record({
              source: target.provider,
              kind: 'bytes',
              bytes: totalBytes,
            });
          }
        }
      } catch (error) {
        discard(opened.body);
        if (!output.destroyed)
          output.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    };

    applyHeaders();
    void pump();
    return reply.send(output);
  };
}
