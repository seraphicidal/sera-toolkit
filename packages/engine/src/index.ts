export { loadConfig, locateTool, ConfigError, VERSION, type EngineConfig } from './config.js';
export { SeraEngine, type EngineOptions } from './engine.js';
export { SeraError, seraError, MESSAGES, HINTS } from './errors.js';
export { createLogger, silentLogger, logSafeUrl, maskSecrets, type Logger } from './logging.js';

export { MediaResolver, type ResolverDependencies, type VerifiedStreamTarget } from './resolver.js';

export {
  ProviderRegistry,
  createProviders,
  normalizeForProvider,
  YtdlpProvider,
  GoogleDriveProvider,
  DropboxProvider,
  MediaFireProvider,
  MegaProvider,
  extractGoogleDriveId,
  extractGoogleDriveConfirmUrl,
  extractMediaFireDirectUrl,
  planKey,
  sanitizeFetchHeaders,
  toRequestHeaders,
  type MediaProvider,
  type ProviderContext,
  type DownloadPlan,
  type FetchHeaders,
  type FetchPlan,
  type ResolvedItem,
  type ResolvedMedia,
} from './providers/index.js';
export {
  INSTAGRAM_MEDIA_HOSTS,
  isAllowedMediaUrl,
  mediaFromImport,
  type ImportedEntry,
  type ImportedPost,
  type MediaHostPolicy,
} from './providers/instagram-media.js';

export { JobService, type JobServiceDependencies } from './jobs/service.js';
export {
  JobRunner,
  matchSelection,
  type ImportedJob,
  type JobSelection,
  type JobSpec,
  type JobUpdate,
} from './jobs/runner.js';
export { createZip, type ZipEntry } from './jobs/zip.js';

export { MemoryJobBackend } from './queue/memory.js';
export {
  GeoIpResolver,
  cleanClientIp,
  defaultGeoLookup,
  formatGeoPlace,
  normalizeCountryCode,
  type GeoHint,
  type GeoIpResolverOptions,
  type GeoLookupFn,
  type GeoPlace,
} from './activity/geoip.js';
export {
  DEFAULT_ACTIVITY_MAX_ENTRIES,
  MemoryTaskActivityStore,
  RedisTaskActivityStore,
  mergeActivityPatch,
  sanitizeActivityEntry,
  type ActivityRedis,
  type MemoryTaskActivityOptions,
  type TaskActivityPatch,
  type TaskActivityStore,
} from './activity/tracker.js';
export {
  MemoryUsageCounter,
  RedisUsageCounter,
  totalUsage,
  USAGE_RETENTION_DAYS,
  type SourceUsage,
  type UsageCounter,
  type UsageDay,
  type UsageEvent,
} from './usage/counts.js';
export {
  toPublicJob,
  isActive,
  ACTIVE_STATES,
  type JobBackend,
  type JobRecord,
  type JobResolutionSnapshot,
  type JobPatch,
  type WorkerHandle,
} from './queue/types.js';

export {
  WorkspaceManager,
  Workspace,
  mimeTypeFor,
  MIME_TYPES,
  type JobManifest,
} from './storage/workspace.js';

export {
  createSafeDispatcher,
  discard,
  safeFetch,
  safeOpen,
  header,
  type SafeResponse,
  type OpenResponse,
  type ResponseHeaders,
} from './security/http.js';
export { AbuseGuard, type AbuseGuardOptions } from './security/abuse.js';
export { Denylist, type BlockedEntry, type DenylistOptions } from './security/denylist.js';
export { EgressGuard, confineToHttp, type EgressGuardOptions } from './security/egress.js';
export { isPublicAddress, isIpLiteral, unwrapIpv4Mapped } from './security/ip.js';
export { parseRobots, isAllowed, isPathAllowed } from './security/robots.js';
export {
  parseUserUrl,
  normalizeUrl,
  hostMatches,
  hostMatchesAny,
  stripWww,
  urlExtension,
  validateProviderUrl,
  MEDIA_EXTENSIONS,
  type ProviderUrlValidationOptions,
} from './security/url.js';

export {
  convert,
  probe,
  buildArgs,
  ffmpegVersion,
  type ConversionSpec,
  type ConvertRequest,
  type ProbeResult,
} from './convert/ffmpeg.js';
export {
  dumpInfo,
  download,
  headerArgs,
  compactInfoJson,
  MAX_RAW_INFO_JSON_BYTES,
  classifyYtdlpFailure,
  assertNotDrmProtected,
  version as ytdlpVersion,
} from './extract/ytdlp.js';
export {
  extractWithGalleryDl,
  parseGalleryDlJson,
  type GalleryDlEntry,
  type GalleryDlOptions,
} from './extract/gallerydl.js';
export { downloadDirect } from './extract/direct-download.js';
export {
  findBrowserExecutable,
  buildChromiumArgs,
  sniffPageMedia,
  type BrowserLauncher,
  type BrowserLaunchRequest,
  type BrowserMediaFormat,
  type BrowserRequestHeaders,
  type BrowserSession,
  type BrowserSniffedEmbed,
  type BrowserSniffedMedia,
  type BrowserSniffOptions,
  type BrowserSniffResult,
  type BuildChromiumArgsOptions,
  type CdpClient,
  type FindBrowserOptions,
} from './extract/browser.js';
export {
  discoverMedia,
  type PageMedia,
  type DiscoveredMedia,
  type DiscoveredMediaSource,
  type DiscoveredEmbed,
  type DiscoveredEmbedSource,
  type DiscoveredHeaders,
} from './extract/html.js';
export {
  classifyEmbedUrl,
  parseOembedJson,
  resolveEmbeddedMedia,
  type DelegatedEmbed,
  type EmbedClassification,
  type EmbedFetchText,
  type ParsedOembed,
  type ResolvedEmbedMedia,
  type ResolveEmbedsOptions,
} from './extract/embeds.js';
export {
  parseHlsManifest,
  parseDashManifest,
  inspectManifest,
  type InspectManifestOptions,
  type ManifestAudioTrack,
  type ManifestFetchText,
  type ManifestInspection,
  type ManifestKind,
  type ManifestSubtitleTrack,
  type ManifestVariant,
} from './extract/manifests.js';
export type { YtdlpInfo, YtdlpFormat } from './extract/ytdlp-types.js';

export { kindOf } from './normalize/plans.js';
export {
  toUsableFormats,
  splitFormats,
  bestAudio,
  bestVideoPerHeight,
  nativeContainer,
  fitsInMp4,
  fitsInWebm,
  estimateSize,
  audioBitrateChoices,
  type UsableFormat,
} from './normalize/formats.js';

export {
  sanitizeStem,
  sanitizeExtension,
  buildFilename,
  mediaFilename,
  dedupeFilename,
  assertSafeFilename,
  contentDispositionValue,
} from './util/filename.js';
export { formatBytes, formatDuration, qualityLabel, codecLabel, truncate } from './util/format.js';
export { readToken, signToken, verifyToken, newJobId } from './util/tokens.js';
export {
  ExtractionRouter,
  type ExtractionBackend,
  type ExtractionOutcome,
  type ResolveContext,
} from './extract/router.js';
export { classifyFailure, isEgressProblem, type FailureClass } from './extract/failure.js';
export {
  ExtractionNodeRegistry,
  isWildcardProviders,
  nodeSupportsProvider,
  remoteBackend,
  requiredFeatures,
  resolveNodeRole,
  sessionBackend,
  type NodeFeature,
  type NodeMetadata,
  type NodeRole,
  type NodeStatus,
  type RemoteProgress,
  type RemoteTask,
} from './extract/remote.js';
export { RemoteOverHttp } from './extract/remote-http.js';
export { resetVersionCache } from './extract/ytdlp.js';
export { resetFfmpegVersionCache } from './convert/ffmpeg.js';
export { TtlCache } from './util/cache.js';
export { InFlightCoalescer } from './util/coalesce.js';
export { isExecutableHeader, sniffTextImposter } from './util/sniff.js';
export { run, type RunOptions, type RunResult } from './util/spawn.js';
export { abortableSleep } from './util/sleep.js';
