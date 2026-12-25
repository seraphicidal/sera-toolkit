import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { TaskRequester } from '@sera/contracts/types';
import {
  cleanClientIp,
  isIpLiteral,
  normalizeCountryCode,
  type EngineConfig,
  type GeoHint,
  type GeoPlace,
  type SeraEngine,
} from '@sera/engine';

export type TrustedEdge = EngineConfig['trustedEdge'];

declare module 'fastify' {
  interface FastifyRequest {
    clientKey: string;
    clientKeys: readonly [string, string];
    clientIp: string;
    clientGeoHint?: GeoHint;
    canary: boolean;
  }
}

export function matchesToken(presented: unknown, configured: string): boolean {
  if (!configured || typeof presented !== 'string' || !presented) return false;
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(configured).digest();
  return timingSafeEqual(a, b);
}

export function isCanaryToken(presented: unknown, configured: string): boolean {
  return matchesToken(presented, configured);
}

export function abuseGuardFor(engine: SeraEngine, request: FastifyRequest) {
  const { abuse } = engine;
  const key = request.clientKey;
  if (request.canary) {
    return {
      assertAllowed: () => undefined,
      recordSuccess: () => undefined,
      recordFailure: () => undefined,
    };
  }
  return {
    assertAllowed: () => abuse.assertAllowed(key),
    recordSuccess: () => abuse.recordSuccess(key),
    recordFailure: (code?: Parameters<typeof abuse.recordFailure>[1]) =>
      abuse.recordFailure(key, code),
  };
}

export function normalizeClientAddress(raw: string): string {
  let address = raw.trim();
  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1);
  }
  const zoneIndex = address.indexOf('%');
  if (zoneIndex !== -1) {
    address = address.slice(0, zoneIndex);
  }

  const ipv4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (ipv4Mapped) {
    return ipv4Mapped[1]!;
  }

  if (!address.includes(':')) {
    return address;
  }

  let normalized = address;
  const lastColon = normalized.lastIndexOf(':');
  const tail = lastColon !== -1 ? normalized.slice(lastColon + 1) : '';
  if (tail.includes('.')) {
    const octets = tail.split('.').map((o) => (/^\d+$/.test(o) ? parseInt(o, 10) : NaN));
    if (octets.length === 4 && octets.every((o) => !Number.isNaN(o) && o >= 0 && o <= 255)) {
      const hex1 = (((octets[0]! << 8) | octets[1]!) >>> 0).toString(16);
      const hex2 = (((octets[2]! << 8) | octets[3]!) >>> 0).toString(16);
      normalized = `${normalized.slice(0, lastColon + 1)}${hex1}:${hex2}`;
    }
  }

  const doubleColon = normalized.indexOf('::');
  let parts: string[];
  if (doubleColon !== -1) {
    const leftStr = normalized.slice(0, doubleColon);
    const rightStr = normalized.slice(doubleColon + 2);
    const left = leftStr ? leftStr.split(':') : [];
    const right = rightStr ? rightStr.split(':') : [];
    const missing = Math.max(0, 8 - (left.length + right.length));
    const middle: string[] = [];
    for (let i = 0; i < missing; i += 1) middle.push('0');
    parts = [...left, ...middle, ...right];
  } else {
    parts = normalized.split(':');
  }

  const first4 = parts.slice(0, 4).map((p) => {
    const num = parseInt(p || '0', 16);
    return isNaN(num) ? '0' : num.toString(16);
  });
  if (
    parts.length === 8 &&
    parts.slice(0, 5).every((p) => parseInt(p || '0', 16) === 0) &&
    parseInt(parts[5] ?? '0', 16) === 0xffff
  ) {
    const w6 = parseInt(parts[6] ?? '0', 16);
    const w7 = parseInt(parts[7] ?? '0', 16);
    if (!Number.isNaN(w6) && !Number.isNaN(w7)) {
      return `${(w6 >>> 8) & 0xff}.${w6 & 0xff}.${(w7 >>> 8) & 0xff}.${w7 & 0xff}`;
    }
  }
  while (first4.length < 4) first4.push('0');
  return `${first4.join(':')}::/64`;
}

export function computeClientKey(
  address: string,
  secret: string | Buffer,
  now = Date.now(),
  rotationIntervalMs = 24 * 60 * 60_000,
): string {
  const epoch = Math.floor(now / rotationIntervalMs);
  return createHmac('sha256', secret)
    .update(`${address}:${epoch}`)
    .digest('base64url')
    .slice(0, 22);
}

export function computeClientKeys(
  address: string,
  secret: string | Buffer,
  now = Date.now(),
  rotationIntervalMs = 24 * 60 * 60_000,
): readonly [string, string] {
  return [
    computeClientKey(address, secret, now, rotationIntervalMs),
    computeClientKey(address, secret, Math.max(0, now - rotationIntervalMs), rotationIntervalMs),
  ];
}

function firstHeaderValue(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function decodeHeaderLocation(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw).trim() || undefined;
  } catch {
    return raw.trim() || undefined;
  }
}

export function extractClientIp(
  request: FastifyRequest,
  trustProxy: boolean,
  trustedEdge: TrustedEdge = 'none',
): string {
  if (trustProxy && trustedEdge === 'cloudflare') {
    const cfIp = firstHeaderValue(request.headers['cf-connecting-ip']);
    if (cfIp) {
      const cleaned = cleanClientIp(cfIp);
      if (cleaned && isIpLiteral(cleaned)) return cleaned;
    }
  }
  return cleanClientIp(request.ip) || 'unknown';
}

export function extractClientGeoHint(
  request: FastifyRequest,
  trustProxy: boolean,
  trustedEdge: TrustedEdge = 'none',
): GeoHint | undefined {
  if (!trustProxy) return undefined;
  switch (trustedEdge) {
    case 'none':
      return undefined;
    case 'cloudflare': {
      const city = decodeHeaderLocation(firstHeaderValue(request.headers['cf-ipcity']));
      const region =
        decodeHeaderLocation(firstHeaderValue(request.headers['cf-region'])) ??
        decodeHeaderLocation(firstHeaderValue(request.headers['cf-region-code']));
      const countryCode = normalizeCountryCode(firstHeaderValue(request.headers['cf-ipcountry']));
      if (!city && !region && !countryCode) return undefined;
      return {
        ...(city ? { city } : {}),
        ...(region ? { region } : {}),
        ...(countryCode ? { countryCode } : {}),
        trusted: true,
      };
    }
    case 'vercel': {
      const city = decodeHeaderLocation(firstHeaderValue(request.headers['x-vercel-ip-city']));
      const region = decodeHeaderLocation(
        firstHeaderValue(request.headers['x-vercel-ip-country-region']),
      );
      const countryCode = normalizeCountryCode(
        firstHeaderValue(request.headers['x-vercel-ip-country']),
      );
      if (!city && !region && !countryCode) return undefined;
      return {
        ...(city ? { city } : {}),
        ...(region ? { region } : {}),
        ...(countryCode ? { countryCode } : {}),
        trusted: true,
      };
    }
  }
}

export function toTaskRequester(ip: string, geo?: GeoPlace): TaskRequester {
  return {
    ip: cleanClientIp(ip) || 'unknown',
    ...(geo ? { place: geo.place } : {}),
    ...(geo?.countryCode ? { countryCode: geo.countryCode } : {}),
  };
}

export function requesterSnapshotFor(engine: SeraEngine, request: FastifyRequest): TaskRequester {
  const ip = request.clientIp || cleanClientIp(request.ip) || 'unknown';
  const geo = engine.geoIp.peek(ip, request.clientGeoHint);
  return toTaskRequester(ip, geo);
}

export async function resolveRequesterWithBudget(
  engine: SeraEngine,
  request: FastifyRequest,
  budgetMs = 150,
): Promise<{
  readonly initial: TaskRequester;
  readonly geoPromise: Promise<GeoPlace | undefined>;
}> {
  const ip = request.clientIp || cleanClientIp(request.ip) || 'unknown';
  const cached = engine.geoIp.peek(ip, request.clientGeoHint);
  if (cached && (!request.clientGeoHint?.countryCode || cached.place.includes(','))) {
    return {
      initial: toTaskRequester(ip, cached),
      geoPromise: Promise.resolve(cached),
    };
  }
  const geoPromise = engine.geoIp.resolve(ip, request.clientGeoHint);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fast = await Promise.race([
    geoPromise,
    new Promise<GeoPlace | undefined>((resolve) => {
      timer = setTimeout(() => resolve(cached), budgetMs);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  return {
    initial: toTaskRequester(ip, fast ?? cached),
    geoPromise,
  };
}

export const clientKeyPlugin = fp(function clientKeyPlugin(
  app: FastifyInstance,
  options: { engine: SeraEngine },
  done: (error?: Error) => void,
) {
  const { config } = options.engine;
  const trustProxy = Boolean(config.trustProxy);
  const trustedEdge = config.trustedEdge;

  app.decorateRequest('clientKey', '');
  app.decorateRequest('clientKeys', undefined as unknown as readonly [string, string]);
  app.decorateRequest('clientIp', '');
  app.decorateRequest('clientGeoHint', undefined);
  app.decorateRequest('canary', false);
  app.addHook('onRequest', (request, _reply, next) => {
    request.canary = isCanaryToken(request.headers['x-sera-canary'], config.canaryToken);
    const clientIp = extractClientIp(request, trustProxy, trustedEdge);
    request.clientIp = clientIp;
    request.clientGeoHint = extractClientGeoHint(request, trustProxy, trustedEdge);
    const address = normalizeClientAddress(clientIp);
    const keys = computeClientKeys(address, config.secret);
    request.clientKey = keys[0];
    request.clientKeys = keys;
    next();
  });

  done();
});
