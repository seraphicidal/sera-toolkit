import { SeraError, seraError } from '../errors.js';
import type { ProviderContext } from '../providers/types.js';
import { InFlightCoalescer } from '../util/coalesce.js';
import { hostMatchesAny, parseUserUrl } from './url.js';

export interface RobotsRules {
  readonly groups: readonly { readonly allow: string[]; readonly disallow: string[] }[];
}

export function parseRobots(text: string, userAgent: string): RobotsRules {
  const agent = userAgent.toLowerCase();
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let current: { agents: string[]; allow: string[]; disallow: string[] } | undefined;
  let lastLineWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;

    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === 'user-agent') {
      if (!current || !lastLineWasAgent) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
      }
      if (value) current.agents.push(value.toLowerCase());
      lastLineWasAgent = true;
      continue;
    }
    lastLineWasAgent = false;
    if (!current) continue;
    if (field === 'allow' && value) current.allow.push(value);
    else if (field === 'disallow') current.disallow.push(value);
  }

  const named = groups.filter((g) => g.agents.some((a) => a !== '*' && agent.includes(a)));
  const wildcard = groups.filter((g) => g.agents.includes('*'));
  const applicable = named.length ? named : wildcard;

  return { groups: applicable.map(({ allow, disallow }) => ({ allow, disallow })) };
}

function matches(pattern: string, path: string): number {
  if (pattern === '' || pattern.length > 512) return -1;
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;

  if (!body.includes('*')) {
    const hit = anchored ? path === body : path.startsWith(body);
    return hit ? body.length : -1;
  }

  const parts = body.split('*');
  const first = parts[0]!;
  if (!path.startsWith(first)) return -1;

  let cursor = first.length;
  const last = parts[parts.length - 1]!;
  if (anchored && (!path.endsWith(last) || path.length - last.length < cursor)) {
    return -1;
  }

  const end = anchored ? path.length - last.length : path.length;
  const limit = anchored ? parts.length - 1 : parts.length;
  for (let i = 1; i < limit; i += 1) {
    const part = parts[i]!;
    if (!part) continue;
    const found = path.indexOf(part, cursor);
    if (found < 0 || found + part.length > end) return -1;
    cursor = found + part.length;
  }

  return body.length;
}

export function isAllowed(rules: RobotsRules, path: string): boolean {
  let bestAllow = -1;
  let bestDisallow = -1;

  for (const group of rules.groups) {
    for (const pattern of group.allow) bestAllow = Math.max(bestAllow, matches(pattern, path));
    for (const pattern of group.disallow) {
      if (pattern === '') continue;
      bestDisallow = Math.max(bestDisallow, matches(pattern, path));
    }
  }

  if (bestDisallow < 0) return true;
  return bestAllow >= bestDisallow;
}

export function isPathAllowed(
  robotsText: string,
  path: string,
  userAgent = 'sera-toolkit',
): boolean {
  return isAllowed(parseRobots(robotsText, userAgent), path);
}

const ROBOTS_CACHE_TTL_MS = 15 * 60_000;
const ROBOTS_CACHE_MAX_ORIGINS = 200;
const robotsCacheByConfig = new WeakMap<
  object,
  Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }>
>();
const robotsCoalescerByConfig = new WeakMap<object, InFlightCoalescer<RobotsRules | null>>();

function getRobotsCache(
  config: ProviderContext['config'],
): Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }> {
  let cache = robotsCacheByConfig.get(config);
  if (!cache) {
    cache = new Map();
    robotsCacheByConfig.set(config, cache);
  }
  return cache;
}

function getRobotsCoalescer(
  config: ProviderContext['config'],
): InFlightCoalescer<RobotsRules | null> {
  let coalescer = robotsCoalescerByConfig.get(config);
  if (!coalescer) {
    coalescer = new InFlightCoalescer<RobotsRules | null>();
    robotsCoalescerByConfig.set(config, coalescer);
  }
  return coalescer;
}

function storeRobotsCacheEntry(
  originCache: Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }>,
  origin: string,
  rules: RobotsRules | null,
): void {
  if (originCache.size >= ROBOTS_CACHE_MAX_ORIGINS) {
    const oldest = originCache.keys().next().value;
    if (oldest !== undefined) originCache.delete(oldest);
  }
  originCache.set(origin, { rules, expiresAt: Date.now() + ROBOTS_CACHE_TTL_MS });
}

async function fetchRobotsRules(
  url: URL,
  robotsUrl: URL,
  context: ProviderContext,
  originCache: Map<string, { readonly rules: RobotsRules | null; readonly expiresAt: number }>,
): Promise<RobotsRules | null> {
  const existing = originCache.get(url.origin);
  if (existing && existing.expiresAt > Date.now()) {
    return existing.rules;
  }

  const allowPrivateAddresses = context.config.allowPrivateAddresses;
  let response: { body: string; url: string };
  try {
    response = await context.fetchText(robotsUrl, 512 * 1024, { timeoutMs: 3_000 });
  } catch (error) {
    if (
      error instanceof SeraError &&
      (error.code === 'BLOCKED_ADDRESS' || error.code === 'CANCELLED')
    ) {
      throw error;
    }
    if (context.signal?.aborted) {
      throw seraError('CANCELLED', { cause: error });
    }
    const isMissingStatus =
      (error instanceof SeraError &&
        (error.code === 'MEDIA_UNAVAILABLE' ||
          (error.detail !== undefined && /\b(?:403|404|410)\b/.test(error.detail)))) ||
      (error instanceof Error &&
        !(error instanceof SeraError) &&
        /\b(?:403|404|410)\b/.test(error.message));
    if (isMissingStatus) {
      storeRobotsCacheEntry(originCache, url.origin, null);
    }
    return null;
  }

  if (response.url) {
    const redirected = parseUserUrl(response.url, { allowPrivateAddresses });
    if (hostMatchesAny(redirected.url.hostname, context.config.blockedHosts)) {
      throw seraError('BLOCKED_ADDRESS', {
        detail: `redirect to blocked host ${redirected.url.hostname}`,
      });
    }
  }

  const rules = parseRobots(response.body, 'sera-toolkit');
  storeRobotsCacheEntry(originCache, url.origin, rules);
  return rules;
}

export async function assertRobotsAllows(url: URL, context: ProviderContext): Promise<void> {
  if (context.signal?.aborted) {
    throw seraError('CANCELLED');
  }
  const allowPrivateAddresses = context.config.allowPrivateAddresses;
  parseUserUrl(url.toString(), { allowPrivateAddresses });
  if (hostMatchesAny(url.hostname, context.config.blockedHosts)) {
    throw seraError('BLOCKED_ADDRESS', { detail: `blocked host ${url.hostname}` });
  }
  const robotsUrl = new URL('/robots.txt', url);
  parseUserUrl(robotsUrl.toString(), { allowPrivateAddresses });

  const originCache = getRobotsCache(context.config);
  const now = Date.now();
  const cached = originCache.get(url.origin);
  let rules: RobotsRules | null;
  if (cached && cached.expiresAt > now) {
    rules = cached.rules;
  } else {
    const coalescer = getRobotsCoalescer(context.config);
    let startedByMe = false;
    try {
      rules = await coalescer.run(
        url.origin,
        () => {
          startedByMe = true;
          return fetchRobotsRules(url, robotsUrl, context, originCache);
        },
        context.signal,
      );
    } catch (error) {
      if (context.signal?.aborted) {
        throw error instanceof SeraError && error.code === 'CANCELLED'
          ? error
          : seraError('CANCELLED', { cause: error });
      }
      if (!startedByMe && error instanceof SeraError && error.code === 'CANCELLED') {
        rules = await fetchRobotsRules(url, robotsUrl, context, originCache);
      } else {
        throw error;
      }
    }
  }

  if (!rules) return;

  const targetPath = `${url.pathname}${url.search}`;
  if (!isAllowed(rules, targetPath)) {
    throw seraError('UNSUPPORTED_SOURCE', {
      message: 'This site asks not to be read automatically.',
      hint: 'Try a direct link to the media file instead.',
      detail: `robots.txt disallows ${targetPath}`,
    });
  }
}
