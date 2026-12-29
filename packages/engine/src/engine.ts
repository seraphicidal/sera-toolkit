import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  HealthCheck,
  HealthReport,
  NodeAvailability,
  ServiceInfo,
} from '@sera/contracts/types';
import type { Dispatcher } from 'undici';
import { ConfigError, loadConfig, VERSION, type EngineConfig } from './config.js';
import { ffmpegVersion } from './convert/ffmpeg.js';
import type { BrowserLauncher } from './extract/browser.js';
import {
  ExtractionNodeRegistry,
  isWildcardProviders,
  remoteBackends,
  sessionBackend,
  type RemoteExtraction,
} from './extract/remote.js';
import { RemoteOverHttp } from './extract/remote-http.js';
import { version as ytdlpVersion } from './extract/ytdlp.js';
import { JobService } from './jobs/service.js';
import { createLogger, type Logger } from './logging.js';
import { normalizeForProvider, ProviderRegistry } from './providers/index.js';
import type { MediaHostPolicy } from './providers/instagram-media.js';
import { MemoryJobBackend } from './queue/memory.js';
import type { JobBackend, WorkerHandle } from './queue/types.js';
import { MediaResolver, type ResolverDependencies } from './resolver.js';
import { AbuseGuard } from './security/abuse.js';
import { Denylist } from './security/denylist.js';
import { GeoIpResolver } from './activity/geoip.js';
import { MemoryTaskActivityStore, type TaskActivityStore } from './activity/tracker.js';
import { MemoryUsageCounter, type UsageCounter } from './usage/counts.js';
import { WorkspaceManager } from './storage/workspace.js';

export interface EngineOptions {
  readonly config?: EngineConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
  readonly backend?: JobBackend;
  readonly dispatcher?: Dispatcher;
  readonly probe?: ResolverDependencies['probe'];
  readonly importHosts?: MediaHostPolicy;
  readonly usage?: UsageCounter;
  readonly activity?: TaskActivityStore;
  readonly geoIp?: GeoIpResolver;
  readonly denylist?: Denylist;
  readonly browserLauncher?: BrowserLauncher;
}

export class SeraEngine {
  readonly config: EngineConfig;
  readonly logger: Logger;
  readonly registry: ProviderRegistry;
  readonly extractionNodes: ExtractionNodeRegistry;
  readonly resolver: MediaResolver;
  readonly workspaces: WorkspaceManager;
  readonly backend: JobBackend;
  readonly jobs: JobService;
  readonly usage: UsageCounter;
  readonly activity: TaskActivityStore;
  readonly geoIp: GeoIpResolver;
  readonly denylist: Denylist;
  readonly abuse = new AbuseGuard();

  private readonly startedAt = Date.now();
  private stopReaper: (() => void) | undefined;
  private worker: WorkerHandle | undefined;
  private remote: RemoteExtraction | undefined;

  private constructor(parts: {
    config: EngineConfig;
    logger: Logger;
    registry: ProviderRegistry;
    extractionNodes: ExtractionNodeRegistry;
    resolver: MediaResolver;
    workspaces: WorkspaceManager;
    backend: JobBackend;
    jobs: JobService;
    usage: UsageCounter;
    activity: TaskActivityStore;
    geoIp: GeoIpResolver;
    denylist: Denylist;
    remote?: RemoteExtraction;
  }) {
    this.config = parts.config;
    this.logger = parts.logger;
    this.registry = parts.registry;
    this.extractionNodes = parts.extractionNodes;
    this.resolver = parts.resolver;
    this.workspaces = parts.workspaces;
    this.backend = parts.backend;
    this.jobs = parts.jobs;
    this.usage = parts.usage;
    this.activity = parts.activity;
    this.geoIp = parts.geoIp;
    this.denylist = parts.denylist;
    this.remote = parts.remote;
  }

  static async create(options: EngineOptions = {}): Promise<SeraEngine> {
    const config = options.config ?? loadConfig(options.env);
    const logger =
      options.logger ??
      createLogger({
        level: config.logLevel,
        pretty: !config.isProduction,
        name: 'sera',
      });

    if (config.extractionNodes.legacyTokenUsed) {
      logger.warn(
        'SERA_EXTRACTION_NODE_TOKEN is deprecated; configure per-node tokens in SERA_EXTRACTION_NODE_TOKENS instead',
      );
    }

    await mkdir(config.dataDir, { recursive: true });

    const registry = new ProviderRegistry(undefined, config);
    const denylist =
      options.denylist ??
      new Denylist({
        staticHosts: config.blockedHosts,
        filePath: config.dataDir ? join(config.dataDir, 'denylist.json') : undefined,
        canonicalizeUrl: (url) => {
          const provider = registry.detect(url);
          return provider ? normalizeForProvider(provider, url) : url;
        },
      });
    await denylist.reload();

    const extractionNodes = new ExtractionNodeRegistry(
      logger,
      undefined,
      config.jobTimeoutSeconds * 1000,
      undefined,
      undefined,
      config.extractionNodes.primaryGraceMs,
    );

    let remote: RemoteExtraction = extractionNodes;
    if (config.extractionNodes.enabled && config.apiUrl) {
      const remoteToken =
        config.extractionNodes.workerToken ||
        (!config.isProduction && config.extractionNodes.legacyTokenUsed
          ? config.extractionNodes.token
          : '');
      if (config.isProduction && !config.extractionNodes.workerToken) {
        throw new ConfigError(
          'SERA_EXTRACTION_WORKER_TOKEN must be set when SERA_API_URL is configured with extraction nodes in production.',
        );
      }
      if (remoteToken) {
        const httpRemote = new RemoteOverHttp(config.apiUrl, remoteToken, logger);
        await httpRemote.waitForInitialRefresh();
        remote = httpRemote;
      }
    }
    const resolver = new MediaResolver({
      config,
      logger,
      registry,
      denylist,
      remoteBackends: () => (config.extractionNodes.enabled ? remoteBackends(remote) : []),
      sessionBackend: (feature, providerId) =>
        config.extractionNodes.enabled && remote.hasFeature(feature, providerId)
          ? sessionBackend(remote, feature, providerId)
          : undefined,
      ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      ...(options.probe ? { probe: options.probe } : {}),
      ...(options.importHosts ? { importHosts: options.importHosts } : {}),
      ...(options.browserLauncher ? { browserLauncher: options.browserLauncher } : {}),
    });
    const workspaces = new WorkspaceManager(config.dataDir, config.retentionSeconds, logger);
    const backend = options.backend ?? (await createBackend(config, logger));
    const usage = options.usage ?? (await createUsageCounter(config, logger));
    const activity = options.activity ?? (await createTaskActivityStore(config, logger));
    const geoIp = options.geoIp ?? new GeoIpResolver({ enabled: config.nodeEnv !== 'test' });
    const jobs = new JobService({
      config,
      logger,
      resolver,
      workspaces,
      backend,
      remote,
      usage,
      activity,
    });

    const engine = new SeraEngine({
      config,
      logger,
      registry,
      extractionNodes,
      resolver,
      workspaces,
      backend,
      jobs,
      usage,
      activity,
      geoIp,
      denylist,
      remote,
    });
    engine.stopReaper = workspaces.startReaper(config.reapIntervalSeconds);
    void workspaces.reap().catch(() => undefined);
    void Promise.allSettled([ytdlpVersion(config.ytdlpPath), ffmpegVersion(config.ffmpegPath)]);
    return engine;
  }

  startWorker(concurrency?: number): WorkerHandle {
    this.worker = this.jobs.startWorker(concurrency);
    this.logger.info(
      { driver: this.backend.driver, concurrency: concurrency ?? this.config.workerConcurrency },
      'worker started',
    );
    return this.worker;
  }

  serviceInfo(): ServiceInfo {
    return {
      name: 'SERA.toolkit',
      version: VERSION,
      providers: this.withNodeSessions(this.registry.summarize()),
      limits: {
        maxFilesizeBytes: this.config.maxFilesizeBytes,
        maxDurationSeconds: this.config.maxDurationSeconds,
        maxItemsPerJob: this.config.maxItemsPerJob,
        retentionSeconds: this.config.retentionSeconds,
      },
      nodeAvailability: this.nodeAvailability(),
    };
  }

  private nodeAvailability(): NodeAvailability {
    if (!this.config.extractionNodes.enabled) {
      return {
        enabled: false,
        totalNodes: 0,
        healthyNodes: 0,
        residentialNodes: 0,
        primaryNodes: 0,
        backupNodes: 0,
        features: [],
        providers: [],
      };
    }
    const nodes = (this.remote ?? this.extractionNodes).status();
    const healthy = nodes.filter((node) => node.healthy);
    const features = new Set<string>();
    const providers = new Set<string>();
    let residentialNodes = 0;
    let primaryNodes = 0;
    let backupNodes = 0;
    let hasWildcard = false;
    for (const node of healthy) {
      if (node.networkClass === 'residential') residentialNodes += 1;
      if (node.role === 'backup') {
        backupNodes += 1;
      } else {
        primaryNodes += 1;
      }
      for (const feature of node.features ?? []) features.add(feature);
      if (isWildcardProviders(node.providers)) {
        hasWildcard = true;
      } else {
        for (const provider of node.providers) providers.add(provider);
      }
    }
    return {
      enabled: true,
      totalNodes: nodes.length,
      healthyNodes: healthy.length,
      residentialNodes,
      primaryNodes,
      backupNodes,
      features: [...features].sort(),
      providers: hasWildcard ? ['*'] : [...providers].sort(),
    };
  }

  private withNodeSessions(providers: ServiceInfo['providers']): ServiceInfo['providers'] {
    if (!this.config.extractionNodes.enabled) return providers;
    const remote = this.remote ?? this.extractionNodes;
    return providers.map((summary) => {
      const provider = this.registry.get(summary.id);
      if (!provider?.nodeSession || !remote.hasFeature(provider.nodeSession, summary.id)) {
        return summary;
      }
      const { authRequiredFor: _unlocked, ...capabilities } = {
        ...summary.capabilities,
        ...provider.withNodeSession,
      };
      return { ...summary, capabilities };
    });
  }

  private cachedHealth: { report: HealthReport; expiresAt: number } | undefined;
  private healthInFlight: Promise<HealthReport> | undefined;

  async health(): Promise<HealthReport> {
    const now = Date.now();
    if (this.cachedHealth && now < this.cachedHealth.expiresAt) {
      return this.cachedHealth.report;
    }
    if (this.healthInFlight) return this.healthInFlight;
    this.healthInFlight = this.computeHealth()
      .then((report) => {
        this.cachedHealth = { report, expiresAt: Date.now() + 15_000 };
        return report;
      })
      .finally(() => {
        this.healthInFlight = undefined;
      });
    return this.healthInFlight;
  }

  resetHealthCache(): void {
    this.cachedHealth = undefined;
  }

  private async computeHealth(): Promise<HealthReport> {
    const checks: HealthCheck[] = await Promise.all([
      checkTool('yt-dlp', () => ytdlpVersion(this.config.ytdlpPath)),
      checkTool('ffmpeg', () => ffmpegVersion(this.config.ffmpegPath)),
      checkTool('storage', async () => {
        const usage = await this.workspaces.usage();
        return `${usage.workspaces} workspaces, ${Math.round(usage.bytes / 1048576)} MB`;
      }),
      checkTool('queue', async () => {
        const waiting = await this.backend.waitingCount();
        return `${this.backend.driver}, ${waiting} waiting`;
      }),
    ]);

    if (this.config.extractionNodes.enabled) {
      const nodes = (this.remote ?? this.extractionNodes).status();
      const healthy = nodes.filter((node) => node.healthy);
      checks.push({
        name: 'extraction-nodes',
        status: nodes.length === 0 ? 'error' : healthy.length ? 'ok' : 'error',
        detail: nodes.length
          ? healthy
              .map(
                (node) =>
                  `${node.id} [${node.role ?? 'primary'}/${node.networkClass}] (${node.providers.join(',') || 'any'})`,
              )
              .join(', ') || 'all nodes are stale'
          : 'none connected',
      });
    }

    const failed = checks.filter((check) => check.status === 'error').length;
    return {
      status: failed === 0 ? 'ok' : failed === checks.length ? 'error' : 'degraded',
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      checks,
    };
  }

  async close(): Promise<void> {
    this.stopReaper?.();
    await this.worker?.close().catch(() => undefined);
    await this.backend.close().catch(() => undefined);
    await this.usage.close().catch(() => undefined);
    await this.activity.close().catch(() => undefined);
    await this.resolver.close().catch(() => undefined);
    await this.registry.close().catch(() => undefined);
    await this.denylist.flush().catch(() => undefined);
    this.extractionNodes.close();
    (this.remote as { close?: () => void } | undefined)?.close?.();
  }
}

async function checkTool(name: string, probe: () => Promise<string>): Promise<HealthCheck> {
  try {
    return { name, status: 'ok', detail: await probe() };
  } catch (error) {
    return {
      name,
      status: 'error',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function createBackend(config: EngineConfig, logger: Logger): Promise<JobBackend> {
  if (config.queueDriver === 'redis') {
    const { RedisJobBackend } = await import('./queue/redis.js');
    logger.info({ driver: 'redis' }, 'using distributed job backend');
    return new RedisJobBackend(config.redisUrl, logger);
  }
  return new MemoryJobBackend(logger);
}

async function createUsageCounter(config: EngineConfig, logger: Logger): Promise<UsageCounter> {
  if (config.queueDriver === 'redis') {
    const [{ Redis }, { RedisUsageCounter }] = await Promise.all([
      import('ioredis'),
      import('./usage/counts.js'),
    ]);
    const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
    redis.on('error', (error: unknown) => {
      logger.warn({ err: error }, 'redis usage connection error');
    });
    return new RedisUsageCounter(redis, logger);
  }
  return new MemoryUsageCounter();
}

async function createTaskActivityStore(
  config: EngineConfig,
  logger: Logger,
): Promise<TaskActivityStore> {
  if (config.queueDriver === 'redis') {
    const [{ Redis }, { RedisTaskActivityStore }] = await Promise.all([
      import('ioredis'),
      import('./activity/tracker.js'),
    ]);
    const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
    redis.on('error', (error: unknown) => {
      logger.warn({ err: error }, 'redis activity connection error');
    });
    return new RedisTaskActivityStore(
      {
        eval: (script, numkeys, ...args) => redis.eval(script, numkeys, ...args),
        hset: (key, field, value) => redis.hset(key, field, value),
        hget: (key, field) => redis.hget(key, field),
        hmget: (key, ...fields) => redis.hmget(key, ...fields),
        hdel: (key, ...fields) => redis.hdel(key, ...fields),
        zadd: (key, score, member) => redis.zadd(key, score, member),
        zcard: (key) => redis.zcard(key),
        zrange: (key, start, stop) => redis.zrange(key, String(start), String(stop)),
        zrevrange: (key, start, stop) => redis.zrevrange(key, start, stop),
        zrem: (key, ...members) => redis.zrem(key, ...members),
        expire: (key, seconds) => redis.expire(key, seconds),
        del: (...keys) => redis.del(...keys),
        quit: () => redis.quit(),
      },
      logger,
    );
  }
  const filePath =
    config.dataDir && config.nodeEnv !== 'test'
      ? join(config.dataDir, 'task-activity.json')
      : undefined;
  const store = new MemoryTaskActivityStore({
    ...(filePath ? { filePath } : {}),
    logger,
  });
  await store.load();
  return store;
}
