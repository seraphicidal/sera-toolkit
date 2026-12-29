import type { ContainerFormat, MediaKind, SubtitleTrack } from '@sera/contracts/types';
import { SeraError, seraError } from '../errors.js';
import type { DiscoveredMedia } from '../extract/html.js';
import {
  inspectManifest,
  type ManifestInspection,
  type ManifestVariant,
} from '../extract/manifests.js';
import { fitsInMp4, fitsInWebm } from '../normalize/formats.js';
import { ensureRecommendations } from '../normalize/plans.js';
import {
  urlExtension,
  validateProviderUrl,
  type ProviderUrlValidationOptions,
} from '../security/url.js';
import { codecLabel, formatBytes, qualityLabel } from '../util/format.js';
import { normalizeContainer } from './direct.js';
import {
  sanitizeFetchHeaders,
  type DownloadPlan,
  type FetchHeaders,
  type ProviderContext,
  type ResolvedItem,
  type ResolvedMedia,
} from './types.js';

const MAX_MANIFEST_INSPECTIONS = 5;
const VALID_SUBTITLE_LANG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export interface PageMetadataHints {
  readonly title?: string;
  readonly description?: string;
  readonly siteName?: string;
  readonly author?: string;
  readonly thumbnail?: string;
}

export async function buildManifestItem(
  manifestUrl: string,
  context: ProviderContext,
  index: number,
  options: {
    readonly headers?: FetchHeaders;
    readonly width?: number;
    readonly height?: number;
    readonly fallbackExtension?: string;
    readonly rethrowNotFound?: boolean;
    readonly rethrowUnsupported?: boolean;
  } = {},
): Promise<{ readonly item: ResolvedItem; readonly inspection?: ManifestInspection }> {
  const safeHeaders = sanitizeFetchHeaders(options.headers, urlValidationOptions(context));

  let inspection: ManifestInspection | undefined;
  try {
    inspection = await inspectManifest(manifestUrl, context.fetchText, {
      ...(safeHeaders ? { headers: safeHeaders } : {}),
      ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
      allowPrivateAddresses: context.config.allowPrivateAddresses,
      blockedHosts: context.config.blockedHosts,
    });
  } catch (error) {
    if (error instanceof SeraError) {
      if (
        error.code === 'DRM_PROTECTED' ||
        error.code === 'BLOCKED_ADDRESS' ||
        error.code === 'CANCELLED' ||
        error.code === 'TIMEOUT'
      ) {
        throw error;
      }
      if (options.rethrowNotFound && error.code === 'MEDIA_UNAVAILABLE') {
        throw error;
      }
      if (options.rethrowUnsupported && error.code === 'UNSUPPORTED_SOURCE') {
        throw error;
      }
    }
  }

  if (inspection?.drmProtected) {
    throw seraError('DRM_PROTECTED', {
      detail: `manifest: DRM protected (${inspection.drmSystem ?? 'DRM'}) on ${safeHost(manifestUrl)}`,
    });
  }

  if (!inspection) {
    const ext = options.fallbackExtension ?? safeExtension(manifestUrl);
    return {
      item: fallbackManifestItem(
        manifestUrl,
        index,
        ext,
        safeHeaders,
        options.width,
        options.height,
      ),
    };
  }

  const targetUrl = inspection.url || manifestUrl;
  const streamTag = inspection.kind === 'dash' ? 'DASH stream' : 'HLS stream';
  const duration = inspection.duration;
  const plans: DownloadPlan[] = [];

  const dedupedVariants = pickManifestVariants(inspection.variants);
  const firstAudioCodec = inspection.audioTracks[0]?.codecs;

  if (dedupedVariants.length > 0) {
    let first = true;
    for (const variant of dedupedVariants) {
      const height = variant.height!;
      const label = qualityLabel(height, variant.width);
      const selector = manifestHeightSelector(height);
      const bps = variant.averageBandwidth ?? variant.bandwidth;
      const estimatedBytes =
        duration !== undefined && bps !== undefined && bps > 0
          ? Math.round((bps * duration) / 8)
          : undefined;
      const vLabel = codecLabel(variant.videoCodec);
      const aCodec = variant.audioCodec ?? firstAudioCodec;
      const aLabel = codecLabel(aCodec);
      const container: ContainerFormat = fitsInMp4(variant.videoCodec, aCodec)
        ? 'mp4'
        : fitsInWebm(variant.videoCodec, aCodec)
          ? 'webm'
          : 'mkv';
      const detail = [
        container.toUpperCase(),
        vLabel && aLabel ? `${vLabel} + ${aLabel}` : (vLabel ?? aLabel),
        variant.fps && variant.fps >= 50 ? `${Math.round(variant.fps)} fps` : undefined,
        estimatedBytes ? `~${formatBytes(estimatedBytes)}` : streamTag,
      ]
        .filter(Boolean)
        .join(' · ');

      plans.push({
        kind: 'video',
        container,
        label,
        detail,
        ...(variant.width ? { width: variant.width } : {}),
        height,
        ...(variant.fps ? { fps: Math.round(variant.fps) } : {}),
        ...(variant.videoCodec ? { videoCodec: variant.videoCodec } : {}),
        ...(aCodec ? { audioCodec: aCodec } : {}),
        ...(estimatedBytes !== undefined
          ? { filesizeBytes: estimatedBytes, filesizeIsApproximate: true }
          : {}),
        requiresConversion: false,
        recommended: first,
        fetch: {
          via: 'ytdlp',
          selector,
          merge: container,
          target: targetUrl,
          useExtractors: 'default',
          ...(safeHeaders ? { headers: safeHeaders } : {}),
        },
      });
      first = false;
    }
  } else if (inspection.variants.length > 0 || inspection.audioTracks.length === 0) {
    plans.push({
      kind: 'video',
      container: 'mp4',
      label: 'Original',
      detail: `MP4 · ${streamTag}`,
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: {
        via: 'ytdlp',
        selector: 'bestvideo+bestaudio/best',
        merge: 'mp4',
        target: targetUrl,
        useExtractors: 'default',
        ...(safeHeaders ? { headers: safeHeaders } : {}),
      },
    });
  }

  const audioOnly = plans.length === 0 && inspection.audioTracks.length > 0;
  plans.push(...manifestAudioPlans(targetUrl, safeHeaders));

  const subtitles = toSubtitleTracks(inspection.subtitles);
  const bestVideo = dedupedVariants[0];
  const width = bestVideo?.width ?? options.width;
  const height = bestVideo?.height ?? options.height;

  const item: ResolvedItem = {
    sourceId: targetUrl,
    index,
    kind: audioOnly ? 'audio' : 'video',
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(inspection.isLive ? { isLive: true } : {}),
    ...(subtitles.length ? { subtitles } : {}),
    container: audioOnly ? 'mp3' : (plans[0]?.container ?? 'mp4'),
    plans: ensureRecommendations(plans),
  };

  return { item, inspection };
}

function pickManifestVariants(variants: readonly ManifestVariant[]): ManifestVariant[] {
  const byLabel = new Map<string, ManifestVariant>();
  for (const variant of variants) {
    if (!variant.height || variant.height <= 0) continue;
    const label = qualityLabel(variant.height, variant.width);
    const existing = byLabel.get(label);
    if (!existing || rankManifestVariant(variant) > rankManifestVariant(existing)) {
      byLabel.set(label, variant);
    }
  }
  return [...byLabel.values()].sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || rankManifestVariant(b) - rankManifestVariant(a),
  );
}

function rankManifestVariant(variant: ManifestVariant): number {
  const codec = (variant.videoCodec ?? '').toLowerCase();
  const codecScore =
    codec.startsWith('avc') || codec.startsWith('h264')
      ? 3
      : codec.startsWith('av01')
        ? 2
        : codec.startsWith('vp9') || codec.startsWith('vp09')
          ? 1
          : 0;
  return (
    (variant.height ?? 0) * 1_000_000_000 +
    codecScore * 100_000_000 +
    (variant.bandwidth ?? variant.averageBandwidth ?? 0)
  );
}

function manifestHeightSelector(height: number): string {
  const h = String(Math.round(height));
  return [
    `bestvideo[height=${h}]+bestaudio`,
    `best[height=${h}]`,
    `bestvideo[height<=${h}]+bestaudio`,
    `best[height<=${h}]`,
    `bestvideo[height=${h}]`,
    'bestvideo+bestaudio',
    'best',
  ].join('/');
}

function manifestAudioPlans(targetUrl: string, headers: FetchHeaders | undefined): DownloadPlan[] {
  const targets: readonly {
    readonly container: Extract<ContainerFormat, 'mp3' | 'm4a' | 'wav'>;
    readonly label: string;
    readonly detail: string;
    readonly selector: string;
    readonly bitrate?: number;
    readonly quality: string;
    readonly recommended: boolean;
  }[] = [
    {
      container: 'mp3',
      label: 'MP3',
      detail: '320 kbps · extracted',
      selector: 'bestaudio/best',
      bitrate: 320,
      quality: '320K',
      recommended: true,
    },
    {
      container: 'm4a',
      label: 'M4A',
      detail: '256 kbps · extracted',
      selector: 'bestaudio[acodec^=mp4a]/bestaudio/best',
      bitrate: 256,
      quality: '256K',
      recommended: false,
    },
    {
      container: 'wav',
      label: 'WAV',
      detail: 'Lossless · extracted',
      selector: 'bestaudio/best',
      quality: '0',
      recommended: false,
    },
  ];

  return targets.map((target) => ({
    kind: 'audio',
    container: target.container,
    label: target.label,
    detail: target.detail,
    ...(target.bitrate ? { audioBitrateKbps: target.bitrate } : {}),
    requiresConversion: true,
    recommended: target.recommended,
    fetch: {
      via: 'ytdlp',
      selector: target.selector,
      audio: { format: target.container, quality: target.quality },
      target: targetUrl,
      useExtractors: 'default',
      ...(headers ? { headers } : {}),
    },
  }));
}

function fallbackManifestItem(
  manifestUrl: string,
  index: number,
  extension: string,
  headers: FetchHeaders | undefined,
  width?: number,
  height?: number,
): ResolvedItem {
  const plans: DownloadPlan[] = [
    {
      kind: 'video',
      container: 'mp4',
      label: 'Original',
      detail: extension === 'mpd' ? 'MP4 · DASH stream' : 'MP4 · HLS stream',
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: {
        via: 'ytdlp',
        selector: 'bestvideo+bestaudio/best',
        merge: 'mp4',
        target: manifestUrl,
        useExtractors: 'default',
        ...(headers ? { headers } : {}),
      },
    },
    ...manifestAudioPlans(manifestUrl, headers),
  ];

  return {
    sourceId: manifestUrl,
    index,
    kind: 'video',
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    container: 'mp4',
    plans: ensureRecommendations(plans),
  };
}

function toSubtitleTracks(subtitles: ManifestInspection['subtitles']): SubtitleTrack[] {
  const seen = new Set<string>();
  const out: SubtitleTrack[] = [];
  for (const sub of subtitles) {
    const lang = sub.lang.trim();
    if (!VALID_SUBTITLE_LANG_RE.test(lang) || seen.has(lang)) continue;
    seen.add(lang);
    out.push({
      lang,
      label: sub.label.trim() || lang,
      auto: false,
    });
  }
  return out;
}

export async function buildItemsFromDiscovered(
  entries: readonly DiscoveredMedia[],
  context: ProviderContext,
  defaultHeaders: FetchHeaders,
): Promise<{
  readonly items: ResolvedItem[];
  readonly sawDrm: boolean;
  readonly duration?: number;
}> {
  const selected = entries.slice(0, context.config.maxItemsPerJob);
  const items: ResolvedItem[] = [];
  let sawDrm = false;
  let duration: number | undefined;
  let inspectedManifests = 0;

  const builtEntries = await Promise.all(
    selected.map(async (media, idx) => {
      const headers = sanitizeMediaHeaders(media, context, defaultHeaders);
      const extension = safeExtension(media.url);
      const mime = (media.mimeType ?? '').toLowerCase();
      const isManifest =
        extension === 'm3u8' ||
        extension === 'mpd' ||
        mime.includes('mpegurl') ||
        mime.includes('dash+xml');

      if (!isManifest) {
        return { item: toDirectItem(media, idx, headers), sawDrm: false };
      }

      if (inspectedManifests < MAX_MANIFEST_INSPECTIONS) {
        inspectedManifests += 1;
        try {
          const built = await buildManifestItem(media.url, context, idx, {
            ...(headers ? { headers } : {}),
            ...(media.width ? { width: media.width } : {}),
            ...(media.height ? { height: media.height } : {}),
            fallbackExtension: extension,
          });
          return {
            item: built.item,
            sawDrm: false,
            ...(built.inspection?.duration !== undefined
              ? { duration: built.inspection.duration }
              : {}),
          };
        } catch (error) {
          if (error instanceof SeraError && error.code === 'DRM_PROTECTED') {
            return { item: undefined, sawDrm: true };
          }
          throw error;
        }
      }

      return {
        item: fallbackManifestItem(media.url, idx, extension, headers, media.width, media.height),
        sawDrm: false,
      };
    }),
  );

  for (const entry of builtEntries) {
    if (entry.sawDrm) sawDrm = true;
    if (duration === undefined && 'duration' in entry && entry.duration !== undefined) {
      duration = entry.duration;
    }
    if (entry.item) {
      items.push({ ...entry.item, index: items.length });
    }
  }

  return {
    items,
    sawDrm,
    ...(duration !== undefined ? { duration } : {}),
  };
}

export function toDirectItem(
  media: DiscoveredMedia,
  index: number,
  headers: FetchHeaders | undefined,
): ResolvedItem {
  const kind: MediaKind = media.kind === 'unknown' ? 'video' : media.kind;
  const extension = safeExtension(media.url);
  const container = normalizeContainer(media.mimeType ?? '', extension);
  const directFetch = headers
    ? { via: 'direct' as const, url: media.url, headers }
    : { via: 'direct' as const, url: media.url };

  const plans: DownloadPlan[] = [
    {
      kind: kind === 'gif' ? 'gif' : kind,
      container,
      label: 'Original',
      detail: container.toUpperCase(),
      ...(media.width ? { width: media.width } : {}),
      ...(media.height ? { height: media.height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: directFetch,
    },
  ];

  if (kind === 'video') {
    plans.push(
      {
        kind: 'audio',
        container: 'mp3',
        label: 'MP3',
        detail: '320 kbps · extracted',
        audioBitrateKbps: 320,
        requiresConversion: true,
        recommended: true,
        fetch: directFetch,
        convert: { kind: 'audio', container: 'mp3', bitrateKbps: 320 },
      },
      {
        kind: 'audio',
        container: 'm4a',
        label: 'M4A',
        detail: '256 kbps · extracted',
        audioBitrateKbps: 256,
        requiresConversion: true,
        recommended: false,
        fetch: directFetch,
        convert: { kind: 'audio', container: 'm4a', bitrateKbps: 256 },
      },
      {
        kind: 'audio',
        container: 'wav',
        label: 'WAV',
        detail: 'Lossless · extracted',
        requiresConversion: true,
        recommended: false,
        fetch: directFetch,
        convert: { kind: 'audio', container: 'wav' },
      },
    );
  }

  return {
    sourceId: media.url,
    index,
    kind,
    ...(media.width ? { width: media.width } : {}),
    ...(media.height ? { height: media.height } : {}),
    container,
    plans: ensureRecommendations(plans),
  };
}

export function filterAllowedMedia(
  entries: readonly DiscoveredMedia[],
  context: ProviderContext,
): DiscoveredMedia[] {
  const allowed: DiscoveredMedia[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const checkedUrl = validateCandidateUrl(entry.url, context);
    if (!checkedUrl || seen.has(checkedUrl)) continue;
    seen.add(checkedUrl);
    allowed.push({ ...entry, url: checkedUrl });
  }
  return allowed;
}

export function urlValidationOptions(context: ProviderContext): ProviderUrlValidationOptions {
  return {
    allowPrivateAddresses: context.config.allowPrivateAddresses,
    blockedHosts: context.config.blockedHosts,
    ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
  };
}

export function sanitizeMediaHeaders(
  media: DiscoveredMedia,
  context: ProviderContext,
  fallback: FetchHeaders,
): FetchHeaders | undefined {
  const combined: FetchHeaders = {
    ...(fallback.referer ? { referer: fallback.referer } : {}),
    ...(fallback.origin ? { origin: fallback.origin } : {}),
    ...(fallback.userAgent ? { userAgent: fallback.userAgent } : {}),
    ...(media.referer ? { referer: media.referer } : {}),
    ...(media.headers ?? {}),
  };
  return sanitizeFetchHeaders(combined, urlValidationOptions(context));
}

export function fallbackTitleFromUrl(url: URL): string {
  const segment = url.pathname.split('/').filter(Boolean).pop();
  if (!segment) return url.hostname;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  const stem = decoded
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return stem || url.hostname;
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return 'unknown';
  }
}

export function sameOriginUrl(resolved: ResolvedMedia, originalUrl: URL): ResolvedMedia {
  try {
    if (new URL(resolved.url).origin === originalUrl.origin) return resolved;
  } catch {
    return { ...resolved, url: originalUrl.toString() };
  }
  return { ...resolved, url: originalUrl.toString() };
}

export function validateCandidateUrl(
  rawUrl: string | undefined,
  context: ProviderContext,
): string | undefined {
  if (!rawUrl) return undefined;
  return validateProviderUrl(rawUrl, urlValidationOptions(context));
}

function safeExtension(rawUrl: string): string {
  try {
    return urlExtension(new URL(rawUrl)) ?? '';
  } catch {
    return '';
  }
}
