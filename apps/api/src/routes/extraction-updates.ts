import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { contentDispositionValue, seraError, type SeraEngine } from '@sera/engine';
import {
  authenticateExtractionNode,
  authenticateExtractionWorker,
  extractionInternalRateLimit,
  type ExtractionRateLimitOptions,
  type NodeAuthIdentity,
} from '../plugins/extraction-auth.js';
import { ytdlpQuerySchema } from './extraction-updates-helpers.js';
import {
  createExtractionUpdatesService,
  type ExtractionUpdatesOptions,
  type ExtractionUpdatesService,
  type ResolvedUpdateArtifact,
} from './extraction-updates-service.js';

export {
  authenticateExtractionNode,
  authenticateExtractionWorker,
  createExtractionUpdatesService,
  extractionInternalRateLimit,
  type ExtractionRateLimitOptions,
  type ExtractionUpdatesOptions,
  type ExtractionUpdatesService,
  type NodeAuthIdentity,
};

export function registerExtractionUpdateRoutes(
  rootApp: FastifyInstance,
  engine: SeraEngine,
  updates: ExtractionUpdatesService = createExtractionUpdatesService(engine),
): void {
  const { config } = engine;
  if (!config.extractionNodes.enabled) return;

  if (config.nodeEnv !== 'test') {
    updates.refreshInBackground();
    void updates.currentManifestHash().catch(() => undefined);
  }

  void rootApp.register(async (app) => {
    const manifestRateLimit = extractionInternalRateLimit(engine, {
      authenticatedMax: 60,
      scope: 'node',
    });
    const artifactRateLimit = extractionInternalRateLimit(engine, {
      authenticatedMax: 20,
      scope: 'node',
    });

    app.get('/internal/extraction/updates/manifest', manifestRateLimit, async (request, reply) => {
      const auth = authenticateExtractionNode(request, reply, engine);
      if (!auth) return reply;

      const manifest = await updates.getManifest();
      if (!auth.isLegacy) {
        void reply.header('x-sera-node-id', auth.nodeId);
      }
      return reply
        .header('cache-control', 'private, no-store')
        .header('x-sera-manifest-hash', manifest.manifestHash)
        .send(manifest);
    });

    app.route({
      method: ['GET', 'HEAD'],
      url: '/internal/extraction/updates/ytdlp',
      ...artifactRateLimit,
      handler: async (request, reply) => {
        const auth = authenticateExtractionNode(request, reply, engine);
        if (!auth) return reply;

        const query = ytdlpQuerySchema.safeParse(request.query);
        if (!query.success) {
          throw seraError('VALIDATION_ERROR', { detail: 'updates: malformed query' });
        }
        const artifact = await updates.resolveArtifact('ytdlp', query.data.asset);
        return sendArtifact(request, reply, artifact);
      },
    });

    app.route({
      method: ['GET', 'HEAD'],
      url: '/internal/extraction/updates/apk',
      ...artifactRateLimit,
      handler: async (request, reply) => {
        const auth = authenticateExtractionNode(request, reply, engine);
        if (!auth) return reply;

        const artifact = await updates.resolveArtifact('apk');
        return sendArtifact(request, reply, artifact);
      },
    });
  });
}

function sendArtifact(
  request: FastifyRequest,
  reply: FastifyReply,
  artifact: ResolvedUpdateArtifact,
): FastifyReply {
  const etag = `"${artifact.sha256}"`;
  reply
    .header('content-type', artifact.contentType)
    .header('content-disposition', contentDispositionValue(artifact.assetName))
    .header('cache-control', 'private, no-store')
    .header('etag', etag)
    .header('x-sera-sha256', artifact.sha256)
    .header('x-sera-manifest-hash', artifact.manifestHash);

  const ifNoneMatch = request.headers['if-none-match'];
  if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === etag) {
    return reply.status(304).send();
  }

  reply.header('content-length', artifact.sizeBytes);
  if (request.method === 'HEAD') {
    return reply.status(200).send();
  }
  return reply.status(200).send(createReadStream(artifact.cachePath));
}
