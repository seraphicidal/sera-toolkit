import type { MediaInfoType, MediaKind, ProviderCapabilities } from '@sera/contracts/types';
import { subtitleTracks } from './subtitles.js';
import { declare } from './capabilities.js';
import { seraError } from '../errors.js';
import { assertNotDrmProtected } from '../extract/ytdlp.js';
import type { YtdlpInfo, YtdlpThumbnail } from '../extract/ytdlp-types.js';
import { num, str } from '../extract/ytdlp-types.js';
import {
  AUDIO_EXTENSIONS,
  entryFormats,
  IMAGE_EXTENSIONS,
  normalizeContainer,
  toUsableFormats,
  type UsableFormat,
} from '../normalize/formats.js';
import {
  buildAlternateContainerPlans,
  buildAudioPlans,
  buildGifPlans,
  buildImagePlans,
  buildVideoPlans,
  ensureRecommendations,
  kindOf,
  type PlanBuildOptions,
} from '../normalize/plans.js';
import { runStrategies, type ExtractionStrategy } from '../extract/strategy.js';
import {
  hostMatchesAny,
  validateProviderUrl,
  type ProviderUrlValidationOptions,
} from '../security/url.js';
import { truncate, qualityLabel } from '../util/format.js';
import {
  sanitizeFetchHeaders,
  type DownloadPlan,
  type FetchHeaders,
  type MediaProvider,
  type ProviderContext,
  type ResolvedItem,
  type ResolvedMedia,
} from './types.js';

export abstract class YtdlpProvider implements MediaProvider {
  abstract readonly id: string;
  abstract readonly label: string;
  abstract readonly hosts: readonly string[];
  readonly priority: number = 100;

  readonly capabilities: ProviderCapabilities = declare();

  canHandle(_url: URL, host: string): boolean {
    return hostMatchesAny(host, this.hosts);
  }

  normalize(url: URL): URL {
    return url;
  }

  protected wantsPlaylist(_url: URL): boolean {
    return false;
  }

  protected wantsFlatPlaylist(_url: URL): boolean {
    return false;
  }

  protected extractorArgs(_url: URL, _context: ProviderContext): readonly string[] {
    return [];
  }

  protected probeExtractorArgs(url: URL, context: ProviderContext): readonly string[] {
    return this.extractorArgs(url, context);
  }

  protected useExtractors(_url: URL, _context: ProviderContext): string | undefined {
    return undefined;
  }

  protected requestHeaders(_url: URL, context: ProviderContext): FetchHeaders | undefined {
    return context.referer ? { referer: context.referer } : undefined;
  }

  protected treatsSilentShortVideoAsGif(): boolean {
    return false;
  }

  protected multiItemType(_url: URL): MediaInfoType {
    return 'collection';
  }

  protected strategies(_url: URL, _context: ProviderContext): readonly ExtractionStrategy[] {
    return [
      {
        id: 'ytdlp',
        label: 'the extractor',
        run: (target, context) => this.runExtractor(target, context),
      },
    ];
  }

  async resolve(url: URL, context: ProviderContext): Promise<ResolvedMedia> {
    const ladder = this.strategies(url, context);
    if (ladder.length === 1) return ladder[0]!.run(url, context);

    const outcome = await runStrategies(ladder, url, context, {
      provider: this.id,
      logger: context.logger,
      includeDegraded: context.allowDegraded === true,
    });
    return outcome.attempts.length
      ? {
          ...outcome.media,
          metadata: { ...outcome.media.metadata, extractionStrategy: outcome.strategy },
        }
      : outcome.media;
  }

  protected async runExtractor(
    url: URL,
    context: ProviderContext,
    headers?: FetchHeaders,
  ): Promise<ResolvedMedia> {
    const proxy = context.config.proxyFor(this.id);
    const useExtractors = this.useExtractors(url, context);
    const effectiveHeaders = sanitizeFetchHeaders(headers ?? this.requestHeaders(url, context), {
      allowPrivateAddresses: context.config.allowPrivateAddresses,
      blockedHosts: context.config.blockedHosts,
      ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
    });
    const flatPlaylist = this.wantsFlatPlaylist(url);
    const info = await context.probe(url.toString(), {
      playlist: this.wantsPlaylist(url),
      ...(flatPlaylist ? { flatPlaylist: true } : {}),
      extractorArgs: this.probeExtractorArgs(url, context),
      timeoutMs: context.config.resolveTimeoutMsFor(this.id),
      maxEntries: context.config.maxItemsPerJob,
      ...(useExtractors ? { useExtractors } : {}),
      ...(effectiveHeaders ? { headers: effectiveHeaders } : {}),
      ...(proxy ? { proxy } : {}),
    });
    try {
      return this.toResolvedMedia(info, url, context, effectiveHeaders);
    } catch (error) {
      context.resetRawInfo?.();
      throw error;
    }
  }

  protected toResolvedMedia(
    info: YtdlpInfo,
    url: URL,
    context: ProviderContext,
    headers?: FetchHeaders,
  ): ResolvedMedia {
    assertNotDrmProtected(info);
    const planOptions: PlanBuildOptions = {
      maxFilesizeBytes: context.config.maxFilesizeBytes,
    };

    const urlValidation: ProviderUrlValidationOptions = {
      allowPrivateAddresses: context.config.allowPrivateAddresses,
      blockedHosts: context.config.blockedHosts,
      ...(context.allowUrl ? { allowUrl: context.allowUrl } : {}),
    };

    const entries = collectEntries(info).slice(0, context.config.maxItemsPerJob);
    const items: ResolvedItem[] = [];

    entries.forEach((entry, index) => {
      const item = this.toItem(entry, index, planOptions, urlValidation);
      if (item) items.push(item);
    });

    const args = this.extractorArgs(url, context);
    const useExtractorsVal = this.useExtractors(url, context);
    const effectiveHeaders = sanitizeFetchHeaders(
      headers ?? this.requestHeaders(url, context),
      urlValidation,
    );
    if (args.length || useExtractorsVal || effectiveHeaders) {
      for (const [index, item] of items.entries()) {
        items[index] = {
          ...item,
          plans: item.plans.map((plan) =>
            plan.fetch.via === 'ytdlp'
              ? {
                  ...plan,
                  fetch: {
                    ...plan.fetch,
                    ...(args.length ? { extractorArgs: args } : {}),
                    ...(useExtractorsVal ? { useExtractors: useExtractorsVal } : {}),
                    ...(effectiveHeaders ? { headers: effectiveHeaders } : {}),
                  },
                }
              : effectiveHeaders
                ? {
                    ...plan,
                    fetch: {
                      ...plan.fetch,
                      headers: effectiveHeaders,
                    },
                  }
                : plan,
          ),
        };
      }
    }

    if (!items.length) {
      throw seraError('MEDIA_UNAVAILABLE', {
        message: 'No downloadable media was found at that link.',
        hint: 'If the post is public, it may use a format this server cannot read.',
        detail: `${this.id}: 0 usable items from ${entries.length} entries`,
      });
    }

    const duration = num(info.duration) ?? items[0]?.duration;
    const type: MediaInfoType = items.length > 1 ? this.multiItemType(url) : 'single';

    const author =
      str(info.uploader) ?? str(info.channel) ?? str(info.creator) ?? str(info.uploader_id);
    const authorUrl = validateProviderUrl(
      str(info.uploader_url) ?? str(info.channel_url),
      urlValidation,
    );
    const thumbnail =
      validateProviderUrl(pickThumbnail(info), urlValidation) ??
      items.find((i) => i.thumbnailUrl)?.thumbnailUrl;
    const createdAt = parseTimestamp(info);
    const description = str(info.description);
    const resolvedUrl = validateProviderUrl(str(info.webpage_url), urlValidation) ?? url.toString();

    return {
      provider: this.id,
      providerLabel: this.label,
      url: resolvedUrl,
      type,
      title: str(info.title) ?? str(info.fulltitle) ?? this.fallbackTitle(url),
      ...(description ? { description: truncate(description, 500) } : {}),
      ...(author ? { author } : {}),
      ...(authorUrl ? { authorUrl } : {}),
      ...(thumbnail ? { thumbnailUrl: thumbnail } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(createdAt ? { createdAt } : {}),
      items,
      ...(buildMetadata(info) ? { metadata: buildMetadata(info)! } : {}),
    };
  }

  protected toItem(
    entry: YtdlpInfo,
    index: number,
    planOptions: PlanBuildOptions,
    urlValidation: ProviderUrlValidationOptions = {},
  ): ResolvedItem | undefined {
    const kind = kindOf(entry);
    const formats = toUsableFormats(entryFormats(entry));
    const duration = num(entry.duration);
    const plans: DownloadPlan[] = [];

    if (kind === 'image') {
      const directUrl = validateProviderUrl(str(entry.url), urlValidation);
      plans.push(...buildImagePlans(entry, directUrl));
    } else if (kind === 'gif') {
      const videoPlans = buildVideoPlans(formats, duration, planOptions);
      plans.push(...buildGifPlans(true, videoPlans, duration, planOptions));
    } else if (kind === 'video') {
      const videoPlans = buildVideoPlans(formats, duration, planOptions).map((plan) =>
        remuxNonStandardVideo(plan, formats),
      );
      plans.push(...videoPlans);
      plans.push(...buildAlternateContainerPlans(videoPlans[0]));
      plans.push(...buildAudioPlans(formats, duration, planOptions));

      const silent = formats.length > 0 && formats.every((f) => !f.hasAudio);
      if (this.treatsSilentShortVideoAsGif() && silent) {
        plans.push(...buildGifPlans(false, videoPlans, duration, planOptions));
      }
    } else if (kind === 'audio') {
      plans.push(...buildAudioPlans(formats, duration, planOptions));
    }

    if (!plans.length) {
      plans.push(...buildFallbackPlans(entry, kind, urlValidation));
    }

    if (!plans.length) return undefined;

    const effectiveKind = kind === 'unknown' ? (plans[0]?.kind ?? 'video') : kind;

    const rawWidth = num(entry.width) ?? plans.find((p) => p.width)?.width;
    const rawHeight = num(entry.height) ?? plans.find((p) => p.height)?.height;
    const width = rawWidth !== undefined ? Math.round(rawWidth) : undefined;
    const height = rawHeight !== undefined ? Math.round(rawHeight) : undefined;
    const rawExt = str(entry.ext);
    const container = rawExt
      ? normalizeContainer(rawExt, plans[0]?.container ?? 'bin')
      : plans[0]?.container;
    const thumbnailUrl = validateProviderUrl(pickThumbnail(entry), urlValidation);
    const thumbnailFallbackUrl = validateProviderUrl(str(entry.thumbnail), urlValidation);
    const subtitles =
      effectiveKind === 'video' || effectiveKind === 'audio' ? subtitleTracks(entry) : [];
    const title = str(entry.title);
    const rawFilesize = num(entry.filesize) ?? num(entry.filesize_approx);
    const filesize = rawFilesize !== undefined ? Math.round(rawFilesize) : undefined;
    const sourceId = str(entry.id);
    const playlistIndex = num(entry.playlist_index);
    const resolvedIndex =
      playlistIndex !== undefined && playlistIndex >= 1 ? Math.trunc(playlistIndex) - 1 : index;
    const isLive =
      Boolean(entry.is_live) ||
      entry.live_status === 'is_live' ||
      entry.live_status === 'is_upcoming';
    const tags = {
      ...(str(entry.artist) ? { artist: str(entry.artist)! } : {}),
      ...(str(entry.album) ? { album: str(entry.album)! } : {}),
      ...(str(entry.track) ? { track: str(entry.track)! } : {}),
    };

    return {
      ...(sourceId ? { sourceId } : {}),
      index: resolvedIndex,
      kind: effectiveKind,
      ...(title ? { title } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(thumbnailFallbackUrl && thumbnailFallbackUrl !== thumbnailUrl
        ? { thumbnailFallbackUrl }
        : {}),
      ...(Object.keys(tags).length ? { tags } : {}),
      ...(subtitles.length ? { subtitles } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(container ? { container } : {}),
      ...(filesize !== undefined ? { filesizeBytes: filesize } : {}),
      ...(isLive ? { isLive: true } : {}),
      plans: ensureRecommendations(plans),
    };
  }

  protected fallbackTitle(url: URL): string {
    const segment = url.pathname.split('/').filter(Boolean).pop();
    if (!segment) return this.label;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {}
    return decoded.replace(/[-_]+/g, ' ');
  }
}

const STANDARD_VIDEO_EXTS = new Set(['mp4', 'webm', 'mov']);
const SUPPORTED_FALLBACK_PROTOCOLS = new Set([
  'https',
  'http',
  'm3u8',
  'm3u8_native',
  'http_dash_segments',
]);
const FALLBACK_VIDEO_EXTS = new Set([
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'avi',
  'flv',
  'ts',
  'mpeg',
  'mpg',
  '3gp',
  'm3u8',
  'mpd',
  'unknown_video',
]);

function remuxNonStandardVideo(plan: DownloadPlan, formats: readonly UsableFormat[]): DownloadPlan {
  if (plan.kind !== 'video' || plan.fetch.via !== 'ytdlp') return plan;
  const fetch = plan.fetch;
  if (fetch.merge || fetch.remux) return plan;
  const matched = formats.find((format) => format.id === fetch.selector);
  if (!matched) return plan;
  const ext = matched.ext.toLowerCase();
  if (!ext || STANDARD_VIDEO_EXTS.has(ext)) return plan;
  return {
    ...plan,
    fetch: {
      ...fetch,
      remux: plan.container,
    },
  };
}

function buildFallbackPlans(
  entry: YtdlpInfo,
  kind: MediaKind,
  urlValidation: ProviderUrlValidationOptions,
): DownloadPlan[] {
  const rawFormats = (entry.formats ?? []).filter((format) => {
    const ext = (str(format.ext) ?? '').toLowerCase();
    const protocol = (str(format.protocol) ?? 'https').toLowerCase();
    const note = (str(format.format_note) ?? '').toLowerCase();
    if (ext === 'mhtml' || protocol === 'mhtml' || note.includes('storyboard')) return false;
    if (IMAGE_EXTENSIONS.has(ext) && !str(format.vcodec) && !str(format.acodec)) return false;
    return (
      SUPPORTED_FALLBACK_PROTOCOLS.has(protocol) &&
      Boolean(str(format.format_id) ?? str(format.url))
    );
  });

  const validDirectUrl = validateProviderUrl(str(entry.url), urlValidation);
  const rawExt = (str(entry.ext) ?? '').toLowerCase();
  const hasPlayableEntryUrl =
    Boolean(validDirectUrl) &&
    (kind === 'video' ||
      kind === 'audio' ||
      FALLBACK_VIDEO_EXTS.has(rawExt) ||
      AUDIO_EXTENSIONS.has(rawExt));

  if (!rawFormats.length && !hasPlayableEntryUrl) return [];

  const allAudioOnly =
    kind === 'audio' ||
    (rawFormats.length > 0 &&
      rawFormats.every((format) => {
        const vcodec = typeof format.vcodec === 'string' ? format.vcodec.trim().toLowerCase() : '';
        const ext = (str(format.ext) ?? '').toLowerCase();
        return vcodec === 'none' || AUDIO_EXTENSIONS.has(ext);
      })) ||
    (!rawFormats.length && AUDIO_EXTENSIONS.has(rawExt));

  if (allAudioOnly) {
    return [
      {
        kind: 'audio',
        container: 'mp3',
        label: 'MP3',
        detail: '320 kbps · extracted',
        audioBitrateKbps: 320,
        requiresConversion: true,
        recommended: true,
        fetch: {
          via: 'ytdlp',
          selector: 'bestaudio/best',
          audio: { format: 'mp3', quality: '320K' },
        },
      },
      {
        kind: 'audio',
        container: 'm4a',
        label: 'M4A',
        detail: '256 kbps · extracted',
        audioBitrateKbps: 256,
        requiresConversion: true,
        recommended: false,
        fetch: {
          via: 'ytdlp',
          selector: 'bestaudio[acodec^=mp4a]/bestaudio/best',
          audio: { format: 'm4a', quality: '256K' },
        },
      },
    ];
  }

  const width = num(entry.width);
  const height = num(entry.height);
  const needsRemux = Boolean(rawExt && !STANDARD_VIDEO_EXTS.has(rawExt));
  const rawEntryUrl = str(entry.webpage_url) ?? str(entry.url);
  const targetUrl =
    rawEntryUrl && !rawFormats.length ? validateProviderUrl(rawEntryUrl, urlValidation) : undefined;

  if (!rawFormats.length && targetUrl) {
    const heights = [2160, 1440, 1080, 720, 480];
    return [
      {
        kind: 'video',
        container: 'mp4',
        label: 'Best',
        detail: 'MP4 · highest available',
        requiresConversion: false,
        recommended: true,
        fetch: {
          via: 'ytdlp',
          target: targetUrl,
          selector: 'bestvideo+bestaudio/best',
          merge: 'mp4',
        },
      },
      ...heights.map((h) => ({
        kind: 'video' as const,
        container: 'mp4' as const,
        label: `${h}p`,
        height: h,
        detail: 'MP4',
        requiresConversion: false,
        recommended: false,
        fetch: {
          via: 'ytdlp' as const,
          target: targetUrl,
          selector: `bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`,
          merge: 'mp4' as const,
        },
      })),
      {
        kind: 'audio',
        container: 'mp3',
        label: 'MP3',
        detail: '320 kbps · extracted',
        audioBitrateKbps: 320,
        requiresConversion: true,
        recommended: true,
        fetch: {
          via: 'ytdlp',
          target: targetUrl,
          selector: 'bestaudio/best',
          audio: { format: 'mp3', quality: '320K' },
        },
      },
      {
        kind: 'audio',
        container: 'm4a',
        label: 'M4A',
        detail: '256 kbps · extracted',
        audioBitrateKbps: 256,
        requiresConversion: true,
        recommended: false,
        fetch: {
          via: 'ytdlp',
          target: targetUrl,
          selector: 'bestaudio[acodec^=mp4a]/bestaudio/best',
          audio: { format: 'm4a', quality: '256K' },
        },
      },
    ];
  }

  return [
    {
      kind: 'video',
      container: 'mp4',
      label: qualityLabel(height, width),
      detail: 'MP4',
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      requiresConversion: false,
      recommended: true,
      fetch: {
        via: 'ytdlp',
        selector: 'bestvideo+bestaudio/best',
        merge: 'mp4',
        ...(needsRemux ? { remux: 'mp4' } : {}),
      },
    },
    {
      kind: 'audio',
      container: 'mp3',
      label: 'MP3',
      detail: '320 kbps · extracted',
      audioBitrateKbps: 320,
      requiresConversion: true,
      recommended: true,
      fetch: {
        via: 'ytdlp',
        selector: 'bestaudio/best',
        audio: { format: 'mp3', quality: '320K' },
      },
    },
  ];
}

export function collectEntries(info: YtdlpInfo): YtdlpInfo[] {
  if (!info.entries?.length) return [info];
  const out: YtdlpInfo[] = [];
  for (const entry of info.entries) {
    if (!entry) continue;
    if (entry.entries?.length) {
      for (const nested of entry.entries) if (nested) out.push(nested);
    } else {
      out.push(entry);
    }
  }
  return out.length ? out : [info];
}

export function pickThumbnail(info: YtdlpInfo): string | undefined {
  const direct = str(info.thumbnail);
  const candidates = (info.thumbnails ?? []).filter((t): t is YtdlpThumbnail & { url: string } =>
    Boolean(t?.url),
  );
  if (!candidates.length) return direct;

  const score = (t: YtdlpThumbnail & { url: string }): number => {
    const width = num(t.width) ?? 0;
    const distance = Math.abs(width - 640);
    return (num(t.preference) ?? 0) * 1000 - distance;
  };
  return [...candidates].sort((a, b) => score(b) - score(a))[0]?.url ?? direct;
}

export function parseTimestamp(info: YtdlpInfo): string | undefined {
  const epoch = num(info.timestamp) ?? num(info.release_timestamp);
  if (epoch !== undefined && Number.isFinite(epoch) && epoch > 0 && epoch < 8_640_000_000_000) {
    return new Date(epoch * 1000).toISOString();
  }
  const uploadDate = str(info.upload_date);
  if (uploadDate && /^\d{8}$/.test(uploadDate)) {
    return `${uploadDate.slice(0, 4)}-${uploadDate.slice(4, 6)}-${uploadDate.slice(6, 8)}T00:00:00.000Z`;
  }
  return undefined;
}

export function buildMetadata(
  info: YtdlpInfo,
): Record<string, string | number | boolean> | undefined {
  const metadata: Record<string, string | number | boolean> = {};
  const views = num(info.view_count);
  const likes = num(info.like_count);
  if (views) metadata.viewCount = views;
  if (likes) metadata.likeCount = likes;
  if (info.was_live) metadata.wasLive = true;
  const extractor = str(info.extractor_key) ?? str(info.extractor);
  if (extractor) metadata.extractor = extractor;
  return Object.keys(metadata).length ? metadata : undefined;
}
