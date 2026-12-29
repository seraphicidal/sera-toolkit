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
import { seraError, type SeraError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { ResolvedMedia } from '../providers/types.js';
import {
  compareNodePriority,
  hasAlternativeNodeByStatus,
  isLanOrAndroidNode,
  isUntrustedForLanNode,
  isWildcardProviders,
  nodeSupportsProvider,
  requiredFeatures,
  resolveNodeRole,
  type NodeMetadata,
  type RemoteExtraction,
  type RemoteFile,
} from './remote-policy.js';
import { remoteBackend, remoteBackends, sessionBackend } from './remote-backends.js';
import type { NetworkClass } from './router.js';

export {
  isLanOrAndroidNode,
  isUntrustedForLanNode,
  isWildcardProviders,
  nodeSupportsProvider,
  remoteBackend,
  remoteBackends,
  requiredFeatures,
  resolveNodeRole,
  sessionBackend,
  type NodeFeature,
  type NodeMetadata,
  type NodeRole,
  type NodeStatus,
  type NodeTransport,
  type RemoteExtraction,
  type RemoteFile,
  type RemoteProgress,
  type RemoteTask,
  type RemoteTaskItem,
  type RemoteTaskKind,
};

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
  affinityGraceUntil?: number;
  affinityGraceTimer?: NodeJS.Timeout;
  cancelled: boolean;
  claimedAt?: number;
  claimedBy?: string;
  leaseUntil?: number;
  leaseTimer?: NodeJS.Timeout;
}

const DEFAULT_LEASE_SECONDS = 60;
const DEFAULT_PRIMARY_GRACE_MS = 1_500;
const DEFAULT_AFFINITY_GRACE_MS = 1_000;
const DEFAULT_UNCLAIMED_TIMEOUT_MS = 30_000;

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
  private closed = false;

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
      } catch (error) {
        this.logger.warn({ err: error, taskId }, 'cleanup listener threw');
      }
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
      this.releaseStaleGraces();
    }
    return record;
  }

  isNodeHealthy(nodeId: string): boolean {
    const node = this.nodes.get(nodeId);
    return node !== undefined && Date.now() - node.seen < this.staleAfterMs;
  }

  close(): void {
    this.closed = true;
    while (this.waiting.length > 0) {
      const waiter = this.waiting.pop()!;
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.resolve(undefined);
    }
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
      }
    }
    this.releaseStaleGraces(false);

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

  private clearPrimaryGrace(pending: Pending): void {
    if (pending.primaryGraceTimer) {
      clearTimeout(pending.primaryGraceTimer);
      pending.primaryGraceTimer = undefined;
    }
    pending.primaryGraceUntil = undefined;
  }

  private clearAffinityGrace(pending: Pending): void {
    if (pending.affinityGraceTimer) {
      clearTimeout(pending.affinityGraceTimer);
      pending.affinityGraceTimer = undefined;
    }
    pending.affinityGraceUntil = undefined;
  }

  private releaseStaleGraces(wake = true): boolean {
    let released = false;
    for (const pending of this.pending.values()) {
      if (pending.claimedBy !== undefined) continue;
      if (
        pending.primaryGraceUntil !== undefined &&
        !this.hasEligibleHealthyPrimary(pending.task)
      ) {
        this.clearPrimaryGrace(pending);
        released = true;
      }
      if (
        pending.affinityGraceUntil !== undefined &&
        !this.hasEligiblePreferredNode(pending.task)
      ) {
        this.clearAffinityGrace(pending);
        released = true;
      }
    }
    if (released && wake) this.wakeWaiting();
    return released;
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

  private eligiblePreferredNode(task: RemoteTask): NodeRecord | undefined {
    const preferredId = task.preferredNodeId;
    if (!preferredId) return undefined;
    const node = this.nodes.get(preferredId);
    if (!node || Date.now() - node.seen >= this.staleAfterMs) return undefined;
    return this.accepts(node, task) ? node : undefined;
  }

  private hasEligiblePreferredNode(task: RemoteTask): boolean {
    return this.eligiblePreferredNode(task) !== undefined;
  }

  private canClaimNow(node: NodeRecord, pending: Pending): boolean {
    if (!this.accepts(node, pending.task)) return false;
    if (
      pending.task.preferredNodeId &&
      node.id !== pending.task.preferredNodeId &&
      pending.affinityGraceUntil !== undefined &&
      Date.now() < pending.affinityGraceUntil &&
      this.hasEligiblePreferredNode(pending.task)
    ) {
      return false;
    }
    if (node.role === 'primary' || node.id === pending.task.preferredNodeId) return true;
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
    this.clearPrimaryGrace(pending);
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

  private armAffinityGrace(pending: Pending): void {
    this.clearAffinityGrace(pending);
    const preferred = this.eligiblePreferredNode(pending.task);
    if (!preferred) return;
    const graceMs = Math.min(
      this.primaryGraceMs > 0 ? this.primaryGraceMs : DEFAULT_AFFINITY_GRACE_MS,
      DEFAULT_AFFINITY_GRACE_MS,
    );
    const remainingMs = this.staleAfterMs - (Date.now() - preferred.seen);
    const delayMs = Math.min(graceMs, Math.max(0, remainingMs));
    if (delayMs <= 0) return;
    pending.affinityGraceUntil = Date.now() + delayMs;
    pending.affinityGraceTimer = setTimeout(() => {
      pending.affinityGraceTimer = undefined;
      pending.affinityGraceUntil = undefined;
      if (this.pending.get(pending.task.id) !== pending || pending.claimedBy !== undefined) {
        return;
      }
      this.wakeWaiting();
    }, delayMs);
    pending.affinityGraceTimer.unref();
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

  private findClaimableTaskIndex(node: NodeRecord): number {
    let fallbackIndex = -1;
    for (let i = 0; i < this.queue.length; i += 1) {
      const task = this.queue[i]!;
      const pending = this.pending.get(task.id);
      if (!pending || !this.canClaimNow(node, pending)) continue;
      if (task.preferredNodeId === node.id) return i;
      if (fallbackIndex === -1) fallbackIndex = i;
    }
    return fallbackIndex;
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
    if (this.closed || signal?.aborted) {
      return Promise.resolve(undefined);
    }
    const node = this.register(nodeId, providers, capacity, networkClass, features, metadata);

    const ready = this.findClaimableTaskIndex(node);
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
          clearTimeout(pending.affinityGraceTimer);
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
        this.armAffinityGrace(pending);
        this.wakeWaiting();
      },
    );
  }

  private wakeWaiting(): void {
    for (;;) {
      if (!this.waiting.length || !this.queue.length) return;
      const preferredIds = new Set(
        this.queue.map((task) => task.preferredNodeId).filter((id): id is string => Boolean(id)),
      );
      const ordered = [...this.waiting].sort((a, b) => {
        const aPreferred = preferredIds.has(a.node.id) ? 0 : 1;
        const bPreferred = preferredIds.has(b.node.id) ? 0 : 1;
        if (aPreferred !== bPreferred) return aPreferred - bPreferred;
        return compareNodePriority(a.node, b.node);
      });
      let claimedAny = false;
      for (const waiter of ordered) {
        const waiterIndex = this.waiting.indexOf(waiter);
        if (waiterIndex === -1) continue;
        const index = this.findClaimableTaskIndex(waiter.node);
        if (index === -1) continue;

        const [task] = this.queue.splice(index, 1);
        this.waiting.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.cleanup?.();
        this.markClaimed(task!, waiter.node.id, false);
        waiter.resolve(task);
        claimedAny = true;
      }
      if (!claimedAny || !this.releaseStaleGraces(false)) return;
    }
  }

  private markClaimed(task: RemoteTask, nodeId: string, wake = true): void {
    const pending = this.pending.get(task.id);
    if (pending) {
      if (pending.unclaimedTimer) {
        clearTimeout(pending.unclaimedTimer);
        pending.unclaimedTimer = undefined;
      }
      this.clearPrimaryGrace(pending);
      this.clearAffinityGrace(pending);
      pending.claimedAt = Date.now();
      pending.claimedBy = nodeId;
      pending.onClaimed?.(nodeId);
      this.renew(pending);
      if (wake) this.releaseStaleGraces(true);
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
    const hasAlternative =
      silentNode !== undefined &&
      this.live(previous.networkClass).some(
        (node) =>
          node.id !== silentNode &&
          !previous.avoid?.includes(node.id) &&
          nodeSupportsProvider(node.providers, previous.providerId) &&
          this.nodeAllowedForTask(node, previous) &&
          needed.every((feature) => node.features.includes(feature)),
      );
    const avoid = hasAlternative
      ? [...new Set([...(previous.avoid ?? []), silentNode])]
      : previous.avoid;
    const { preferredNodeId: _droppedPreferred, ...previousWithoutPreferred } = previous;
    pending.task = {
      ...previousWithoutPreferred,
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
  return hasAlternativeNodeByStatus(registry, providerId, url, networkClass, tried, required);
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
