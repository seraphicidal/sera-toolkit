import type { MediaKind } from '@sera/contracts/types';

export interface BrowserRequestHeaders {
  readonly referer?: string;
  readonly origin?: string;
  readonly userAgent?: string;
}

export type BrowserMediaFormat = 'hls' | 'dash' | 'progressive' | 'audio';

export interface BrowserSniffedMedia {
  readonly url: string;
  readonly kind: Extract<MediaKind, 'video' | 'audio'>;
  readonly format: BrowserMediaFormat;
  readonly mimeType?: string;
  readonly contentLength?: number;
  readonly width?: number;
  readonly height?: number;
  readonly headers?: BrowserRequestHeaders;
  readonly source: 'network' | 'dom';
}

export interface BrowserSniffedEmbed {
  readonly url: string;
  readonly source: 'iframe';
}

export interface BrowserSniffResult {
  readonly title?: string;
  readonly thumbnail?: string;
  readonly drmProtected: boolean;
  readonly media: readonly BrowserSniffedMedia[];
  readonly embeds: readonly BrowserSniffedEmbed[];
  readonly unavailableReason?: 'disabled' | 'no-binary';
}

export interface CdpClient {
  readonly pageSessionId?: string;
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, listener: (params: Record<string, unknown>, sessionId?: string) => void): void;
  off(event: string, listener: (params: Record<string, unknown>, sessionId?: string) => void): void;
  close(): Promise<void>;
}

export interface BrowserSession {
  readonly cdp: CdpClient;
  readonly close: () => Promise<void>;
}

export interface BrowserLaunchRequest {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly userDataDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type BrowserLauncher = (request: BrowserLaunchRequest) => Promise<BrowserSession>;

export interface BrowserSniffOptions {
  readonly proxyUrl: string;
  readonly executablePath?: string;
  readonly enabled?: boolean;
  readonly timeoutMs?: number;
  readonly settleMs?: number;
  readonly maxConcurrent?: number;
  readonly noSandbox?: boolean;
  readonly allowPrivateAddresses?: boolean;
  readonly allowUrl?: (url: string | URL) => URL;
  readonly signal?: AbortSignal;
  readonly launcher?: BrowserLauncher;
}

export interface FindBrowserOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly exists?: (candidatePath: string) => boolean;
  readonly readdir?: (dirPath: string) => readonly string[];
}

export interface BuildChromiumArgsOptions {
  readonly proxyUrl: string;
  readonly userDataDir: string;
  readonly noSandbox?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly isRoot?: boolean;
}

export interface UrlPolicy {
  readonly allowPrivateAddresses?: boolean;
  readonly allowUrl?: (url: string | URL) => URL;
}

export interface TrackedRequest {
  url: string;
  method: string;
  resourceType?: string;
  headers?: BrowserRequestHeaders;
}

export interface CandidateRecord {
  url: string;
  kind: Extract<MediaKind, 'video' | 'audio'>;
  format: BrowserMediaFormat;
  mimeType?: string;
  contentLength?: number;
  width?: number;
  height?: number;
  headers?: BrowserRequestHeaders;
  source: 'network' | 'dom';
  order: number;
}

export interface DomSnapshot {
  readonly pageUrl?: string;
  readonly title?: string;
  readonly thumbnail?: string;
  readonly userAgent?: string;
  readonly drmObserved: boolean;
  readonly media: readonly {
    readonly url: string;
    readonly kind: 'video' | 'audio';
    readonly mimeType?: string;
    readonly width?: number;
    readonly height?: number;
  }[];
  readonly embeds: readonly string[];
}

export interface ValidatedProxy {
  readonly normalized: string;
  readonly host: string;
}
