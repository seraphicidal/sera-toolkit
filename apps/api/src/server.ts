import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
} from 'fastify';
import type { SeraEngine } from '@sera/engine';
import { clientKeyPlugin } from './plugins/client.js';
import { errorHandlerPlugin } from './plugins/errors.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerExtractionNodeRoutes } from './routes/extraction-node.js';
import {
  createExtractionUpdatesService,
  registerExtractionUpdateRoutes,
} from './routes/extraction-updates.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerLegalRoutes } from './routes/legal.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerMetaRoutes } from './routes/meta.js';

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const JSON_COMPRESS_MIN_BYTES = 2048;

function negotiateJsonEncoding(
  headerValue: string | string[] | undefined,
): 'br' | 'gzip' | undefined {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  if (!raw) return undefined;
  let brQ = -1;
  let gzipQ = -1;
  for (const part of raw.split(',')) {
    const segments = part.trim().toLowerCase().split(';');
    const encoding = segments[0]?.trim();
    if (encoding !== 'br' && encoding !== 'gzip') continue;
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim();
      if (param?.startsWith('q=')) {
        const parsed = Number(param.slice(2).trim());
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (encoding === 'br') brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ <= 0 && gzipQ <= 0) return undefined;
  return brQ >= gzipQ ? 'br' : 'gzip';
}

function appendVaryAcceptEncoding(reply: FastifyReply): void {
  const existingVary = reply.getHeader('vary');
  const varyList = Array.isArray(existingVary)
    ? existingVary.join(', ')
    : existingVary !== undefined
      ? String(existingVary)
      : '';
  const hasAcceptEncoding = varyList
    .split(',')
    .some((token) => token.trim().toLowerCase() === 'accept-encoding');
  if (!hasAcceptEncoding) {
    void reply.header('vary', varyList ? `${varyList}, Accept-Encoding` : 'Accept-Encoding');
  }
}

export async function buildServer(engine: SeraEngine): Promise<FastifyInstance> {
  const { config } = engine;

  const trustProxy =
    typeof config.trustProxy === 'number'
      ? (_address: string, hop: number) => hop <= (config.trustProxy as number)
      : config.trustProxy;

  const requestTimeout = config.extractionNodes.enabled
    ? Math.max(15 * 60_000, config.jobTimeoutSeconds * 1000)
    : 60_000;

  const app = Fastify({
    loggerInstance: engine.logger as FastifyBaseLogger,
    trustProxy,
    bodyLimit: 256 * 1024,
    routerOptions: { maxParamLength: 4096 },
    logController: new LogController({ disableRequestLogging: true }),
    requestTimeout,
    keepAliveTimeout: 72_000,
  });

  app.server.headersTimeout = 15_000;

  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });

  app.addHook('onRequest', (request, reply, done) => {
    if (
      request.routeOptions.url !== '/internal/extraction/:taskId/file' &&
      !request.raw.complete &&
      request.method !== 'GET' &&
      request.method !== 'HEAD' &&
      request.method !== 'OPTIONS'
    ) {
      let cleared = false;
      const clear = () => {
        if (cleared) return;
        cleared = true;
        clearTimeout(timer);
        request.raw.removeListener('end', clear);
        request.raw.removeListener('close', clear);
        request.raw.removeListener('error', clear);
        reply.raw.removeListener('finish', clear);
      };
      const timer = setTimeout(() => {
        clear();
        if (!request.raw.complete && !request.raw.destroyed) {
          request.raw.destroy(new Error('Request body timeout'));
        }
      }, 30_000);
      timer.unref();
      request.raw.once('end', clear);
      request.raw.once('close', clear);
      request.raw.once('error', clear);
      reply.raw.once('finish', clear);
    }
    done();
  });

  await app.register(errorHandlerPlugin);
  await app.register(clientKeyPlugin, { engine });

  await app.register(cors, {
    origin: config.corsOrigins.length ? [...config.corsOrigins] : false,
    methods: ['GET', 'POST', 'DELETE', 'HEAD'],
    maxAge: 600,
  });

  await app.register(rateLimit, {
    global: false,
    keyGenerator: (request) => request.clientKey,
    allowList: (request) => request.canary,
    addHeaders: { 'retry-after': true, 'x-ratelimit-limit': true, 'x-ratelimit-remaining': true },
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (closing) void reply.header('connection', 'close');
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('referrer-policy', 'no-referrer');
    void reply.header('x-frame-options', 'DENY');
    void reply.header('strict-transport-security', 'max-age=63072000; includeSubDomains');
    if (!reply.getHeader('content-security-policy')) {
      void reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    }

    if (
      request.method === 'HEAD' ||
      reply.statusCode === 204 ||
      reply.statusCode === 206 ||
      reply.statusCode === 304 ||
      reply.getHeader('content-encoding') !== undefined
    ) {
      return payload;
    }

    const contentType = reply.getHeader('content-type');
    const contentTypeText = Array.isArray(contentType)
      ? (contentType[0] ?? '')
      : typeof contentType === 'string'
        ? contentType
        : '';
    if (!contentTypeText.toLowerCase().includes('application/json')) {
      return payload;
    }

    let rawBuffer: Buffer;
    if (typeof payload === 'string') {
      if (Buffer.byteLength(payload) <= JSON_COMPRESS_MIN_BYTES) return payload;
      rawBuffer = Buffer.from(payload);
    } else if (Buffer.isBuffer(payload)) {
      if (payload.byteLength <= JSON_COMPRESS_MIN_BYTES) return payload;
      rawBuffer = payload;
    } else {
      return payload;
    }

    appendVaryAcceptEncoding(reply);

    const encoding = negotiateJsonEncoding(request.headers['accept-encoding']);
    if (!encoding) return payload;

    const compressed =
      encoding === 'br'
        ? await compressBrotli(rawBuffer, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          })
        : await compressGzip(rawBuffer, { level: 6 });

    if (compressed.byteLength >= rawBuffer.byteLength) {
      return payload;
    }

    void reply.header('content-encoding', encoding);
    void reply.header('content-length', compressed.byteLength);
    return compressed;
  });

  app.addHook('onResponse', (request, reply, done) => {
    request.log.debug(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request',
    );
    if (closing) app.server.closeIdleConnections?.();
    done();
  });

  registerMetaRoutes(app, engine);
  registerMediaRoutes(app, engine);
  registerJobRoutes(app, engine);
  const updates = config.extractionNodes.enabled
    ? createExtractionUpdatesService(engine)
    : undefined;
  registerExtractionNodeRoutes(app, engine, updates);
  if (updates) registerExtractionUpdateRoutes(app, engine, updates);
  registerAdminRoutes(app, engine);
  registerLegalRoutes(app, engine);

  return app;
}
