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
import { urlExtension } from '../security/url.js';
import { MANIFEST_EXTENSIONS } from '../util/media-constants.js';
import type { NetworkClass } from './router.js';
import type { ResolvedMedia } from '../providers/types.js';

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

export interface RemoteFile {
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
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

const LAN_PLATFORMS = new Set(['android', 'ios', 'mobile']);
const LAN_FEATURE_TAGS = new Set(['lan', 'home-lan', 'android']);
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
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    decodedPath = parsed.pathname;
  }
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

export function compareNodePriority(
  a: { readonly role: NodeRole; readonly priority: number },
  b: { readonly role: NodeRole; readonly priority: number },
): number {
  const roleDiff = (a.role === 'primary' ? 0 : 1) - (b.role === 'primary' ? 0 : 1);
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

export function hasAlternativeNodeByStatus(
  registry: RemoteExtraction,
  providerId: string,
  url: string,
  networkClass: NetworkClass | undefined,
  tried: readonly string[],
  required: readonly NodeFeature[] = [],
): boolean {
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
