import type { NodeNetworkClass, ProviderCapabilities, TaskRequester } from '@sera/contracts/types';
import { SeraError, seraError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { ResolvedMedia } from '../providers/types.js';
import { parseYoutubeCommunityUrl } from '../providers/youtube-post.js';
import { classifyFailure, isDefinitive, isEgressProblem, type FailureClass } from './failure.js';

export type NetworkClass = NodeNetworkClass;

export interface ResolveContext {
  readonly activityId?: string;
  readonly requester?: TaskRequester;
  readonly referer?: string;
  readonly hasResidentialFallback?: boolean;
  readonly onHandledBy?: (nodeId: string) => void;
}

const NETWORK_RANK: Record<NetworkClass, number> = {
  residential: 0,
  unknown: 1,
  datacenter: 2,
};

export interface ExtractionBackend {
  readonly id: string;
  readonly kind: 'local' | 'remote';
  readonly networkClass: NetworkClass;
  readonly providers: readonly string[];

  isHealthy(): boolean;

  resolve(
    url: URL,
    providerId: string,
    signal?: AbortSignal,
    context?: ResolveContext,
  ): Promise<
    | ResolvedMedia
    | {
        readonly media: ResolvedMedia;
        readonly rawInfoJson?: string;
        readonly rawInfoUrl?: string;
        readonly networkClass?: NetworkClass;
      }
  >;
}

export interface ExtractionOutcome {
  readonly media: ResolvedMedia;
  readonly backend: string;
  readonly handledBy?: string;
  readonly networkClass: NetworkClass;
  readonly remote: boolean;
  readonly fallbackUsed: boolean;
  readonly attempts: number;
  readonly firstFailure?: FailureClass;
  readonly rawInfoJson?: string;
  readonly rawInfoUrl?: string;
  readonly resolvedAt?: number;
}

interface RouterDependencies {
  readonly primary: ExtractionBackend;
  readonly logger: Logger;
  readonly fallbacks: () => readonly ExtractionBackend[];
  readonly capabilitiesOf: (providerId: string) => ProviderCapabilities | undefined;
  readonly preferRemote?: boolean;
  readonly circuitBreakerBaseMs?: number;
  readonly circuitBreakerMaxMs?: number;
  readonly now?: () => number;
  readonly authenticated?: (providerId: string) => ExtractionBackend | undefined;
  readonly lastResort?: (
    url: URL,
    providerId: string,
    signal?: AbortSignal,
    context?: ResolveContext,
  ) => Promise<
    | ResolvedMedia
    | { readonly media: ResolvedMedia; readonly rawInfoJson?: string; readonly rawInfoUrl?: string }
  >;
}

interface EgressCircuitState {
  openedUntil: number;
  streak: number;
  probing: boolean;
}

const DEFAULT_BREAKER_BASE_MS = 5 * 60_000;
const DEFAULT_BREAKER_MAX_MS = 15 * 60_000;

export class ExtractionRouter {
  private readonly egressBreaker = new Map<string, EgressCircuitState>();
  private readonly breakerBaseMs: number;
  private readonly breakerMaxMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: RouterDependencies) {
    this.breakerBaseMs = Math.max(0, deps.circuitBreakerBaseMs ?? DEFAULT_BREAKER_BASE_MS);
    this.breakerMaxMs = Math.max(
      this.breakerBaseMs,
      deps.circuitBreakerMaxMs ?? DEFAULT_BREAKER_MAX_MS,
    );
    this.now = deps.now ?? Date.now;
  }

  private recordPrimarySuccess(providerId: string): void {
    this.egressBreaker.delete(providerId);
  }

  private recordPrimaryEgressFailure(providerId: string): void {
    if (this.breakerBaseMs <= 0) return;
    const prev = this.egressBreaker.get(providerId);
    const streak = (prev?.streak ?? 0) + 1;
    const durationMs = Math.min(this.breakerMaxMs, this.breakerBaseMs * 2 ** (streak - 1));
    this.egressBreaker.set(providerId, {
      openedUntil: this.now() + durationMs,
      streak,
      probing: false,
    });
  }

  private shouldBypassPrimaryForCircuit(providerId: string): {
    readonly bypass: boolean;
    readonly isProbe: boolean;
  } {
    if (this.breakerBaseMs <= 0) return { bypass: false, isProbe: false };
    const entry = this.egressBreaker.get(providerId);
    if (!entry) return { bypass: false, isProbe: false };
    if (this.now() < entry.openedUntil) return { bypass: true, isProbe: false };
    if (entry.probing) return { bypass: true, isProbe: false };
    entry.probing = true;
    return { bypass: false, isProbe: true };
  }

  describe(): {
    id: string;
    kind: string;
    networkClass: NetworkClass;
    healthy: boolean;
    providers: readonly string[];
  }[] {
    return [this.deps.primary, ...this.deps.fallbacks()].map((backend) => ({
      id: backend.id,
      kind: backend.kind,
      networkClass: backend.networkClass,
      healthy: backend.isHealthy(),
      providers: backend.providers,
    }));
  }

  private plan(
    providerId: string,
    url?: URL,
  ): { readonly chain: ExtractionBackend[]; readonly isCircuitProbe: boolean } {
    const { primary } = this.deps;
    const capabilities = this.deps.capabilitiesOf(providerId);

    if (!capabilities?.residentialFallback) return { chain: [primary], isCircuitProbe: false };

    const remote = this.deps
      .fallbacks()
      .filter(
        (backend) =>
          backend.isHealthy() &&
          (backend.providers.length === 0 ||
            backend.providers.includes('*') ||
            backend.providers.includes('all') ||
            backend.providers.includes(providerId)),
      )
      .sort((a, b) => NETWORK_RANK[a.networkClass] - NETWORK_RANK[b.networkClass]);

    if (!remote.length) return { chain: [primary], isCircuitProbe: false };

    const isCloudCommunityPost =
      providerId === 'youtube' && url !== undefined && parseYoutubeCommunityUrl(url) !== undefined;
    const supportsCloud = capabilities.cloudExtraction || isCloudCommunityPost;
    const hasNonDatacenterRemote = remote.some((backend) => backend.networkClass !== 'datacenter');

    if (this.deps.preferRemote !== false) {
      return { chain: [...remote, primary], isCircuitProbe: false };
    }

    if (!supportsCloud && primary.networkClass === 'datacenter' && hasNonDatacenterRemote) {
      return { chain: [...remote, primary], isCircuitProbe: false };
    }

    if (hasNonDatacenterRemote) {
      const circuit = this.shouldBypassPrimaryForCircuit(providerId);
      if (circuit.bypass) {
        return { chain: [...remote, primary], isCircuitProbe: false };
      }
      return { chain: [primary, ...remote], isCircuitProbe: circuit.isProbe };
    }

    return { chain: [primary, ...remote], isCircuitProbe: false };
  }

  private shouldEscalate(
    failure: FailureClass,
    from: ExtractionBackend,
    to: ExtractionBackend,
    errorCode?: string,
  ): boolean {
    if (isEgressProblem(failure)) return to.networkClass !== from.networkClass;
    if (failure === 'STREAM_403') {
      return to.networkClass === 'residential' && from.networkClass !== 'residential';
    }
    if (
      from.kind === 'local' &&
      from.networkClass !== 'residential' &&
      to.networkClass === 'residential' &&
      (failure === 'RATE_LIMITED' ||
        (failure === 'LOGIN_REQUIRED' && errorCode !== 'PROVIDER_AUTH_REQUIRED') ||
        failure === 'EXTRACTOR_BUG')
    ) {
      return true;
    }
    if (from.kind === 'remote') {
      return (
        failure === 'NETWORK_ERROR' ||
        failure === 'UPSTREAM_TIMEOUT' ||
        errorCode === 'PROVIDER_UNAVAILABLE'
      );
    }
    return false;
  }

  private async lastResort(
    url: URL,
    providerId: string,
    failure: FailureClass,
    signal?: AbortSignal,
    context?: ResolveContext,
  ): Promise<{ media: ResolvedMedia; rawInfoJson?: string; rawInfoUrl?: string } | undefined> {
    if (!this.deps.lastResort || isDefinitive(failure) || failure === 'OUTPUT_ERROR') {
      return undefined;
    }
    try {
      const res = await this.deps.lastResort(url, providerId, signal, context);
      if (!res) return undefined;
      return 'media' in res
        ? {
            media: res.media,
            ...(res.rawInfoJson ? { rawInfoJson: res.rawInfoJson } : {}),
            ...(res.rawInfoUrl ? { rawInfoUrl: res.rawInfoUrl } : {}),
          }
        : { media: res };
    } catch (error) {
      if (signal?.aborted || SeraError.from(error).code === 'CANCELLED') {
        throw SeraError.from(error);
      }
      return undefined;
    }
  }

  private async withAccount(
    url: URL,
    providerId: string,
    failure: FailureClass,
    signal?: AbortSignal,
    context?: ResolveContext,
  ): Promise<
    | {
        media: ResolvedMedia;
        backend: string;
        handledBy?: string;
        networkClass: NetworkClass;
        rawInfoJson?: string;
        rawInfoUrl?: string;
      }
    | undefined
  > {
    if (isDefinitive(failure) || failure === 'OUTPUT_ERROR') return undefined;
    const backend = this.deps.authenticated?.(providerId);
    if (!backend?.isHealthy()) return undefined;
    let handledBy: string | undefined;
    const accountContext: ResolveContext = {
      ...(context?.activityId ? { activityId: context.activityId } : {}),
      ...(context?.requester ? { requester: context.requester } : {}),
      ...(context?.referer ? { referer: context.referer } : {}),
      onHandledBy: (nodeId) => {
        handledBy = nodeId;
      },
    };
    try {
      const outcome = await backend.resolve(url, providerId, signal, accountContext);
      const media = 'media' in outcome ? outcome.media : outcome;
      const rawInfoJson = 'rawInfoJson' in outcome ? outcome.rawInfoJson : undefined;
      const rawInfoUrl = 'rawInfoUrl' in outcome ? outcome.rawInfoUrl : undefined;
      const networkClass =
        'networkClass' in outcome && outcome.networkClass
          ? outcome.networkClass
          : backend.networkClass;
      if (handledBy) {
        context?.onHandledBy?.(handledBy);
      }
      this.deps.logger.info(
        { provider: providerId, backend: backend.id, items: media.items.length },
        'extraction succeeded on a node holding an account',
      );
      return {
        media,
        backend: backend.id,
        ...(handledBy ? { handledBy } : {}),
        networkClass,
        ...(rawInfoJson ? { rawInfoJson } : {}),
        ...(rawInfoUrl ? { rawInfoUrl } : {}),
      };
    } catch (error) {
      rethrowIfCancelled(error, signal);
      const failed = classifyFailure(error);
      this.deps.logger.warn(
        { provider: providerId, backend: backend.id, failureClass: failed },
        'the node holding an account could not read it either',
      );
      if (isDefinitive(failed)) {
        if (handledBy) {
          context?.onHandledBy?.(handledBy);
        }
        throw SeraError.from(error);
      }
      return undefined;
    }
  }

  async resolve(
    url: URL,
    providerId: string,
    signal?: AbortSignal,
    context?: ResolveContext,
  ): Promise<ExtractionOutcome> {
    const { logger } = this.deps;
    const { chain, isCircuitProbe } = this.plan(providerId, url);
    const hasResidentialFallback = chain.some(
      (backend) => backend.kind === 'remote' && backend.networkClass === 'residential',
    );
    let primarySawEgressFailure = false;

    let firstError: unknown;
    let firstFailure: FailureClass | undefined;
    let firstHandledBy: string | undefined;

    try {
      for (const [index, backend] of chain.entries()) {
        if (signal?.aborted) throw seraError('CANCELLED');
        let handledBy: string | undefined = backend.kind === 'local' ? 'server' : undefined;
        const backendContext: ResolveContext = {
          ...(context?.activityId ? { activityId: context.activityId } : {}),
          ...(context?.requester ? { requester: context.requester } : {}),
          ...(context?.referer ? { referer: context.referer } : {}),
          ...(backend.kind === 'local' && hasResidentialFallback
            ? { hasResidentialFallback: true }
            : {}),
          onHandledBy: (nodeId) => {
            handledBy = nodeId;
            context?.onHandledBy?.(nodeId);
          },
        };
        if (backend.kind === 'local') {
          context?.onHandledBy?.('server');
        }
        try {
          const outcome = await backend.resolve(url, providerId, signal, backendContext);
          if (backend.kind === 'local') {
            this.recordPrimarySuccess(providerId);
          } else if (primarySawEgressFailure) {
            this.recordPrimaryEgressFailure(providerId);
          }
          const media = 'media' in outcome ? outcome.media : outcome;
          const rawInfoJson = 'rawInfoJson' in outcome ? outcome.rawInfoJson : undefined;
          const rawInfoUrl = 'rawInfoUrl' in outcome ? outcome.rawInfoUrl : undefined;
          if (media.metadata?.degraded) {
            try {
              const upgraded = await this.withAccount(
                url,
                providerId,
                'LOGIN_REQUIRED',
                signal,
                context,
              );
              if (upgraded && !upgraded.media.metadata?.degraded) {
                return {
                  media: upgraded.media,
                  backend: upgraded.backend,
                  ...(upgraded.handledBy ? { handledBy: upgraded.handledBy } : {}),
                  networkClass: upgraded.networkClass,
                  remote: true,
                  fallbackUsed: true,
                  attempts: index + 2,
                  ...(firstFailure ? { firstFailure } : {}),
                  ...(upgraded.rawInfoJson ? { rawInfoJson: upgraded.rawInfoJson } : {}),
                  ...(upgraded.rawInfoUrl ? { rawInfoUrl: upgraded.rawInfoUrl } : {}),
                  resolvedAt: Date.now(),
                };
              }
            } catch (upgradeError) {
              rethrowIfCancelled(upgradeError, signal);
            }
            if (handledBy) {
              context?.onHandledBy?.(handledBy);
            }
          }
          if (index > 0) {
            logger.info(
              {
                provider: providerId,
                backend: backend.id,
                networkClass: backend.networkClass,
                firstFailure,
                fallbackUsed: true,
                items: media.items.length,
              },
              'extraction succeeded on a fallback backend',
            );
            return {
              media,
              backend: backend.id,
              ...(handledBy ? { handledBy } : {}),
              networkClass: backend.networkClass,
              remote: backend.kind === 'remote',
              fallbackUsed: true,
              attempts: index + 1,
              ...(firstFailure ? { firstFailure } : {}),
              ...(rawInfoJson ? { rawInfoJson } : {}),
              ...(rawInfoUrl ? { rawInfoUrl } : {}),
              resolvedAt: Date.now(),
            };
          }
          return {
            media,
            backend: backend.id,
            ...(handledBy ? { handledBy } : {}),
            networkClass: backend.networkClass,
            remote: backend.kind === 'remote',
            fallbackUsed: false,
            attempts: 1,
            ...(rawInfoJson ? { rawInfoJson } : {}),
            ...(rawInfoUrl ? { rawInfoUrl } : {}),
            resolvedAt: Date.now(),
          };
        } catch (error) {
          rethrowIfCancelled(error, signal);
          const failure = classifyFailure(error);
          const errorCode = SeraError.from(error).code;
          if (
            backend.kind === 'local' &&
            (isEgressProblem(failure) ||
              (failure === 'STREAM_403' && backend.networkClass !== 'residential'))
          ) {
            primarySawEgressFailure = true;
          }
          if (index === 0) {
            firstError = error;
            firstFailure = failure;
            firstHandledBy = handledBy;
          }

          const next = chain[index + 1];
          if (!next || !this.shouldEscalate(failure, backend, next, errorCode)) {
            const signedIn = await this.withAccount(url, providerId, failure, signal, context);
            if (signedIn) {
              return {
                media: signedIn.media,
                backend: signedIn.backend,
                ...(signedIn.handledBy ? { handledBy: signedIn.handledBy } : {}),
                networkClass: signedIn.networkClass,
                remote: true,
                fallbackUsed: true,
                attempts: index + 2,
                ...(firstFailure ? { firstFailure } : {}),
                ...(signedIn.rawInfoJson ? { rawInfoJson: signedIn.rawInfoJson } : {}),
                ...(signedIn.rawInfoUrl ? { rawInfoUrl: signedIn.rawInfoUrl } : {}),
                resolvedAt: Date.now(),
              };
            }
            const salvaged = await this.lastResort(url, providerId, failure, signal, context);
            if (salvaged) {
              context?.onHandledBy?.('server');
              logger.info(
                {
                  provider: providerId,
                  backend: 'degraded',
                  firstFailure,
                  fallbackUsed: true,
                  items: salvaged.media.items.length,
                },
                'every backend refused; returning a lesser public representation',
              );
              return {
                media: salvaged.media,
                backend: 'degraded',
                handledBy: 'server',
                networkClass: backend.networkClass,
                remote: false,
                fallbackUsed: true,
                attempts: index + 2,
                ...(firstFailure ? { firstFailure } : {}),
                ...(salvaged.rawInfoJson ? { rawInfoJson: salvaged.rawInfoJson } : {}),
                ...(salvaged.rawInfoUrl ? { rawInfoUrl: salvaged.rawInfoUrl } : {}),
                resolvedAt: Date.now(),
              };
            }

            logger.info(
              {
                provider: providerId,
                backend: backend.id,
                networkClass: backend.networkClass,
                failureClass: failure,
                fallbackUsed: index > 0,
                fallbackAvailable: chain.length > 1,
              },
              'extraction failed with no useful alternative',
            );
            const reportCurrent = isDefinitive(failure);
            if (!reportCurrent && index > 0 && firstHandledBy && firstHandledBy !== handledBy) {
              context?.onHandledBy?.(firstHandledBy);
            }
            throw SeraError.from(reportCurrent ? error : (firstError ?? error));
          }

          logger.warn(
            {
              provider: providerId,
              backend: backend.id,
              networkClass: backend.networkClass,
              failureClass: failure,
              escalatingTo: next.id,
            },
            'extraction failed, escalating to another network',
          );
        }
      }
    } finally {
      if (isCircuitProbe) {
        const entry = this.egressBreaker.get(providerId);
        if (entry?.probing) {
          entry.probing = false;
        }
      }
    }

    throw SeraError.from(firstError ?? new Error('no extraction backend was available'));
  }
}

function rethrowIfCancelled(error: unknown, signal?: AbortSignal): void {
  const sera = SeraError.from(error);
  if (sera.code === 'CANCELLED') throw sera;
  if (signal?.aborted) throw seraError('CANCELLED', { cause: error });
}
