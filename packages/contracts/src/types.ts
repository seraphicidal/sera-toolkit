export const SERA_VERSION = '2.0.1';

export type MediaKind = 'video' | 'audio' | 'image' | 'gif' | 'file' | 'unknown';

export type MediaInfoType = 'single' | 'collection' | 'playlist';

export type ContainerFormat =
  | 'mp4'
  | 'webm'
  | 'mov'
  | 'mkv'
  | 'mp3'
  | 'm4a'
  | 'aac'
  | 'opus'
  | 'ogg'
  | 'wav'
  | 'flac'
  | 'gif'
  | 'jpg'
  | 'png'
  | 'webp'
  | 'avif'
  | 'pdf'
  | 'iso'
  | 'tar'
  | '7z'
  | 'apk'
  | 'dmg'
  | 'exe'
  | 'epub'
  | 'zip'
  | 'bin';

export interface DownloadOption {
  readonly id: string;
  readonly itemId: string;
  readonly kind: Exclude<MediaKind, 'unknown'>;
  readonly container: ContainerFormat;
  readonly label: string;
  readonly detail?: string;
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
  readonly streamUrl?: string;
}

export interface MediaItem {
  readonly id: string;
  readonly index: number;
  readonly kind: MediaKind;
  readonly title?: string;
  readonly thumbnail?: string;
  readonly width?: number;
  readonly height?: number;
  readonly duration?: number;
  readonly container?: ContainerFormat;
  readonly filesizeBytes?: number;
  readonly isLive?: boolean;
  readonly subtitles?: readonly SubtitleTrack[];
  readonly options: readonly DownloadOption[];
}

export interface MediaInfo {
  readonly id: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly url: string;
  readonly type: MediaInfoType;
  readonly title: string;
  readonly description?: string;
  readonly author?: string;
  readonly authorUrl?: string;
  readonly thumbnail?: string;
  readonly duration?: number;
  readonly createdAt?: string;
  readonly items: readonly MediaItem[];
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  readonly expiresIn: number;
}

export type JobState =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'merging'
  | 'converting'
  | 'packaging'
  | 'finalizing'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'expired';

export const TERMINAL_JOB_STATES = ['ready', 'failed', 'cancelled', 'expired'] as const;

export type TerminalJobState = (typeof TERMINAL_JOB_STATES)[number];

export function isTerminalJobState(state: JobState): state is TerminalJobState {
  return (TERMINAL_JOB_STATES as readonly string[]).includes(state);
}

export interface JobProgress {
  readonly percent: number;
  readonly bytesDownloaded?: number;
  readonly bytesTotal?: number;
  readonly speedBytesPerSecond?: number;
  readonly etaSeconds?: number;
  readonly currentFile?: number;
  readonly totalFiles?: number;
}

export interface JobResultFile {
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly downloadPath: string;
}

export interface JobDelivery {
  readonly backend: string;
  readonly substituted?: readonly { readonly requested: string; readonly actual: string }[];
}

export interface JobResult {
  readonly downloadPath: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly isArchive: boolean;
  readonly files?: readonly JobResultFile[];
  readonly expiresAt: string;
  readonly delivery?: JobDelivery;
}

export type ErrorCode =
  | 'INVALID_URL'
  | 'VALIDATION_ERROR'
  | 'FORBIDDEN'
  | 'UNSUPPORTED_SOURCE'
  | 'PRIVATE_CONTENT'
  | 'MEDIA_UNAVAILABLE'
  | 'GEO_RESTRICTED'
  | 'AGE_RESTRICTED'
  | 'LOGIN_REQUIRED'
  | 'SOURCE_BLOCKED'
  | 'PROVIDER_AUTH_REQUIRED'
  | 'PROVIDER_CONFIGURATION_ERROR'
  | 'ROBOTS_DISALLOWED'
  | 'DRM_PROTECTED'
  | 'LIVE_IN_PROGRESS'
  | 'RATE_LIMITED'
  | 'PROVIDER_UNAVAILABLE'
  | 'NETWORK_ERROR'
  | 'TOO_LARGE'
  | 'TOO_LONG'
  | 'CONVERSION_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'BLOCKED_ADDRESS'
  | 'QUEUE_FULL'
  | 'INTERNAL';

export interface JobError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly hint?: string;
  readonly retryable: boolean;
}

export interface Job {
  readonly id: string;
  readonly state: JobState;
  readonly step: string;
  readonly progress: JobProgress;
  readonly provider: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly result?: JobResult;
  readonly error?: JobError;
}

export interface ResolveRequest {
  readonly url: string;
}

export interface ImportedCandidate {
  readonly url?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface ImportedPostNode {
  readonly id?: string;
  readonly code?: string;
  readonly media_type?: number;
  readonly carousel_media?: readonly ImportedPostNode[];
  readonly image_versions2?: { readonly candidates?: readonly ImportedCandidate[] };
  readonly video_versions?: readonly ImportedCandidate[];
  readonly video_duration?: number;
  readonly accessibility_caption?: string;
  readonly user?: { readonly username?: string; readonly full_name?: string };
  readonly caption?: { readonly text?: string };
}

export interface ImportRequest {
  readonly url: string;
  readonly node: ImportedPostNode;
}

export type PackagingMode = 'auto' | 'zip' | 'individual';

export interface CreateJobRequest {
  readonly infoId: string;
  readonly optionIds: readonly string[];
  readonly packaging?: PackagingMode;
  readonly filename?: string;
  readonly trim?: TrimRequest;
  readonly subtitles?: SubtitleRequest;
}

export interface SubtitleTrack {
  readonly lang: string;
  readonly label: string;
  readonly auto: boolean;
}

export type SubtitleFormat = 'srt' | 'vtt' | 'embed';

export interface SubtitleRequest {
  readonly lang: string;
  readonly auto?: boolean;
  readonly format: SubtitleFormat;
  readonly only?: boolean;
}

export const SUBTITLE_EMBED_CONTAINERS: readonly ContainerFormat[] = ['mp4', 'mkv', 'webm'];

export interface TrimRequest {
  readonly start?: string;
  readonly end?: string;
}

export interface TrimRange {
  readonly start: number;
  readonly end?: number;
}

export const TIMECODE_PATTERN = /^(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)$/;

export function parseTimecode(text: string): number | undefined {
  const match = TIMECODE_PATTERN.exec(text.trim());
  if (!match) return undefined;
  const [, hours, minutes, seconds] = match;
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

export function formatTimecode(totalSeconds: number): string {
  const whole = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = String(whole % 60).padStart(2, '0');
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

export const MIN_TRIM_SECONDS = 1;

export function checkTrim(
  trim: TrimRequest,
  durationSeconds?: number,
):
  | { readonly ok: true; readonly range: TrimRange }
  | { readonly ok: false; readonly message: string } {
  const start = trim.start?.trim() ? parseTimecode(trim.start) : 0;
  const end = trim.end?.trim() ? parseTimecode(trim.end) : undefined;
  if (start === undefined || (trim.end?.trim() && end === undefined)) {
    return { ok: false, message: 'Use m:ss or h:mm:ss for the trim times.' };
  }
  if (!trim.start?.trim() && !trim.end?.trim()) {
    return { ok: false, message: 'Give a start or an end time to trim.' };
  }
  const known = durationSeconds !== undefined && durationSeconds > 0;
  if (known && start >= durationSeconds) {
    return {
      ok: false,
      message: `The start is past the end of the media (${formatTimecode(durationSeconds)}).`,
    };
  }
  if (known && end !== undefined && end > Math.ceil(durationSeconds) + 1) {
    return {
      ok: false,
      message: `The end is past the end of the media (${formatTimecode(durationSeconds)}).`,
    };
  }
  const clippedEnd = known && end !== undefined ? Math.min(end, durationSeconds) : end;
  const effectiveEnd = clippedEnd ?? (known ? durationSeconds : undefined);
  if (effectiveEnd !== undefined && effectiveEnd - start < MIN_TRIM_SECONDS) {
    return { ok: false, message: 'The start has to come before the end.' };
  }
  if (start === 0 && (clippedEnd === undefined || (known && clippedEnd >= durationSeconds))) {
    return { ok: false, message: 'That keeps the whole thing; there is nothing to trim.' };
  }
  return {
    ok: true,
    range: {
      start,
      ...(clippedEnd !== undefined && !(known && clippedEnd >= durationSeconds)
        ? { end: clippedEnd }
        : {}),
    },
  };
}

export function trimSuffix(range: TrimRange, durationSeconds?: number): string {
  const part = (seconds: number) => {
    const whole = Math.round(seconds);
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = whole % 60;
    return h
      ? `${h}h${String(m).padStart(2, '0')}m${String(s).padStart(2, '0')}s`
      : `${m}m${String(s).padStart(2, '0')}s`;
  };
  const end = range.end ?? durationSeconds;
  return `-trim-${part(range.start)}${end !== undefined ? `-${part(end)}` : '-end'}`;
}

export type JobEvent =
  | { readonly type: 'state'; readonly job: Job }
  | { readonly type: 'progress'; readonly job: Job }
  | { readonly type: 'done'; readonly job: Job }
  | { readonly type: 'error'; readonly job?: Job; readonly message?: string }
  | { readonly type: 'ping' };

export interface ProviderCapabilities {
  readonly video: boolean;
  readonly image: boolean;
  readonly audio: boolean;
  readonly audioExtraction: boolean;
  readonly carousel: boolean;
  readonly gallery: boolean;
  readonly gif: boolean;
  readonly live: boolean;

  readonly authenticatedMode: boolean;
  readonly requiresOauth: boolean;

  readonly residentialFallback: boolean;
  readonly cloudExtraction: boolean;

  readonly browserImport: boolean;

  readonly authRequiredFor?: readonly string[];
}

export interface ProviderSummary {
  readonly id: string;
  readonly label: string;
  readonly hosts: readonly string[];
  readonly status: 'ok' | 'degraded' | 'unavailable';
  readonly capabilities: ProviderCapabilities;
}

export interface NodeAvailability {
  readonly enabled: boolean;
  readonly totalNodes: number;
  readonly healthyNodes: number;
  readonly residentialNodes: number;
  readonly primaryNodes?: number;
  readonly backupNodes?: number;
  readonly features: readonly string[];
  readonly providers: readonly string[];
}

export interface ServiceInfo {
  readonly name: string;
  readonly version: string;
  readonly providers: readonly ProviderSummary[];
  readonly limits: {
    readonly maxFilesizeBytes: number;
    readonly maxDurationSeconds: number;
    readonly maxItemsPerJob: number;
    readonly retentionSeconds: number;
  };
  readonly nodeAvailability?: NodeAvailability;
}

export interface HealthCheck {
  readonly name: string;
  readonly status: 'ok' | 'error';
  readonly detail?: string;
}

export interface HealthReport {
  readonly status: 'ok' | 'degraded' | 'error';
  readonly version: string;
  readonly uptimeSeconds: number;
  readonly checks: readonly HealthCheck[];
}

export interface ApiErrorBody {
  readonly error: JobError;
}

export type LegalReportCategory = 'copyright' | 'malware' | 'illegal_content' | 'other';

export interface LegalReportRequest {
  readonly targetUrl: string;
  readonly category: LegalReportCategory;
  readonly explanation: string;
  readonly notifierName: string;
  readonly notifierOrganization?: string;
  readonly notifierEmail: string;
  readonly goodFaithConfirmed: true;
}

export interface LegalReportResponse {
  readonly reportId: string;
  readonly receivedAt: string;
  readonly status: 'received' | 'action_taken';
  readonly mitigated?: boolean;
}

export type NodeNetworkClass = 'datacenter' | 'residential' | 'unknown';

export type NodeTransport = 'wifi' | 'cellular' | 'other';

export type NodeRole = 'primary' | 'backup';

export type NodeFeature = 'trim' | 'subtitles' | 'items' | 'instagram-session';

export type RemoteTaskKind = 'resolve' | 'job';

export interface RemoteTaskItem {
  readonly index: number;
  readonly sourceId?: string;
}

export interface RemoteTaskSubtitles {
  readonly lang: string;
  readonly auto: boolean;
  readonly format: SubtitleFormat;
  readonly only: boolean;
}

export interface TaskRequester {
  readonly ip: string;
  readonly place?: string;
  readonly countryCode?: string;
}

export type TaskActivityStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TaskActivityEntry {
  readonly id: string;
  readonly kind: RemoteTaskKind;
  readonly status: TaskActivityStatus;
  readonly provider: string;
  readonly targetHost?: string;
  readonly url?: string;
  readonly ip: string;
  readonly place?: string;
  readonly countryCode?: string;
  readonly handledBy?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly durationMs?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TaskActivityResponse {
  readonly entries: readonly TaskActivityEntry[];
}

export interface RemoteTask {
  readonly id: string;
  readonly kind: RemoteTaskKind;
  readonly url: string;
  readonly providerId: string;
  readonly networkClass?: NodeNetworkClass;
  readonly planKeys?: readonly string[];
  readonly items?: readonly RemoteTaskItem[];
  readonly filename?: string;
  readonly trim?: TrimRange;
  readonly requires?: readonly NodeFeature[];
  readonly avoid?: readonly string[];
  readonly subtitles?: RemoteTaskSubtitles;
  readonly activityId?: string;
  readonly requester?: TaskRequester;
  readonly createdAt: number;
}

export type NodeNetworkScope = 'lan' | 'isolated' | 'public';

export interface ExtractionNodeClaim {
  readonly nodeId: string;
  readonly providers: readonly string[];
  readonly capacity: number;
  readonly networkClass: NodeNetworkClass;
  readonly features: readonly string[];
  readonly transport?: NodeTransport;
  readonly role?: NodeRole;
  readonly priority?: number;
  readonly platform?: string;
  readonly lan?: boolean;
  readonly networkScope?: NodeNetworkScope;
  readonly acceptKinds?: readonly RemoteTaskKind[];
  readonly appVersion?: string;
  readonly ytdlpVersion?: string;
  readonly ffmpegVersion?: string;
}

export interface ExtractionNodeDisconnect {
  readonly nodeId: string;
}

export interface ExtractionNodeDispatch {
  readonly kind: RemoteTaskKind;
  readonly url: string;
  readonly providerId: string;
  readonly planKeys?: readonly string[];
  readonly items?: readonly RemoteTaskItem[];
  readonly filename?: string;
  readonly networkClass?: NodeNetworkClass;
  readonly trim?: TrimRange;
  readonly requires?: readonly NodeFeature[];
  readonly avoid?: readonly string[];
  readonly subtitles?: RemoteTaskSubtitles;
  readonly activityId?: string;
  readonly requester?: TaskRequester;
}

export interface RemoteProgress {
  readonly percent: number;
  readonly step: string;
  readonly bytesDownloaded?: number;
  readonly bytesTotal?: number;
  readonly speedBytesPerSecond?: number;
  readonly etaSeconds?: number;
}

export interface ExtractionNodeFailed {
  readonly code: string;
  readonly message?: string;
  readonly detail?: string;
}

export interface NodeStatus {
  readonly id: string;
  readonly providers: readonly string[];
  readonly networkClass: NodeNetworkClass;
  readonly capacity: number;
  readonly features?: readonly string[];
  readonly transport?: NodeTransport;
  readonly role?: NodeRole;
  readonly priority?: number;
  readonly appVersion?: string;
  readonly ytdlpVersion?: string;
  readonly ffmpegVersion?: string;
  readonly platform?: string;
  readonly lan?: boolean;
  readonly inFlight: number;
  readonly lastSeenMs: number;
  readonly healthy: boolean;
}

export interface RemoteResolvedFetchHeaders {
  readonly referer?: string;
  readonly origin?: string;
  readonly userAgent?: string;
}

export type RemoteResolvedFetchPlan =
  | {
      readonly via: 'ytdlp';
      readonly selector: string;
      readonly merge?: 'mp4' | 'webm' | 'mkv' | 'mov';
      readonly audio?: {
        readonly format: 'mp3' | 'm4a' | 'aac' | 'opus' | 'ogg' | 'wav' | 'flac' | 'best';
        readonly quality?: string;
      };
      readonly remux?: 'mp4' | 'webm' | 'mkv' | 'mov';
      readonly extractorArgs?: readonly string[];
      readonly target?: string;
      readonly useExtractors?: string;
      readonly headers?: RemoteResolvedFetchHeaders;
    }
  | {
      readonly via: 'direct';
      readonly url: string;
      readonly headers?: RemoteResolvedFetchHeaders;
    };

export type RemoteResolvedConvertSpec =
  | { readonly kind: 'remux'; readonly container: 'mp4' | 'webm' | 'mov' | 'mkv' }
  | { readonly kind: 'video'; readonly container: 'mp4' | 'webm' }
  | {
      readonly kind: 'audio';
      readonly container: 'mp3' | 'm4a' | 'opus' | 'wav' | 'flac';
      readonly bitrateKbps?: number;
    }
  | { readonly kind: 'gif'; readonly maxWidth?: number; readonly fps?: number };

export interface RemoteResolvedPlan {
  readonly kind: Exclude<MediaKind, 'unknown'>;
  readonly container: ContainerFormat;
  readonly label: string;
  readonly detail?: string;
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
  readonly fetch: RemoteResolvedFetchPlan;
  readonly convert?: RemoteResolvedConvertSpec;
}

export interface RemoteResolvedSubtitleTrack {
  readonly lang: string;
  readonly label: string;
  readonly auto?: boolean;
}

export interface RemoteResolvedTags {
  readonly artist?: string;
  readonly album?: string;
  readonly track?: string;
}

export interface RemoteResolvedItem {
  readonly sourceId?: string;
  readonly index: number;
  readonly kind: MediaKind;
  readonly title?: string;
  readonly thumbnailUrl?: string;
  readonly thumbnailFallbackUrl?: string;
  readonly subtitles?: readonly RemoteResolvedSubtitleTrack[];
  readonly tags?: RemoteResolvedTags;
  readonly width?: number;
  readonly height?: number;
  readonly duration?: number;
  readonly container?: ContainerFormat;
  readonly filesizeBytes?: number;
  readonly isLive?: boolean;
  readonly plans: readonly RemoteResolvedPlan[];
}

export interface RemoteResolvedMedia {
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
  readonly remoteBackend?: string;
  readonly items: readonly RemoteResolvedItem[];
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface RemoteResolvedBody {
  readonly media: RemoteResolvedMedia;
}

export interface YtdlpUpdateInfo {
  readonly version: string;
  readonly assetName: string;
  readonly sha256?: string;
  readonly url: string;
  readonly proxyPath: string;
}

export interface AndroidNodeAppUpdateInfo {
  readonly versionCode: number;
  readonly versionName: string;
  readonly sha256: string;
  readonly apkUrl: string;
  readonly proxyPath: string;
  readonly releaseNotes?: string;
  readonly minVersionCode?: number;
}

export interface YoutubeHotConfig {
  readonly playerClients: readonly string[];
  readonly extraArgs: readonly string[];
  readonly remoteComponents: readonly string[];
  readonly potProviderUrl?: string;
}

export interface InstagramHotConfig {
  readonly webApiAppId: string;
  readonly userAgent: string;
  readonly cdnHosts: readonly string[];
  readonly strategyOrder: readonly ('ytdlp' | 'web-api' | 'embed' | 'oembed')[];
}

export interface ProviderHotConfig {
  readonly youtube: YoutubeHotConfig;
  readonly instagram: InstagramHotConfig;
}

export interface NodeUpdateManifest {
  readonly manifestHash: string;
  readonly generatedAt: string;
  readonly ytdlp: YtdlpUpdateInfo;
  readonly androidNodeApp?: AndroidNodeAppUpdateInfo;
  readonly providerConfig: ProviderHotConfig;
}
