import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SeraEngine } from '@sera/engine';

export interface NodeAuthIdentity {
  readonly nodeId: string;
  readonly isLegacy?: boolean;
}

interface IndexedExtractionTokens {
  readonly nodes: readonly { readonly nodeId: string; readonly digest: Buffer }[];
  readonly legacyDigest?: Buffer;
  readonly workerDigest?: Buffer;
}

interface ResolvedInternalAuth {
  readonly node?: NodeAuthIdentity;
  readonly worker: boolean;
}

const tokenIndexCache = new WeakMap<
  SeraEngine['config']['extractionNodes'],
  IndexedExtractionTokens
>();
const requestAuthCache = new WeakMap<FastifyRequest, ResolvedInternalAuth>();

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function getTokenIndex(
  extractionNodes: SeraEngine['config']['extractionNodes'],
): IndexedExtractionTokens {
  const cached = tokenIndexCache.get(extractionNodes);
  if (cached) return cached;
  const nodes: { readonly nodeId: string; readonly digest: Buffer }[] = [];
  for (const [nodeId, token] of extractionNodes.tokens) {
    if (token) nodes.push({ nodeId, digest: sha256Buffer(token) });
  }
  const indexed: IndexedExtractionTokens = {
    nodes,
    ...(extractionNodes.legacyTokenUsed && extractionNodes.token
      ? { legacyDigest: sha256Buffer(extractionNodes.token) }
      : {}),
    ...(extractionNodes.workerToken
      ? { workerDigest: sha256Buffer(extractionNodes.workerToken) }
      : {}),
  };
  tokenIndexCache.set(extractionNodes, indexed);
  return indexed;
}

function resolveInternalAuth(request: FastifyRequest, engine: SeraEngine): ResolvedInternalAuth {
  const cached = requestAuthCache.get(request);
  if (cached) return cached;
  const header = request.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!presented) {
    const empty: ResolvedInternalAuth = { worker: false };
    requestAuthCache.set(request, empty);
    return empty;
  }
  const presentedDigest = sha256Buffer(presented);
  const index = getTokenIndex(engine.config.extractionNodes);
  let node: NodeAuthIdentity | undefined;
  for (const entry of index.nodes) {
    if (timingSafeEqual(presentedDigest, entry.digest)) {
      node = { nodeId: entry.nodeId };
    }
  }
  if (!node && index.legacyDigest && timingSafeEqual(presentedDigest, index.legacyDigest)) {
    node = { nodeId: 'legacy', isLegacy: true };
  }
  let worker = false;
  if (index.workerDigest && timingSafeEqual(presentedDigest, index.workerDigest)) {
    worker = true;
  } else if (
    !engine.config.isProduction &&
    !index.workerDigest &&
    index.legacyDigest &&
    timingSafeEqual(presentedDigest, index.legacyDigest)
  ) {
    worker = true;
  }
  const resolved: ResolvedInternalAuth = { ...(node ? { node } : {}), worker };
  requestAuthCache.set(request, resolved);
  return resolved;
}

export function authenticateExtractionNode(
  request: FastifyRequest,
  reply: FastifyReply,
  engine: SeraEngine,
): NodeAuthIdentity | undefined {
  const auth = resolveInternalAuth(request, engine);
  if (auth.node) return auth.node;
  void reply
    .status(401)
    .send({ error: { code: 'NOT_FOUND', message: 'Not found.', retryable: false } });
  return undefined;
}

export function authenticateExtractionWorker(
  request: FastifyRequest,
  reply: FastifyReply,
  engine: SeraEngine,
): boolean {
  if (resolveInternalAuth(request, engine).worker) return true;
  void reply
    .status(401)
    .send({ error: { code: 'NOT_FOUND', message: 'Not found.', retryable: false } });
  return false;
}

export interface ExtractionRateLimitOptions {
  readonly authenticatedMax?: number;
  readonly unauthenticatedMax?: number;
  readonly scope?: 'node' | 'worker' | 'any';
}

export function extractionInternalRateLimit(
  engine: SeraEngine,
  options: ExtractionRateLimitOptions = {},
) {
  const authenticatedMax = options.authenticatedMax ?? 600;
  const unauthenticatedMax = options.unauthenticatedMax ?? 30;
  const scope = options.scope ?? 'any';
  return {
    config: {
      rateLimit: {
        timeWindow: '1 minute',
        keyGenerator: (request: FastifyRequest) => {
          const auth = resolveInternalAuth(request, engine);
          if ((scope === 'node' || scope === 'any') && auth.node) {
            return `node:${auth.node.nodeId}`;
          }
          if ((scope === 'worker' || scope === 'any') && auth.worker) {
            return `worker:${request.clientKey}`;
          }
          return `unauth:${request.clientKey}`;
        },
        max: (request: FastifyRequest) => {
          const auth = resolveInternalAuth(request, engine);
          if ((scope === 'node' || scope === 'any') && auth.node) {
            return authenticatedMax;
          }
          if ((scope === 'worker' || scope === 'any') && auth.worker) {
            return authenticatedMax;
          }
          return unauthenticatedMax;
        },
      },
    },
  };
}
