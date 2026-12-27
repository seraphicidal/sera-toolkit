import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { SERA_VERSION } from '@sera/contracts/types';
import { z } from 'zod';

const bytes = z.coerce.number().int().positive();
const seconds = z.coerce.number().int().positive();
const secondsOrZero = z.coerce.number().int().nonnegative();

const booleanish = z
  .union([z.boolean(), z.string()])
  .transform((v) =>
    typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase()),
  );

export type TrustedEdge = 'none' | 'cloudflare' | 'vercel';

const trustedEdgeValue = z
  .string()
  .optional()
  .transform((v) => {
    const normalized = v?.trim().toLowerCase() ?? '';
    return normalized === '' ? 'none' : normalized;
  })
  .pipe(z.enum(['none', 'cloudflare', 'vercel']));

const optionalBooleanish = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v): boolean | undefined => {
    if (v === undefined) return undefined;
    if (typeof v === 'boolean') return v;
    const trimmed = v.trim().toLowerCase();
    if (!trimmed) return undefined;
    return ['1', 'true', 'yes', 'on'].includes(trimmed);
  });

const optionalNodeRole = z
  .string()
  .optional()
  .transform((v): string | undefined => {
    const normalized = v?.trim().toLowerCase() ?? '';
    return normalized === '' ? undefined : normalized;
  })
  .pipe(z.enum(['primary', 'backup']).optional());

const optionalNodePriority = z
  .union([z.number(), z.string()])
  .optional()
  .transform((v): number | undefined => {
    if (v === undefined) return undefined;
    if (typeof v === 'number') return v;
    const trimmed = v.trim();
    if (trimmed === '') return undefined;
    return Number(trimmed);
  })
  .pipe(z.number().int().min(-1000).max(1000).optional());

const trustProxyValue = z
  .union([z.boolean(), z.number(), z.string()])
  .default(false)
  .transform((v): boolean | number | string | string[] => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : false;
    const trimmed = v.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (['true', 'yes', 'on'].includes(lower)) return true;
    if (['false', 'no', 'off'].includes(lower)) return false;
    if (/^\d+$/.test(trimmed)) {
      const count = Number(trimmed);
      return count > 0 ? count : false;
    }
    const list = trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0) return false;
    return list.length === 1 ? list[0]! : list;
  });

const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),

  SERA_HOST: z.string().default('0.0.0.0'),
  SERA_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  SERA_CORS_ORIGINS: csv,

  SERA_SECRET: z.string().default(''),

  SERA_DATA_DIR: z.string().default(''),
  SERA_RETENTION_SECONDS: seconds.default(1800),
  SERA_REAP_INTERVAL_SECONDS: seconds.default(120),
  SERA_OPTION_TTL_SECONDS: seconds.default(3600),

  SERA_MAX_FILESIZE_BYTES: bytes.default(4 * 1024 * 1024 * 1024),
  SERA_MAX_DURATION_SECONDS: seconds.default(4 * 60 * 60),
  SERA_MAX_ITEMS_PER_JOB: z.coerce.number().int().min(1).max(200).default(50),
  SERA_JOB_TIMEOUT_SECONDS: seconds.default(30 * 60),
  SERA_RESOLVE_TIMEOUT_SECONDS: seconds.default(45),

  SERA_RESOLVE_TIMEOUT_YOUTUBE_SECONDS: secondsOrZero.default(60),
  SERA_RESOLVE_TIMEOUT_INSTAGRAM_SECONDS: secondsOrZero.default(30),
  SERA_RESOLVE_TIMEOUT_TWITTER_SECONDS: secondsOrZero.default(25),
  SERA_RESOLVE_TIMEOUT_REDDIT_SECONDS: secondsOrZero.default(25),

  SERA_REDDIT_CLIENT_ID: z.string().default(''),
  SERA_REDDIT_CLIENT_SECRET: z.string().default(''),

  SERA_YOUTUBE_PLAYER_CLIENTS: z.string().default(''),
  SERA_YOUTUBE_POT_PROVIDER_URL: z.string().default(''),

  SERA_INSTAGRAM_SESSION_ID: z.string().default(''),

  SERA_EXTRACTION_NODE_TOKENS: z.string().default(''),
  SERA_EXTRACTION_NODE_TOKEN: z.string().default(''),
  SERA_EXTRACTION_WORKER_TOKEN: z.string().default(''),
  SERA_CANARY_TOKEN: z.string().default(''),
  SERA_ADMIN_TOKEN: z.string().default(''),
  SERA_ALERT_NTFY_TOPIC: z.string().default(''),
  SERA_DOMAIN: z.string().default(''),
  SERA_EXTRACTION_CLAIM_HOLD_SECONDS: seconds.default(25),
  SERA_EXTRACTION_PRIMARY_GRACE_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
  SERA_EXTRACTION_PREFER_NODES: booleanish.default(true),
  SERA_EXTRACTION_NODE_ROLE: optionalNodeRole,
  SERA_NODE_ROLE: optionalNodeRole,
  SERA_NODE_PRIORITY: optionalNodePriority,
  SERA_EXTRACTION_NODE_PROVIDERS: z.string().default(''),
  SERA_NETWORK_CLASS: z.enum(['datacenter', 'residential', 'unknown']).default('unknown'),
  SERA_API_URL: z.string().default(''),

  SERA_EXTRACTION_PROXY_URL: z.string().default(''),
  SERA_EXTRACTION_PROXY_PROVIDERS: z.string().default(''),

  SERA_QUEUE_DRIVER: z.enum(['memory', 'redis']).default('memory'),
  SERA_REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  SERA_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  SERA_ITEM_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(3),
  SERA_FFMPEG_THREADS: z.coerce.number().int().min(1).max(16).default(2),
  SERA_MAX_QUEUE_DEPTH: z.coerce.number().int().min(1).default(200),
  SERA_EMBEDDED_WORKER: booleanish.default(true),

  SERA_RATE_LIMIT_RESOLVE_PER_MINUTE: z.coerce.number().int().min(1).default(20),
  SERA_RATE_LIMIT_JOBS_PER_MINUTE: z.coerce.number().int().min(1).default(10),
  SERA_RATE_LIMIT_THUMB_PER_MINUTE: z.coerce.number().int().min(1).optional(),
  SERA_MAX_CONCURRENT_JOBS_PER_CLIENT: z.coerce.number().int().min(1).default(3),
  SERA_TRUST_PROXY: trustProxyValue,
  SERA_TRUSTED_EDGE: trustedEdgeValue,

  SERA_YTDLP_PATH: z.string().default(''),
  SERA_YTDLP_CONCURRENT_FRAGMENTS: z.coerce
    .number()
    .int()
    .default(8)
    .transform((v) => Math.max(1, Math.min(16, v))),
  SERA_FFMPEG_PATH: z.string().default(''),
  SERA_FFPROBE_PATH: z.string().default(''),

  SERA_BROWSER_SNIFF: optionalBooleanish,
  SERA_BROWSER_PATH: z.string().default(''),
  SERA_BROWSER_TIMEOUT_SECONDS: z.coerce.number().int().min(3).max(60).default(15),
  SERA_BROWSER_MAX_CONCURRENT: z.coerce.number().int().min(1).max(8).default(2),
  SERA_BROWSER_NO_SANDBOX: booleanish.default(false),

  SERA_EXTRA_ALLOWED_HOSTS: csv,
  SERA_BLOCKED_HOSTS: csv,
  SERA_ENABLED_PROVIDERS: csv,
  SERA_DISABLED_PROVIDERS: csv,
  SERA_ALLOW_PRIVATE_ADDRESSES: booleanish.default(false),
});

export type RawEnv = z.infer<typeof envSchema>;

export interface EngineConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly isProduction: boolean;
  readonly logLevel: RawEnv['LOG_LEVEL'];
  readonly version: string;

  readonly host: string;
  readonly port: number;
  readonly corsOrigins: readonly string[];

  readonly secret: Buffer;

  readonly dataDir: string;
  readonly retentionSeconds: number;
  readonly reapIntervalSeconds: number;
  readonly optionTtlSeconds: number;

  readonly maxFilesizeBytes: number;
  readonly maxDurationSeconds: number;
  readonly maxItemsPerJob: number;
  readonly jobTimeoutSeconds: number;
  readonly resolveTimeoutSeconds: number;

  readonly resolveTimeoutMsFor: (providerId: string) => number;

  readonly reddit: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly configured: boolean;
  };

  readonly canaryToken: string;

  readonly adminToken: string;

  readonly alertNtfyTopic: string;
  readonly domain: string;

  readonly extractionNodes: {
    readonly token: string;
    readonly tokens: ReadonlyMap<string, string>;
    readonly workerToken: string;
    readonly enabled: boolean;
    readonly claimHoldMs: number;
    readonly primaryGraceMs: number;
    readonly preferNodes: boolean;
    readonly legacyTokenUsed: boolean;
  };

  readonly networkClass: 'datacenter' | 'residential' | 'unknown';

  proxyFor(providerId: string): string | undefined;

  readonly apiUrl: string;

  readonly instagram: {
    readonly sessionId: string;
    readonly configured: boolean;
  };

  readonly youtube: {
    readonly playerClients: string;
    readonly potProviderUrl: string;
  };

  readonly queueDriver: 'memory' | 'redis';
  readonly redisUrl: string;
  readonly workerConcurrency: number;
  readonly itemConcurrency: number;
  readonly ffmpegThreads: number;
  readonly maxQueueDepth: number;
  readonly embeddedWorker: boolean;

  readonly rateLimitResolvePerMinute: number;
  readonly rateLimitJobsPerMinute: number;
  readonly rateLimitThumbnailsPerMinute: number;
  readonly maxConcurrentJobsPerClient: number;
  readonly trustProxy: boolean | number | string | string[];
  readonly trustedEdge: TrustedEdge;

  readonly ytdlpPath: string;
  readonly ytdlpConcurrentFragments: number;
  readonly ffmpegPath: string;
  readonly ffprobePath: string;

  readonly browserSniff: {
    readonly enabled: boolean;
    readonly executablePath: string;
    readonly timeoutSeconds: number;
    readonly timeoutMs: number;
    readonly maxConcurrent: number;
    readonly noSandbox: boolean;
  };

  readonly extraAllowedHosts: readonly string[];
  readonly blockedHosts: readonly string[];
  readonly enabledProviders: readonly string[];
  readonly disabledProviders: readonly string[];
  readonly allowPrivateAddresses: boolean;
}

export const VERSION = SERA_VERSION;

function bundledToolPath(name: string): string | undefined {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  let dir = import.meta.dirname;
  for (let i = 0; i < 6; i += 1) {
    const candidate = join(dir, '.tools', exe);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function onPath(name: string): string | undefined {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function locateTool(name: string, override: string): string {
  if (override) return override;
  return bundledToolPath(name) ?? onPath(name) ?? name;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new ConfigError(`Invalid environment configuration:\n${issues}`);
  }
  const e = parsed.data;
  const isProduction = e.NODE_ENV === 'production';

  if (isProduction && e.SERA_SECRET.trim().length < 32) {
    throw new ConfigError(
      'SERA_SECRET must be set to at least 32 characters in production. Generate one with:\n' +
        "  node -e \"console.log(require('node:crypto').randomBytes(32).toString('hex'))\"",
    );
  }
  if (isProduction && e.SERA_ALLOW_PRIVATE_ADDRESSES) {
    throw new ConfigError(
      'SERA_ALLOW_PRIVATE_ADDRESSES cannot be enabled in production: it disables SSRF protection.',
    );
  }

  const secret = e.SERA_SECRET
    ? createHash('sha256').update(e.SERA_SECRET).digest()
    : randomBytes(32);

  const dataDir = e.SERA_DATA_DIR
    ? resolve(e.SERA_DATA_DIR)
    : resolve(process.cwd(), '.data', 'workspaces');

  const nodeTokens = new Map<string, string>();
  const rawNodeTokens = e.SERA_EXTRACTION_NODE_TOKENS.trim();
  if (rawNodeTokens) {
    for (const pair of rawNodeTokens.split(',')) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const colon = trimmed.indexOf(':');
      if (colon > 0) {
        const id = trimmed.slice(0, colon).trim();
        const tok = trimmed.slice(colon + 1).trim();
        if (id && tok) nodeTokens.set(id, tok);
      }
    }
  }

  const legacyToken = e.SERA_EXTRACTION_NODE_TOKEN.trim();
  const legacyTokenUsed = nodeTokens.size === 0 && Boolean(legacyToken);
  const workerToken = e.SERA_EXTRACTION_WORKER_TOKEN.trim();
  const nodesEnabled = nodeTokens.size > 0 || legacyToken.length > 0;

  const extractionProxy = e.SERA_EXTRACTION_PROXY_URL.trim();
  const extractionProxyProviders = new Set(
    e.SERA_EXTRACTION_PROXY_PROVIDERS.split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );

  return {
    nodeEnv: e.NODE_ENV,
    isProduction,
    logLevel: e.LOG_LEVEL,
    version: VERSION,

    host: e.SERA_HOST,
    port: e.SERA_PORT,
    corsOrigins: e.SERA_CORS_ORIGINS,

    secret,

    dataDir,
    retentionSeconds: e.SERA_RETENTION_SECONDS,
    reapIntervalSeconds: e.SERA_REAP_INTERVAL_SECONDS,
    optionTtlSeconds: e.SERA_OPTION_TTL_SECONDS,

    maxFilesizeBytes: e.SERA_MAX_FILESIZE_BYTES,
    maxDurationSeconds: e.SERA_MAX_DURATION_SECONDS,
    maxItemsPerJob: e.SERA_MAX_ITEMS_PER_JOB,
    jobTimeoutSeconds: e.SERA_JOB_TIMEOUT_SECONDS,
    resolveTimeoutSeconds: e.SERA_RESOLVE_TIMEOUT_SECONDS,

    resolveTimeoutMsFor: (providerId: string) => {
      const perProvider: Record<string, number> = {
        youtube: e.SERA_RESOLVE_TIMEOUT_YOUTUBE_SECONDS,
        instagram: e.SERA_RESOLVE_TIMEOUT_INSTAGRAM_SECONDS,
        twitter: e.SERA_RESOLVE_TIMEOUT_TWITTER_SECONDS,
        reddit: e.SERA_RESOLVE_TIMEOUT_REDDIT_SECONDS,
      };
      const seconds = perProvider[providerId] ?? 0;
      return (seconds > 0 ? seconds : e.SERA_RESOLVE_TIMEOUT_SECONDS) * 1000;
    },

    reddit: {
      clientId: e.SERA_REDDIT_CLIENT_ID,
      clientSecret: e.SERA_REDDIT_CLIENT_SECRET,
      configured: Boolean(e.SERA_REDDIT_CLIENT_ID && e.SERA_REDDIT_CLIENT_SECRET),
    },

    canaryToken: e.SERA_CANARY_TOKEN,
    adminToken: e.SERA_ADMIN_TOKEN,
    alertNtfyTopic: e.SERA_ALERT_NTFY_TOPIC.trim(),
    domain: e.SERA_DOMAIN.trim(),

    extractionNodes: {
      token: legacyTokenUsed ? legacyToken : (nodeTokens.values().next().value ?? ''),
      tokens: nodeTokens,
      workerToken,
      enabled: nodesEnabled,
      claimHoldMs: e.SERA_EXTRACTION_CLAIM_HOLD_SECONDS * 1000,
      primaryGraceMs: e.SERA_EXTRACTION_PRIMARY_GRACE_MS,
      preferNodes: e.SERA_EXTRACTION_PREFER_NODES,
      legacyTokenUsed,
    },

    networkClass: e.SERA_NETWORK_CLASS,

    proxyFor(providerId: string): string | undefined {
      if (!extractionProxy) return undefined;
      if (extractionProxyProviders.size === 0) return extractionProxy;
      return extractionProxyProviders.has(providerId.trim().toLowerCase())
        ? extractionProxy
        : undefined;
    },
    apiUrl: e.SERA_API_URL.replace(/\/+$/, ''),

    instagram: {
      sessionId: e.SERA_INSTAGRAM_SESSION_ID,
      configured: e.SERA_INSTAGRAM_SESSION_ID.length > 0,
    },

    youtube: {
      playerClients: e.SERA_YOUTUBE_PLAYER_CLIENTS.trim(),
      potProviderUrl: e.SERA_YOUTUBE_POT_PROVIDER_URL.replace(/\/+$/, ''),
    },

    queueDriver: e.SERA_QUEUE_DRIVER,
    redisUrl: e.SERA_REDIS_URL,
    workerConcurrency: e.SERA_WORKER_CONCURRENCY,
    itemConcurrency: e.SERA_ITEM_CONCURRENCY,
    ffmpegThreads: e.SERA_FFMPEG_THREADS,
    maxQueueDepth: e.SERA_MAX_QUEUE_DEPTH,
    embeddedWorker: e.SERA_QUEUE_DRIVER === 'memory' ? true : e.SERA_EMBEDDED_WORKER,

    rateLimitResolvePerMinute: e.SERA_RATE_LIMIT_RESOLVE_PER_MINUTE,
    rateLimitJobsPerMinute: e.SERA_RATE_LIMIT_JOBS_PER_MINUTE,
    rateLimitThumbnailsPerMinute:
      e.SERA_RATE_LIMIT_THUMB_PER_MINUTE ??
      Math.max(300, e.SERA_RATE_LIMIT_RESOLVE_PER_MINUTE * (e.SERA_MAX_ITEMS_PER_JOB + 1)),
    maxConcurrentJobsPerClient: e.SERA_MAX_CONCURRENT_JOBS_PER_CLIENT,
    trustProxy: e.SERA_TRUST_PROXY,
    trustedEdge: e.SERA_TRUSTED_EDGE,

    ytdlpPath: locateTool('yt-dlp', e.SERA_YTDLP_PATH),
    ytdlpConcurrentFragments: e.SERA_YTDLP_CONCURRENT_FRAGMENTS,
    ffmpegPath: locateTool('ffmpeg', e.SERA_FFMPEG_PATH),
    ffprobePath: locateTool('ffprobe', e.SERA_FFPROBE_PATH),

    browserSniff: {
      enabled: e.SERA_BROWSER_SNIFF ?? false,
      executablePath: e.SERA_BROWSER_PATH.trim(),
      timeoutSeconds: e.SERA_BROWSER_TIMEOUT_SECONDS,
      timeoutMs: e.SERA_BROWSER_TIMEOUT_SECONDS * 1000,
      maxConcurrent: e.SERA_BROWSER_MAX_CONCURRENT,
      noSandbox: e.SERA_BROWSER_NO_SANDBOX,
    },

    extraAllowedHosts: e.SERA_EXTRA_ALLOWED_HOSTS,
    blockedHosts: e.SERA_BLOCKED_HOSTS,
    enabledProviders: e.SERA_ENABLED_PROVIDERS,
    disabledProviders: e.SERA_DISABLED_PROVIDERS,
    allowPrivateAddresses: e.SERA_ALLOW_PRIVATE_ADDRESSES,
  };
}
