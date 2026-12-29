import type { NodeFeature } from '../extract/remote.js';
import type { SubtitleTrack } from '@sera/contracts/types';
import type {
  ContainerFormat,
  MediaInfoType,
  MediaKind,
  ProviderCapabilities,
} from '@sera/contracts/types';
import type { ConversionSpec } from '../convert/ffmpeg.js';
import type { Dispatcher } from 'undici';
import type { EngineConfig } from '../config.js';
import type { Logger } from '../logging.js';
import type { OpenResponse } from '../security/http.js';
import { validateProviderUrl, type ProviderUrlValidationOptions } from '../security/url.js';
import type { BrowserSniffResult } from '../extract/browser.js';
import type { YtdlpInfo } from '../extract/ytdlp-types.js';

export interface FetchHeaders {
  readonly referer?: string;
  readonly origin?: string;
  readonly userAgent?: string;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]{1,512}$/;

export function sanitizeFetchHeaders(
  raw: unknown,
  options: ProviderUrlValidationOptions = {},
): FetchHeaders | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;

  let referer: string | undefined;
  if (typeof candidate.referer === 'string') {
    const trimmed = candidate.referer.trim();
    if (trimmed && trimmed.length <= 2048 && !CONTROL_CHAR_RE.test(trimmed)) {
      const valid = validateProviderUrl(trimmed, options);
      if (valid) {
        try {
          const parsed = new URL(valid);
          parsed.hash = '';
          referer = parsed.toString();
        } catch {
          referer = undefined;
        }
      }
    }
  }

  let origin: string | undefined;
  if (typeof candidate.origin === 'string') {
    const trimmed = candidate.origin.trim();
    if (trimmed && trimmed.length <= 512 && !CONTROL_CHAR_RE.test(trimmed)) {
      const valid = validateProviderUrl(trimmed, options);
      if (valid) {
        try {
          const parsed = new URL(valid);
          if (parsed.origin && parsed.origin !== 'null') {
            origin = parsed.origin;
          }
        } catch {
          origin = undefined;
        }
      }
    }
  }

  let userAgent: string | undefined;
  if (typeof candidate.userAgent === 'string') {
    const trimmed = candidate.userAgent.trim();
    if (
      trimmed &&
      PRINTABLE_ASCII_RE.test(trimmed) &&
      !CONTROL_CHAR_RE.test(trimmed) &&
      !trimmed.startsWith('-')
    ) {
      userAgent = trimmed;
    }
  }

  if (!referer && !origin && !userAgent) return undefined;
  return {
    ...(referer ? { referer } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

export function toRequestHeaders(
  headers: FetchHeaders | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  if (headers.referer) out.referer = headers.referer;
  if (headers.origin) out.origin = headers.origin;
  if (headers.userAgent) out['user-agent'] = headers.userAgent;
  return Object.keys(out).length ? out : undefined;
}

export interface MediaProvider {
  readonly id: string;
  readonly label: string;
  readonly hosts: readonly string[];
  readonly priority: number;

  readonly capabilities: ProviderCapabilities;
  readonly nodeSession?: NodeFeature;
  readonly withNodeSession?: Partial<ProviderCapabilities>;

  canHandle(url: URL, host: string): boolean;

  normalize?(url: URL): URL;

  resolve(url: URL, context: ProviderContext): Promise<ResolvedMedia>;

  close?(): Promise<void> | void;
}

export interface ProviderContext {
  readonly config: EngineConfig;
  readonly logger: Logger;
  readonly signal?: AbortSignal;
  readonly allowDegraded?: boolean;
  readonly hasResidentialFallback?: boolean;
  readonly referer?: string;
  readonly resetRawInfo?: () => void;
  readonly probe: (
    url: string,
    options?: {
      readonly playlist?: boolean;
      readonly flatPlaylist?: boolean;
      readonly extractorArgs?: readonly string[];
      readonly timeoutMs?: number;
      readonly proxy?: string;
      readonly useExtractors?: string;
      readonly maxEntries?: number;
      readonly headers?: FetchHeaders;
    },
  ) => Promise<YtdlpInfo>;
  readonly fetchText: (
    url: URL,
    maxBytes?: number,
    options?: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly keepCookies?: boolean;
      readonly timeoutMs?: number;
    },
  ) => Promise<{ body: string; url: string }>;
  readonly head: (
    url: URL,
    options?: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
    },
  ) => Promise<{
    status: number;
    contentType?: string;
    contentLength?: number;
    contentDisposition?: string;
    usedRangeFallback?: boolean;
    url: string;
  }>;
  readonly open?: (
    url: URL,
    options?: {
      readonly method?: 'GET' | 'HEAD';
      readonly followRedirects?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly headers?: Readonly<Record<string, string>>;
    },
  ) => Promise<OpenResponse>;
  readonly allowUrl?: (url: string | URL) => URL;
  readonly egressProxy?: (target: URL | string, upstreamProxy?: string) => Promise<string>;
  readonly dispatcher?: Dispatcher;
  readonly resolveEmbedded?: (
    url: URL,
    options?: { readonly referer?: string },
  ) => Promise<ResolvedMedia | undefined>;
  readonly sniffPage?: (url: URL) => Promise<BrowserSniffResult>;
}

export type FetchPlan =
  | {
      readonly via: 'ytdlp';
      readonly selector: string;
      readonly merge?: ContainerFormat;
      readonly audio?: { readonly format: string; readonly quality?: string };
      readonly remux?: ContainerFormat;
      readonly extractorArgs?: readonly string[];
      readonly target?: string;
      readonly useExtractors?: string;
      readonly headers?: FetchHeaders;
    }
  | {
      readonly via: 'direct';
      readonly url: string;
      readonly headers?: FetchHeaders;
    };

export interface DownloadPlan {
  readonly kind: Exclude<MediaKind, 'unknown'>;
  readonly container: ContainerFormat;
  readonly label: string;
  readonly detail?: string;
  readonly directUrl?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly audioBitrateKbps?: number;
  readonly videoCodec?: string;
  readonly audioCodec?: string;
  readonly filesizeBytes?: number;
  readonly filesizeIsApproximate?: boolean;
  readonly requiresConversion: boolean;
  readonly recommended: boolean;
  readonly fetch: FetchPlan;
  readonly convert?: ConversionSpec;
}

export interface ResolvedItem {
  readonly sourceId?: string;
  readonly index: number;
  readonly kind: MediaKind;
  readonly title?: string;
  readonly thumbnailUrl?: string;
  readonly thumbnailFallbackUrl?: string;
  readonly subtitles?: readonly SubtitleTrack[];
  readonly tags?: { readonly artist?: string; readonly album?: string; readonly track?: string };
  readonly width?: number;
  readonly height?: number;
  readonly duration?: number;
  readonly container?: ContainerFormat;
  readonly filesizeBytes?: number;
  readonly isLive?: boolean;
  readonly plans: readonly DownloadPlan[];
}

export interface ResolvedMedia {
  readonly provider: string;
  readonly providerLabel: string;
  readonly url: string;
  readonly type: MediaInfoType;
  readonly title: string;
  readonly description?: string;
  readonly author?: string;
  readonly authorUrl?: string;
  readonly thumbnailUrl?: string;
  readonly duration?: number;
  readonly createdAt?: string;
  readonly items: readonly ResolvedItem[];
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  readonly remoteBackend?: string;
  readonly preferredNodeId?: string;
}

export function planKey(plan: DownloadPlan): string {
  return `${plan.kind}/${plan.container}/${plan.label}`;
}
