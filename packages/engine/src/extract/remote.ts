import { classifyFailure, isDefinitive } from './failure.js';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  NodeFeature,
  NodeRole,
  NodeStatus,
  NodeTransport,
  RemoteProgress,
  RemoteTask,
  RemoteTaskItem,
  RemoteTaskKind,
} from '@sera/contracts/types';
import { seraError, SeraError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { ResolvedMedia } from '../providers/types.js';
import { urlExtension } from '../security/url.js';
import type { ExtractionBackend, NetworkClass, ResolveContext } from './router.js';

export type {
  NodeFeature,
  NodeRole,
  NodeStatus,
  NodeTransport,
  RemoteProgress,
  RemoteTask,
  RemoteTaskItem,
  RemoteTaskKind,
};

export interface NodeMetadata {
  readonly transport?: NodeTransport;
  readonly role?: NodeRole;
  readonly priority?: number;
  readonly appVersion?: string;
  readonly ytdlpVersion?: string;
  readonly ffmpegVersion?: string;
  readonly platform?: string;
  readonly lan?: boolean;
  readonly acceptKinds?: readonly RemoteTaskKind[];
}

const LAN_PLATFORMS = new Set(['android', 'ios', 'mobile']);
const LAN_FEATURE_TAGS = new Set(['lan', 'home-lan', 'android']);
const MANIFEST_EXTENSIONS = new Set(['m3u8', 'm3u', 'mpd', 'ism', 'isml']);
const MANIFEST_PATH_PATTERN = /\.(?:m3u8?|mpd|isml?)(?:\/|$)/i;

export function isLanOrAndroidNode(
  node: Pick<NodeMetadata, 'platform' | 'lan' | 'transport' | 'appVersion'> & {
    readonly features?: readonly string[];
  },
): boolean {
  const platform = node.platform?.trim().toLowerCase();
  if (platform && LAN_PLATFORMS.has(platform)) return true;
  if (node.lan === true) return true;
  if ((node.features ?? []).some((feature) => LAN_FEATURE_TAGS.has(feature.trim().toLowerCase()))) {
    return true;
  }
  if (
    !platform &&
    node.lan !== false &&
    (node.transport !== undefined || node.appVersion !== undefined)
  ) {
    return true;
  }
  return false;
}

function isManifestUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  const ext = urlExtension(parsed);
  if (ext && MANIFEST_EXTENSIONS.has(ext.toLowerCase())) return true;
  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {}
  return MANIFEST_PATH_PATTERN.test(decodedPath);
}

export function isUntrustedForLanNode(task: Pick<RemoteTask, 'providerId' | 'url'>): boolean {
  if (task.providerId.trim().toLowerCase() === 'generic') return true;
  return isManifestUrl(task.url);
}

export function nodeSupportsProvider(providers: readonly string[], providerId: string): boolean {
  return (
    providers.length === 0 ||
    providers.includes('*') ||
    providers.includes('all') ||
    providers.includes(providerId)
  );
}

export function isWildcardProviders(providers: readonly string[]): boolean {
  return providers.length === 0 || providers.includes('*') || providers.includes('all');
}

export function resolveNodeRole(metadata?: NodeMetadata, previousRole?: NodeRole): NodeRole {
  if (metadata?.role) return metadata.role;
  if (metadata?.transport !== undefined || metadata?.appVersion !== undefined) {
    return 'backup';
  }
  return previousRole ?? 'primary';
}

function roleRank(role: NodeRole): number {
  return role === 'primary' ? 0 : 1;
}

function compareNodes(a: NodeRecord, b: NodeRecord): number {
  const roleDiff = roleRank(a.role) - roleRank(b.role);
  if (roleDiff !== 0) return roleDiff;
  return b.priority - a.priority;
}

export function requiredFeatures(
  task: Pick<RemoteTask, 'trim' | 'subtitles' | 'items' | 'requires'>,
): NodeFeature[] {
  const required: NodeFeature[] = [...(task.requires ?? [])];
  if (task.trim) required.push('trim');
  if (task.subtitles) required.push('subtitles');
  if (task.items?.length) required.push('items');
  return required;
}

interface Waiter {
  readonly node: NodeRecord;
  readonly resolve: (task: RemoteTask | undefined) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanup?: () => void;
}

interface NodeRecord {
  readonly id: string;
  providers: string[];
  capacity: number;
  networkClass: NetworkClass;
  features: string[];
  role: NodeRole;
  priority: number;
  transport?: NodeTransport;
  appVersion?: string;
  ytdlpVersion?: string;
  ffmpegVersion?: string;
  platform?: string;
  lan?: boolean;
  acceptKinds?: readonly RemoteTaskKind[];
  seen: number;
}

interface Pending {
  task: RemoteTask;
  readonly settle: (outcome: {
    media?: ResolvedMedia;
    files?: readonly RemoteFile[];
    error?: SeraError;
  }) => void;
  readonly files: RemoteFile[];
  readonly onProgress?: (progress: RemoteProgress) => void;
  readonly onClaimed?: (nodeId: string) => void;
  readonly onTaskId?: (taskId: string) => void;
  readonly timer: NodeJS.Timeout;
  unclaimedTimer?: NodeJS.Timeout;
  primaryGraceUntil?: number;
  primaryGraceTimer?: NodeJS.Timeout;
  cancelled: boolean;
  claimedAt?: number;
  claimedBy?: string;
  leaseUntil?: number;
  leaseTimer?: NodeJS.Timeout;
}

export interface RemoteFile {
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
}

const DEFAULT_LEASE_SECONDS = 60;
const DEFAULT_PRIMARY_GRACE_MS = 500;

function defaultLeaseMs(): number {
  const raw = process.env.SERA_EXTRACTION_LEASE_SECONDS;
  if (!raw) return DEFAULT_LEASE_SECONDS * 1000;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LEASE_SECONDS * 1000;
  return parsed * 1000;
}

function defaultPrimaryGraceMs(): number {
  const raw = process.env.SERA_EXTRACTION_PRIMARY_GRACE_MS;
  if (!raw) return DEFAULT_PRIMARY_GRACE_MS;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PRIMARY_GRACE_MS;
  return Math.min(60_000, parsed);
}

export interface RemoteExtraction {
  status(): NodeStatus[];
  refreshStatus?(): Promise<void>;
  acknowledgeDispatch?(dispatchId: string): Promise<void>;
  availableProviders(networkClass?: NetworkClass): string[];
  hasHealthyNode(networkClass?: NetworkClass): boolean;
  networkClasses(): NetworkClass[];
  hasFeature(feature: NodeFeature, providerId?: string, except?: readonly string[]): boolean;
  dispatch(
    task: Omit<RemoteTask, 'id' | 'createdAt'>,
    options?: {
      onProgress?: (progress: RemoteProgress) => void;
      onClaimed?: (nodeId: string) => void;
      onTaskId?: (taskId: string) => void;
      onDispatchId?: (dispatchId: string) => void;
      signal?: AbortSignal;
    },
  ): Promise<ResolvedMedia>;
  dispatchJob(
    task: Omit<RemoteTask, 'id' | 'createdAt'>,
    options?: {
      onProgress?: (progress: RemoteProgress) => void;
      onClaimed?: (nodeId: string) => void;
      onTaskId?: (taskId: string) => void;
      onDispatchId?: (dispatchId: string) => void;
      signal?: AbortSignal;
    },
  ): Promise<readonly RemoteFile[]>;
}

const DEFAULT_UNCLAIMED_TIMEOUT_MS = 30_000;

export class ExtractionNodeRegistry implements RemoteExtraction {
  private readonly queue: RemoteTask[] = [];
  private readonly waiting: Waiter[] = [];
  private readonly pending = new Map<string, Pending>();
  private readonly nodes = new Map<string, NodeRecord>();
  private readonly cleanupListeners = new Set<(taskId: string) => void>();
  private readonly settled = new Map<
    string,
    { claimedBy?: string; cancelled: boolean; settledAt: number }
  >();
  private readonly unclaimedTimeoutMs: number;
  private readonly primaryGraceMs: number;

  constructor(
    private readonly logger: Logger,
    private readonly staleAfterMs = 90_000,
    private readonly taskTimeoutMs = 15 * 60_000,
    private readonly leaseMs = defaultLeaseMs(),
    unclaimedTimeoutMs?: number,
    primaryGraceMs?: number,
  ) {
    this.unclaimedTimeoutMs = Math.min(
      taskTimeoutMs,
      unclaimedTimeoutMs ?? DEFAULT_UNCLAIMED_TIMEOUT_MS,
    );
    this.primaryGraceMs = Math.max(0, primaryGraceMs ?? defaultPrimaryGraceMs());
  }

  getTask(taskId: string): RemoteTask | undefined {
    return this.pending.get(taskId)?.task;
  }

  onTaskCleanup(listener: (taskId: string) => void): () => void {
    this.cleanupListeners.add(listener);
    return () => {
      this.cleanupListeners.delete(listener);
    };
  }

  private emitCleanup(taskId: string): void {
    for (const listener of this.cleanupListeners) {
      try {
        listener(taskId);
      } catch {}
    }
  }

  register(
    nodeId: string,
    providers: readonly string[],
    capacity: number,
    networkClass: NetworkClass = 'residential',
    features: readonly string[] = [],
    metadata?: NodeMetadata,
  ): NodeRecord {
    const known = this.nodes.get(nodeId);
    const transport = metadata?.transport ?? known?.transport;
    const role = resolveNodeRole(metadata, known?.role);
    const priority = metadata?.priority ?? known?.priority ?? 0;
    const appVersion = metadata?.appVersion ?? known?.appVersion;
    const ytdlpVersion = metadata?.ytdlpVersion ?? known?.ytdlpVersion;
    const ffmpegVersion = metadata?.ffmpegVersion ?? known?.ffmpegVersion;
    const platform = metadata?.platform ?? known?.platform;
    const lan = metadata?.lan ?? known?.lan;
    const acceptKinds = metadata?.acceptKinds;
    const record: NodeRecord = {
      id: nodeId,
      providers: [...providers],
      capacity: Math.max(1, capacity),
      networkClass,
      features: [...features],
      role,
      priority,
      ...(transport ? { transport } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(ytdlpVersion ? { ytdlpVersion } : {}),
      ...(ffmpegVersion ? { ffmpegVersion } : {}),
      ...(platform ? { platform } : {}),
      ...(lan !== undefined ? { lan } : {}),
      ...(acceptKinds?.length ? { acceptKinds: [...acceptKinds] } : {}),
      seen: Date.now(),
    };
    this.nodes.set(nodeId, record);
    const topologyChanged =
      known !== undefined &&
      (known.role !== record.role ||
        known.networkClass !== record.networkClass ||
        known.providers.join() !== record.providers.join() ||
        known.features.join() !== record.features.join() ||
        known.platform !== record.platform ||
        known.lan !== record.lan ||
        (known.acceptKinds?.join() ?? '') !== (record.acceptKinds?.join() ?? ''));
    if (
      known?.features.join() !== record.features.join() ||
      known?.transport !== record.transport ||
      known?.role !== record.role ||
      known?.priority !== record.priority ||
      known?.platform !== record.platform ||
      known?.lan !== record.lan
    ) {
      this.logger.info(
        {
          node: nodeId,
          providers,
          capacity,
          networkClass,
          role,
          priority,
          features,
          ...(transport ? { transport } : {}),
          ...(appVersion ? { appVersion } : {}),
          ...(ytdlpVersion ? { ytdlpVersion } : {}),
          ...(ffmpegVersion ? { ffmpegVersion } : {}),
          ...(platform ? { platform } : {}),
          ...(lan !== undefined ? { lan } : {}),
        },
        'extraction node connected',
      );
    }
    if (topologyChanged) {
      let releasedGrace = false;
      for (const pending of this.pending.values()) {
        if (
          pending.claimedBy === undefined &&
          pending.primaryGraceUntil !== undefined &&
          !this.hasEligibleHealthyPrimary(pending.task)
        ) {
          if (pending.primaryGraceTimer) {
            clearTimeout(pending.primaryGraceTimer);
            pending.primaryGraceTimer = undefined;
          }
          pending.primaryGraceUntil = undefined;
          releasedGrace = true;
        }
      }
      if (releasedGrace) this.wakeWaiting();
    }
    return record;
  }

  isNodeHealthy(nodeId: string): boolean {
    const node = this.nodes.get(nodeId);
    return node !== undefined && Date.now() - node.seen < this.staleAfterMs;
  }

  unregister(nodeId: string): boolean {
    let removedWaiter = false;
    for (let i = this.waiting.length - 1; i >= 0; i -= 1) {
      const existing = this.waiting[i]!;
      if (existing.node.id === nodeId) {
        clearTimeout(existing.timer);
        existing.cleanup?.();
        this.waiting.splice(i, 1);
        existing.resolve(undefined);
        removedWaiter = true;
      }
    }

    const hadNode = this.nodes.delete(nodeId);

    const toRequeue: Pending[] = [];
    for (const pending of this.pending.values()) {
      if (pending.claimedBy === nodeId) {
        toRequeue.push(pending);
      } else if (
        pending.claimedBy === undefined &&
        pending.primaryGraceUntil !== undefined &&
        !this.hasEligibleHealthyPrimary(pending.task)
      ) {
        if (pending.primaryGraceTimer) {
          clearTimeout(pending.primaryGraceTimer);
          pending.primaryGraceTimer = undefined;
        }
        pending.primaryGraceUntil = undefined;
      }
    }

    for (const pending of toRequeue) {
      if (pending.leaseTimer) {
        clearTimeout(pending.leaseTimer);
        pending.leaseTimer = undefined;
      }
      this.requeue(pending);
    }

    if (hadNode || removedWaiter || toRequeue.length > 0) {
      this.logger.info(
        { node: nodeId, requeuedTasks: toRequeue.length },
        'extraction node disconnected',
      );
      this.wakeWaiting();
      return true;
    }
    return false;
  }

  private nodeAllowedForTask(
    node: NodeRecord,
    task: Pick<RemoteTask, 'providerId' | 'url'>,
  ): boolean {
    return !(isUntrustedForLanNode(task) && isLanOrAndroidNode(node));
  }

  hasEligibleNode(
    task: Pick<
      RemoteTask,
      'providerId' | 'url' | 'networkClass' | 'avoid' | 'trim' | 'subtitles' | 'items' | 'requires'
    >,
  ): boolean {
    const needed = requiredFeatures(task);
    return this.live(task.networkClass).some(
      (node) =>
        nodeSupportsProvider(node.providers, task.providerId) &&
        !task.avoid?.includes(node.id) &&
        this.nodeAllowedForTask(node, task) &&
        needed.every((feature) => node.features.includes(feature)),
    );
  }

  private accepts(node: NodeRecord, task: RemoteTask): boolean {
    if (!nodeSupportsProvider(node.providers, task.providerId)) return false;
    if (task.networkClass && task.networkClass !== node.networkClass) return false;
    if (task.avoid?.includes(node.id)) return false;
    if (!this.nodeAllowedForTask(node, task)) return false;
    if (node.acceptKinds && !node.acceptKinds.includes(task.kind)) return false;
    if (!requiredFeatures(task).every((feature) => node.features.includes(feature))) return false;
    return this.hasCapacityFor(node, task.kind);
  }

  private eligibleHealthyPrimaries(task: RemoteTask): NodeRecord[] {
    const needed = requiredFeatures(task);
    return this.live(task.networkClass).filter(
      (node) =>
        node.role === 'primary' &&
        nodeSupportsProvider(node.providers, task.providerId) &&
        !task.avoid?.includes(node.id) &&
        this.nodeAllowedForTask(node, task) &&
        (!node.acceptKinds || node.acceptKinds.includes(task.kind)) &&
        this.hasCapacityFor(node, task.kind) &&
        needed.every((feature) => node.features.includes(feature)),
    );
  }

  private hasEligibleHealthyPrimary(task: RemoteTask): boolean {
    return this.eligibleHealthyPrimaries(task).length > 0;
  }

  private canClaimNow(node: NodeRecord, pending: Pending): boolean {
    if (!this.accepts(node, pending.task)) return false;
    if (node.role === 'primary') return true;
    if (
      pending.primaryGraceUntil !== undefined &&
      Date.now() < pending.primaryGraceUntil &&
      this.hasEligibleHealthyPrimary(pending.task)
    ) {
      return false;
    }
    return true;
  }

  private armPrimaryGrace(pending: Pending): void {
    if (pending.primaryGraceTimer) {
      clearTimeout(pending.primaryGraceTimer);
      pending.primaryGraceTimer = undefined;
    }
    const primaries = this.eligibleHealthyPrimaries(pending.task);
    if (this.primaryGraceMs > 0 && primaries.length > 0) {
      const now = Date.now();
      const maxRemainingMs = primaries.reduce(
        (max, node) => Math.max(max, this.staleAfterMs - (now - node.seen)),
        0,
      );
      const delayMs = Math.min(this.primaryGraceMs, Math.max(0, maxRemainingMs));
      if (delayMs > 0) {
        pending.primaryGraceUntil = now + delayMs;
        pending.primaryGraceTimer = setTimeout(() => {
          pending.primaryGraceTimer = undefined;
          pending.primaryGraceUntil = undefined;
          if (this.pending.get(pending.task.id) !== pending || pending.claimedBy !== undefined) {
            return;
          }
          this.wakeWaiting();
        }, delayMs);
        pending.primaryGraceTimer.unref();
        return;
      }
    }
    pending.primaryGraceUntil = undefined;
  }

  private inFlightFor(nodeId: string, kind?: RemoteTask['kind']): number {
    let count = 0;
    for (const pending of this.pending.values()) {
      if (pending.claimedBy === nodeId && (kind === undefined || pending.task.kind === kind)) {
        count += 1;
      }
    }
    return count;
  }

  private hasCapacityFor(node: NodeRecord, kind: RemoteTask['kind']): boolean {
    if (kind === 'resolve' && node.acceptKinds?.includes('resolve')) {
      return this.inFlightFor(node.id, 'resolve') < Math.min(8, Math.max(4, node.capacity * 2));
    }
    return this.inFlightFor(node.id) < node.capacity;
  }

  claim(
    nodeId: string,
    providers: readonly string[],
    capacity: number,
    holdMs: number,
    networkClass: NetworkClass = 'residential',
    features: readonly string[] = [],
    metadata?: NodeMetadata,
    signal?: AbortSignal,
  ): Promise<RemoteTask | undefined> {
    if (signal?.aborted) {
      return Promise.resolve(undefined);
    }
    const node = this.register(nodeId, providers, capacity, networkClass, features, metadata);

    const ready = this.queue.findIndex((task) => {
      const pending = this.pending.get(task.id);
      return pending !== undefined && this.canClaimNow(node, pending);
    });
    if (ready !== -1) {
      const [task] = this.queue.splice(ready, 1);
      this.markClaimed(task!, node.id);
      return Promise.resolve(task);
    }

    for (let i = this.waiting.length - 1; i >= 0; i -= 1) {
      const existing = this.waiting[i]!;
      if (existing.node.id === nodeId) {
        clearTimeout(existing.timer);
        existing.cleanup?.();
        this.waiting.splice(i, 1);
        existing.resolve(undefined);
      }
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (task: RemoteTask | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(waiter.timer);
        cleanup();
        resolve(task);
      };
      const onAbort = (): void => {
        const index = this.waiting.indexOf(waiter);
        if (index !== -1) this.waiting.splice(index, 1);
        finish(undefined);
      };
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = {
        node,
        resolve: finish,
        cleanup,
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(waiter);
          if (index !== -1) this.waiting.splice(index, 1);
          finish(undefined);
        }, holdMs),
      };
      waiter.timer.unref();
      if (signal?.aborted) {
        finish(undefined);
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  isCancelled(taskId: string): boolean {
    const pending = this.pending.get(taskId);
    if (pending) return pending.cancelled;
    const settled = this.settled.get(taskId);
    if (settled) return settled.cancelled;
    return true;
  }

  claimedBy(taskId: string): string | undefined {
    return this.pending.get(taskId)?.claimedBy ?? this.settled.get(taskId)?.claimedBy;
  }

  private sweepSettled(): void {
    const now = Date.now();
    for (const [id, entry] of this.settled) {
      if (now - entry.settledAt > 60_000) this.settled.delete(id);
    }
    const pruneAfterMs = Math.max(this.staleAfterMs * 10, this.staleAfterMs + 5000);
    for (const [nodeId, node] of this.nodes) {
      if (now - node.seen > pruneAfterMs && this.inFlightFor(nodeId) === 0) {
        this.nodes.delete(nodeId);
      }
    }
  }

  renewLease(taskId: string): boolean {
    const pending = this.pending.get(taskId);
    if (!pending || pending.cancelled) return false;
    this.renew(pending);
    if (pending.claimedBy) {
      const node = this.nodes.get(pending.claimedBy);
      if (node) node.seen = Date.now();
    }
    return true;
  }

  reportProgress(taskId: string, progress: RemoteProgress): void {
    const pending = this.pending.get(taskId);
    if (!pending) return;
    this.renew(pending);
    if (pending.claimedBy) {
      const node = this.nodes.get(pending.claimedBy);
      if (node) node.seen = Date.now();
    }
    pending.onProgress?.(progress);
  }

  completeResolve(taskId: string, media: ResolvedMedia): boolean {
    const pending = this.pending.get(taskId);
    if (!pending) return false;
    if (pending.task.kind !== 'resolve' || media.provider !== pending.task.providerId) {
      return false;
    }
    pending.settle({ media });
    return true;
  }

  acceptFile(taskId: string, file: RemoteFile): boolean {
    const pending = this.pending.get(taskId);
    if (pending?.task.kind !== 'job') return false;
    this.renew(pending);
    if (pending.claimedBy) {
      const node = this.nodes.get(pending.claimedBy);
      if (node) node.seen = Date.now();
    }
    const existingIndex = pending.files.findIndex(
      (entry) => entry.name.toLowerCase() === file.name.toLowerCase(),
    );
    if (existingIndex !== -1) {
      pending.files[existingIndex] = file;
    } else {
      pending.files.push(file);
    }
    return true;
  }

  completeJob(taskId: string): boolean {
    const pending = this.pending.get(taskId);
    if (pending?.task.kind !== 'job') return false;
    if (!pending.files.length) {
      pending.settle({
        error: seraError('MEDIA_UNAVAILABLE', { detail: 'remote: node uploaded no files' }),
      });
      return true;
    }
    pending.settle({ files: [...pending.files] });
    return true;
  }

  fail(taskId: string, error: SeraError): boolean {
    const pending = this.pending.get(taskId);
    if (!pending) return false;
    pending.settle({ error });
    return true;
  }

  status(): NodeStatus[] {
    this.sweepSettled();
    const now = Date.now();
    return [...this.nodes.values()].map((node) => ({
      id: node.id,
      providers: node.providers,
      networkClass: node.networkClass,
      capacity: node.capacity,
      features: node.features,
      role: node.role,
      priority: node.priority,
      ...(node.transport ? { transport: node.transport } : {}),
      ...(node.appVersion ? { appVersion: node.appVersion } : {}),
      ...(node.ytdlpVersion ? { ytdlpVersion: node.ytdlpVersion } : {}),
      ...(node.ffmpegVersion ? { ffmpegVersion: node.ffmpegVersion } : {}),
      ...(node.platform ? { platform: node.platform } : {}),
      ...(node.lan !== undefined ? { lan: node.lan } : {}),
      inFlight: this.inFlightFor(node.id),
      lastSeenMs: now - node.seen,
      healthy: now - node.seen < this.staleAfterMs,
    }));
  }

  hasFeature(feature: NodeFeature, providerId?: string, except: readonly string[] = []): boolean {
    return this.live().some(
      (node) =>
        !except.includes(node.id) &&
        node.features.includes(feature) &&
        (providerId === undefined || nodeSupportsProvider(node.providers, providerId)),
    );
  }

  availableProviders(networkClass?: NetworkClass): string[] {
    const live = this.live(networkClass);
    if (!live.length) return [];
    const providers = new Set<string>();
    for (const node of live) {
      if (isWildcardProviders(node.providers)) return ['*'];
      for (const provider of node.providers) providers.add(provider);
    }
    return [...providers];
  }

  hasHealthyNode(networkClass?: NetworkClass): boolean {
    return this.live(networkClass).length > 0;
  }

  networkClasses(): NetworkClass[] {
    return [...new Set(this.live().map((node) => node.networkClass))];
  }

  private live(networkClass?: NetworkClass): NodeRecord[] {
    const now = Date.now();
    return [...this.nodes.values()].filter(
      (node) =>
        now - node.seen < this.staleAfterMs &&
        (networkClass === undefined || node.networkClass === networkClass),
    );
  }

  dispatch(
    task: Omit<RemoteTask, 'id' | 'createdAt'>,
    options: {
      onProgress?: (progress: RemoteProgress) => void;
      onClaimed?: (nodeId: string) => void;
      onTaskId?: (taskId: string) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<ResolvedMedia> {
    if (this.nodes.size > 0 && isUntrustedForLanNode(task) && !this.hasEligibleNode(task)) {
      return Promise.reject(
        seraError('PROVIDER_UNAVAILABLE', {
          detail: 'remote: no isolated extraction node available for untrusted source',
        }),
      );
    }
    return this.enqueue(task, options).then((outcome) => {
      if (!outcome.media) {
        throw seraError('PROVIDER_UNAVAILABLE', { detail: 'remote: node returned no media' });
      }
      return outcome.media;
    });
  }

  dispatchJob(
    task: Omit<RemoteTask, 'id' | 'createdAt'>,
    options: {
      onProgress?: (progress: RemoteProgress) => void;
      onClaimed?: (nodeId: string) => void;
      onTaskId?: (taskId: string) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<readonly RemoteFile[]> {
    const required = requiredFeatures(task);
    const nodes = this.live(task.networkClass).filter(
      (node) =>
        nodeSupportsProvider(node.providers, task.providerId) &&
        !task.avoid?.includes(node.id) &&
        this.nodeAllowedForTask(node, task),
    );
    if (this.nodes.size > 0 && nodes.length === 0) {
      if (required.includes('instagram-session')) {
        return Promise.reject(
          seraError('PROVIDER_AUTH_REQUIRED', {
            message: 'This post needs a connected extraction node with an Instagram session.',
            detail: 'remote: no healthy extraction node available',
          }),
        );
      }
      return Promise.reject(
        seraError('PROVIDER_UNAVAILABLE', {
          detail: isUntrustedForLanNode(task)
            ? 'remote: no isolated extraction node available for untrusted source'
            : 'remote: no healthy extraction node available for this provider',
        }),
      );
    }
    if (
      required.length &&
      nodes.length &&
      !nodes.some((node) => required.every((feature) => node.features.includes(feature)))
    ) {
      if (required.includes('instagram-session')) {
        return Promise.reject(
          seraError('PROVIDER_AUTH_REQUIRED', {
            message: 'This post needs a connected extraction node with an Instagram session.',
            detail: `remote: no connected node declares ${required.join(', ')}`,
          }),
        );
      }
      return Promise.reject(
        seraError('PROVIDER_UNAVAILABLE', {
          message: required.includes('trim')
            ? 'Trimming cannot be done for this source right now. The full download still works.'
            : required.includes('subtitles')
              ? 'Subtitles cannot be done for this source right now. The full download still works.'
              : 'Downloading only some items of this post cannot be done right now. Selecting all of them still works.',
          detail: `remote: no connected node declares ${required.join(', ')}`,
        }),
      );
    }
    return this.enqueue({ ...task, kind: 'job' }, options).then((outcome) => {
      if (!outcome.files?.length) {
        throw seraError('MEDIA_UNAVAILABLE', { detail: 'remote: node produced no files' });
      }
      return outcome.files;
    });
  }

  private eligibleLiveNodes(task: RemoteTask): NodeRecord[] {
    const needed = requiredFeatures(task);
    return this.live(task.networkClass).filter(
      (node) =>
        nodeSupportsProvider(node.providers, task.providerId) &&
        !task.avoid?.includes(node.id) &&
        this.nodeAllowedForTask(node, task) &&
        needed.every((feature) => node.features.includes(feature)),
    );
  }

  private armUnclaimed(pending: Pending, delayMs = this.unclaimedTimeoutMs): void {
    if (pending.unclaimedTimer) clearTimeout(pending.unclaimedTimer);
    if (this.unclaimedTimeoutMs >= this.taskTimeoutMs) return;
    pending.unclaimedTimer = setTimeout(() => {
      pending.unclaimedTimer = undefined;
      if (this.pending.get(pending.task.id) !== pending || pending.claimedBy !== undefined) return;
      const liveNodes = this.eligibleLiveNodes(pending.task);
      if (liveNodes.length > 0) {
        const now = Date.now();
        const maxRemainingMs = liveNodes.reduce(
          (max, node) => Math.max(max, this.staleAfterMs - (now - node.seen)),
          0,
        );
        const nextDelayMs = Math.max(25, Math.min(this.unclaimedTimeoutMs, maxRemainingMs + 25));
        this.armUnclaimed(pending, nextDelayMs);
        return;
      }
      const queued = this.queue.indexOf(pending.task);
      if (queued !== -1) this.queue.splice(queued, 1);
      pending.settle({
        error: seraError('PROVIDER_UNAVAILABLE', {
          detail: `remote: no healthy node claimed task within ${Math.round(this.unclaimedTimeoutMs / 1000)}s`,
        }),
      });
    }, delayMs);
    pending.unclaimedTimer.unref();
  }

  private enqueue(
    task: Omit<RemoteTask, 'id' | 'createdAt'>,
    options: {
      onProgress?: (progress: RemoteProgress) => void;
      onClaimed?: (nodeId: string) => void;
      onTaskId?: (taskId: string) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ media?: ResolvedMedia; files?: readonly RemoteFile[] }> {
    if (options.signal?.aborted) {
      return Promise.reject(seraError('CANCELLED'));
    }
    const full: RemoteTask = { ...task, id: newTaskId(), createdAt: Date.now() };

    return new Promise<{ media?: ResolvedMedia; files?: readonly RemoteFile[] }>(
      (resolve, reject) => {
        const finish = (outcome: {
          media?: ResolvedMedia;
          files?: readonly RemoteFile[];
          error?: SeraError;
        }): void => {
          const id = pending.task.id;
          if (this.pending.get(id) !== pending) return;
          options.signal?.removeEventListener('abort', onAbort);
          clearTimeout(pending.timer);
          clearTimeout(pending.unclaimedTimer);
          clearTimeout(pending.primaryGraceTimer);
          clearTimeout(pending.leaseTimer);
          this.pending.delete(id);
          this.sweepSettled();
          this.settled.set(id, {
            claimedBy: pending.claimedBy,
            cancelled: pending.cancelled || outcome.error?.code === 'CANCELLED',
            settledAt: Date.now(),
          });
          this.wakeWaiting();
          if (outcome.error) {
            this.emitCleanup(id);
            cleanupFiles(pending.files);
            pending.files.length = 0;
            reject(outcome.error);
            return;
          }
          resolve({
            ...(outcome.media ? { media: outcome.media } : {}),
            ...(outcome.files ? { files: outcome.files } : {}),
          });
        };

        const timer = setTimeout(() => {
          finish({
            error: seraError('TIMEOUT', {
              detail: `remote: no node answered within ${Math.round(this.taskTimeoutMs / 1000)}s`,
            }),
          });
        }, this.taskTimeoutMs);
        timer.unref();

        const pending: Pending = {
          task: full,
          settle: finish,
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          ...(options.onClaimed ? { onClaimed: options.onClaimed } : {}),
          ...(options.onTaskId ? { onTaskId: options.onTaskId } : {}),
          files: [],
          timer,
          cancelled: false,
        };
        this.pending.set(full.id, pending);
        options.onTaskId?.(full.id);

        const onAbort = () => {
          pending.cancelled = true;
          const queued = this.queue.indexOf(pending.task);
          if (queued !== -1) this.queue.splice(queued, 1);
          finish({ error: seraError('CANCELLED') });
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        this.queue.push(full);
        this.armUnclaimed(pending);
        this.armPrimaryGrace(pending);
        this.wakeWaiting();
      },
    );
  }

  private wakeWaiting(): void {
    if (!this.waiting.length || !this.queue.length) return;
    const ordered = [...this.waiting].sort((a, b) => compareNodes(a.node, b.node));
    for (const waiter of ordered) {
      const waiterIndex = this.waiting.indexOf(waiter);
      if (waiterIndex === -1) continue;
      const index = this.queue.findIndex((task) => {
        const pending = this.pending.get(task.id);
        return pending !== undefined && this.canClaimNow(waiter.node, pending);
      });
      if (index === -1) continue;

      const [task] = this.queue.splice(index, 1);
      this.waiting.splice(waiterIndex, 1);
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      this.markClaimed(task!, waiter.node.id);
      waiter.resolve(task);
    }
  }

  private markClaimed(task: RemoteTask, nodeId: string): void {
    const pending = this.pending.get(task.id);
    if (pending) {
      if (pending.unclaimedTimer) {
        clearTimeout(pending.unclaimedTimer);
        pending.unclaimedTimer = undefined;
      }
      if (pending.primaryGraceTimer) {
        clearTimeout(pending.primaryGraceTimer);
        pending.primaryGraceTimer = undefined;
      }
      pending.primaryGraceUntil = undefined;
      pending.claimedAt = Date.now();
      pending.claimedBy = nodeId;
      pending.onClaimed?.(nodeId);
      this.renew(pending);
    }
  }

  private renew(pending: Pending): void {
    if (pending.claimedBy === undefined) return;
    pending.leaseUntil = Date.now() + this.leaseMs;
    if (!pending.leaseTimer) this.armLease(pending, this.leaseMs);
  }

  private armLease(pending: Pending, delayMs: number): void {
    pending.leaseTimer = setTimeout(() => {
      pending.leaseTimer = undefined;
      if (this.pending.get(pending.task.id) !== pending || pending.claimedBy === undefined) return;
      const left = (pending.leaseUntil ?? 0) - Date.now();
      if (left > 0) {
        this.armLease(pending, left);
        return;
      }
      this.requeue(pending);
    }, delayMs);
    pending.leaseTimer.unref();
  }

  private requeue(pending: Pending): void {
    const previous = pending.task;
    const silentNode = pending.claimedBy;
    this.sweepSettled();
    this.settled.set(previous.id, {
      ...(silentNode ? { claimedBy: silentNode } : {}),
      cancelled: true,
      settledAt: Date.now(),
    });
    this.pending.delete(previous.id);

    this.emitCleanup(previous.id);
    cleanupFiles(pending.files);
    const needed = requiredFeatures(previous);
    const hasAlternativeNode =
      silentNode !== undefined &&
      this.live(previous.networkClass).some(
        (node) =>
          node.id !== silentNode &&
          !previous.avoid?.includes(node.id) &&
          nodeSupportsProvider(node.providers, previous.providerId) &&
          this.nodeAllowedForTask(node, previous) &&
          needed.every((feature) => node.features.includes(feature)),
      );
    const avoid = hasAlternativeNode
      ? [...new Set([...(previous.avoid ?? []), silentNode])]
      : previous.avoid;
    pending.task = {
      ...previous,
      id: newTaskId(),
      ...(avoid?.length ? { avoid } : {}),
    };
    pending.files.length = 0;
    delete pending.claimedAt;
    delete pending.claimedBy;
    delete pending.leaseUntil;
    this.pending.set(pending.task.id, pending);
    pending.onTaskId?.(pending.task.id);

    this.logger.warn(
      {
        task: previous.id,
        requeuedAs: pending.task.id,
        node: silentNode,
        kind: previous.kind,
        provider: previous.providerId,
        leaseSeconds: Math.round(this.leaseMs / 1000),
      },
      'extraction node went silent on a task; offering it again',
    );

    this.queue.unshift(pending.task);
    this.armUnclaimed(pending);
    this.armPrimaryGrace(pending);
    this.wakeWaiting();
  }
}

export function hasAlternativeNode(
  registry: RemoteExtraction,
  providerId: string,
  url: string,
  networkClass: NetworkClass | undefined,
  tried: readonly string[],
  required: readonly NodeFeature[] = [],
): boolean {
  if (registry instanceof ExtractionNodeRegistry) {
    return registry.hasEligibleNode({
      providerId,
      url,
      ...(networkClass ? { networkClass } : {}),
      avoid: tried,
      requires: required,
    });
  }
  const untrusted = isUntrustedForLanNode({ providerId, url });
  const statuses = typeof registry.status === 'function' ? registry.status() : [];
  return statuses.some(
    (node) =>
      node.healthy &&
      !tried.includes(node.id) &&
      (networkClass === undefined || node.networkClass === networkClass) &&
      nodeSupportsProvider(node.providers, providerId) &&
      required.every((feature) => (node.features ?? []).includes(feature)) &&
      (!untrusted ||
        !isLanOrAndroidNode({
          ...(node.features ? { features: node.features } : {}),
          ...(node.transport ? { transport: node.transport } : {}),
          ...(node.appVersion ? { appVersion: node.appVersion } : {}),
          ...(node.platform ? { platform: node.platform } : {}),
          ...(node.lan !== undefined ? { lan: node.lan } : {}),
        })),
  );
}

function cleanupFiles(files: readonly RemoteFile[]): void {
  const dirs = new Set<string>();
  for (const file of files) {
    if (file.path) dirs.add(dirname(file.path));
  }
  for (const dir of dirs) {
    void rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function newTaskId(): string {
  return randomUUID().replace(/-/g, '');
}

async function dispatchResolveWithFailover(
  registry: RemoteExtraction,
  url: URL,
  providerId: string,
  options: {
    readonly networkClass?: NetworkClass;
    readonly requires?: readonly NodeFeature[];
    readonly stopOnAuthRequired?: boolean;
    readonly signal?: AbortSignal;
    readonly context?: ResolveContext;
  },
): Promise<ResolvedMedia> {
  const tried: string[] = [];
  for (;;) {
    let claimedBy: string | undefined;
    try {
      return await registry.dispatch(
        {
          kind: 'resolve',
          url: url.toString(),
          providerId,
          ...(options.networkClass ? { networkClass: options.networkClass } : {}),
          ...(options.requires?.length ? { requires: options.requires } : {}),
          ...(tried.length ? { avoid: [...tried] } : {}),
          ...(options.context?.activityId ? { activityId: options.context.activityId } : {}),
          ...(options.context?.requester ? { requester: options.context.requester } : {}),
        },
        {
          onClaimed: (nodeId) => {
            claimedBy = nodeId;
            options.context?.onHandledBy?.(nodeId);
          },
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
    } catch (error) {
      const failure = classifyFailure(error);
      const code = SeraError.from(error).code;
      if (
        !claimedBy ||
        isDefinitive(failure) ||
        (options.stopOnAuthRequired && code === 'PROVIDER_AUTH_REQUIRED') ||
        options.signal?.aborted
      ) {
        throw error;
      }
      tried.push(claimedBy);
      await registry.refreshStatus?.().catch(() => undefined);
      if (
        !hasAlternativeNode(
          registry,
          providerId,
          url.toString(),
          options.networkClass,
          tried,
          options.requires ?? [],
        )
      ) {
        throw error;
      }
    }
  }
}

export function remoteBackend(
  registry: RemoteExtraction,
  networkClass: NetworkClass = 'residential',
): ExtractionBackend {
  return {
    id: networkClass,
    kind: 'remote',
    networkClass,
    get providers() {
      return registry.availableProviders(networkClass);
    },
    isHealthy: () => registry.hasHealthyNode(networkClass),
    resolve: (url, providerId, signal, context) =>
      dispatchResolveWithFailover(registry, url, providerId, {
        networkClass,
        stopOnAuthRequired: true,
        ...(signal ? { signal } : {}),
        ...(context ? { context } : {}),
      }),
  };
}

export function remoteBackends(registry: RemoteExtraction): ExtractionBackend[] {
  return registry.networkClasses().map((networkClass) => remoteBackend(registry, networkClass));
}

export function sessionBackend(
  registry: RemoteExtraction,
  feature: NodeFeature,
  providerId?: string,
): ExtractionBackend {
  return {
    id: feature,
    kind: 'remote',
    networkClass: 'residential',
    get providers() {
      return registry.availableProviders();
    },
    isHealthy: () => registry.hasFeature(feature, providerId),
    resolve: (url, providerId, signal, context) =>
      dispatchResolveWithFailover(registry, url, providerId, {
        requires: [feature],
        ...(signal ? { signal } : {}),
        ...(context ? { context } : {}),
      }),
  };
}
