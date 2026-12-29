import { SeraError } from '../errors.js';
import type { ResolvedMedia } from '../providers/types.js';
import { classifyFailure, isDefinitive } from './failure.js';
import {
  hasAlternativeNodeByStatus,
  type NodeFeature,
  type RemoteExtraction,
} from './remote-policy.js';
import type { ExtractionBackend, NetworkClass, ResolveContext } from './router.js';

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
        !hasAlternativeNodeByStatus(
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
