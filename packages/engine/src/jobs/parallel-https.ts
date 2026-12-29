import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { JobProgress, JobState } from '@sera/contracts/types';
import type { EngineConfig } from '../config.js';
import { muxStreams, type ConversionSpec } from '../convert/ffmpeg.js';
import { seraError, SeraError } from '../errors.js';
import { downloadDirect } from '../extract/direct-download.js';
import type { YtdlpFormat, YtdlpInfo } from '../extract/ytdlp-types.js';
import type { MediaResolver } from '../resolver.js';
import { sanitizeFetchHeaders, type DownloadPlan, type FetchHeaders } from '../providers/types.js';
import { hostMatchesAny } from '../security/url.js';
import type { SharedByteBudget } from './runner-helpers.js';

const DOWNLOAD_SHARE = 0.85;
const PAIR_SELECTOR_RE = /^([A-Za-z0-9_.-]+)\+([A-Za-z0-9_.-]+)$/;
const SINGLE_SELECTOR_RE = /^([A-Za-z0-9_.-]+)$/;
const DIRECT_AUDIO_CONTAINERS = new Set(['mp3', 'm4a', 'aac', 'opus', 'ogg', 'wav', 'flac']);

function parseAudioBitrateKbps(
  planBitrate: number | undefined,
  quality: string | undefined,
): number | undefined {
  if (typeof planBitrate === 'number' && Number.isFinite(planBitrate) && planBitrate >= 32) {
    return Math.round(planBitrate);
  }
  if (!quality) return undefined;
  const match = /^(\d{2,4})[Kk]$/.exec(quality.trim());
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 32 && parsed <= 512 ? parsed : undefined;
}

interface FormatHttpSource {
  readonly id: string;
  readonly url: string;
  readonly ext: string;
  readonly headers?: FetchHeaders;
}

function headersFromYtdlpFormat(
  format: YtdlpFormat,
  fallbackHeaders: FetchHeaders | undefined,
  allowPrivateAddresses: boolean,
): FetchHeaders | undefined {
  const raw = (format as Record<string, unknown>).http_headers;
  let merged: Record<string, string> | undefined;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const entries = raw as Record<string, unknown>;
    const referer =
      typeof entries.Referer === 'string'
        ? entries.Referer
        : typeof entries.referer === 'string'
          ? entries.referer
          : undefined;
    const origin =
      typeof entries.Origin === 'string'
        ? entries.Origin
        : typeof entries.origin === 'string'
          ? entries.origin
          : undefined;
    const userAgent =
      typeof entries['User-Agent'] === 'string'
        ? entries['User-Agent']
        : typeof entries['user-agent'] === 'string'
          ? entries['user-agent']
          : undefined;
    if (referer || origin || userAgent) {
      merged = {
        ...(referer ? { referer } : {}),
        ...(origin ? { origin } : {}),
        ...(userAgent ? { userAgent } : {}),
      };
    }
  }
  const combined =
    merged || fallbackHeaders ? { ...(merged ?? {}), ...(fallbackHeaders ?? {}) } : undefined;
  return sanitizeFetchHeaders(combined, { allowPrivateAddresses });
}

function findDirectHttpsFormat(
  formats: readonly YtdlpFormat[] | undefined,
  formatId: string,
  fallbackHeaders: FetchHeaders | undefined,
  config: EngineConfig,
  resolver: MediaResolver,
): FormatHttpSource | undefined {
  if (!formats?.length) return undefined;
  const format = formats.find((entry) => String(entry.format_id ?? '') === formatId);
  if (!format) return undefined;
  const protocol = typeof format.protocol === 'string' ? format.protocol.toLowerCase() : 'https';
  if (protocol !== 'https' && protocol !== 'http') return undefined;
  if (Array.isArray(format.fragments) && format.fragments.length > 0) return undefined;
  if (typeof format.url !== 'string' || !/^https?:\/\//i.test(format.url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(format.url);
  } catch {
    return undefined;
  }
  if (
    hostMatchesAny(parsed.hostname, config.blockedHosts) ||
    (resolver as Partial<{ isBlocked: (target: string | URL) => boolean }>).isBlocked?.(parsed) ===
      true
  ) {
    return undefined;
  }
  const ext =
    typeof format.ext === 'string' && format.ext.trim() ? format.ext.trim().toLowerCase() : 'bin';
  const headers = headersFromYtdlpFormat(format, fallbackHeaders, config.allowPrivateAddresses);
  return {
    id: formatId,
    url: parsed.toString(),
    ext,
    ...(headers ? { headers } : {}),
  };
}

export async function tryParallelHttpsDownload(args: {
  readonly rawInfoJson: string | undefined;
  readonly provider: string;
  readonly plan: DownloadPlan;
  readonly scratch: string;
  readonly index: number;
  readonly step: string;
  readonly config: EngineConfig;
  readonly resolver: MediaResolver;
  readonly budget?: SharedByteBudget;
  readonly fileProgress: (fraction: number, extra?: Partial<JobProgress>) => JobProgress;
  readonly report: (update: { state: JobState; step: string; progress: JobProgress }) => void;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly path: string;
      readonly freshlyMuxed: boolean;
      readonly deferredConversion?: ConversionSpec;
    }
  | undefined
> {
  const { plan, config, resolver, scratch, index, step, signal } = args;
  if (plan.fetch.via !== 'ytdlp') return undefined;
  if (!args.rawInfoJson || !resolver.dispatcher) return undefined;
  if (config.proxyFor(args.provider)) return undefined;
  if (plan.fetch.remux) return undefined;
  if (
    plan.fetch.audio &&
    (plan.fetch.merge || !DIRECT_AUDIO_CONTAINERS.has(plan.fetch.audio.format))
  ) {
    return undefined;
  }

  let parsedInfo: YtdlpInfo;
  try {
    parsedInfo = JSON.parse(args.rawInfoJson) as YtdlpInfo;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsedInfo.formats) || !parsedInfo.formats.length) return undefined;

  const allowUrl = (candidate: URL): boolean =>
    !(
      (resolver as Partial<{ isBlocked: (target: string | URL) => boolean }>).isBlocked?.(
        candidate,
      ) === true
    ) && !hostMatchesAny(candidate.hostname, config.blockedHosts);

  const selector = plan.fetch.selector.trim();
  const pairMatch = PAIR_SELECTOR_RE.exec(selector);

  if (pairMatch?.[1] && pairMatch[2]) {
    const videoSource = findDirectHttpsFormat(
      parsedInfo.formats,
      pairMatch[1],
      plan.fetch.headers,
      config,
      resolver,
    );
    const audioSource = findDirectHttpsFormat(
      parsedInfo.formats,
      pairMatch[2],
      plan.fetch.headers,
      config,
      resolver,
    );
    if (!videoSource || !audioSource) return undefined;

    const videoPath = join(scratch, `video.${videoSource.ext}`);
    const audioPath = join(scratch, `audio.${audioSource.ext}`);
    const container = plan.fetch.merge ?? plan.container;
    const mergedPath = join(scratch, `media.${container}`);

    args.budget?.resetItem(index);
    const maxBytes = args.budget ? args.budget.remainingFor(index) : config.maxFilesizeBytes;

    let videoDone = 0;
    let audioDone = 0;
    let videoTotal: number | undefined;
    let audioTotal: number | undefined;
    const startedAt = Date.now();
    const pairAbort = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, pairAbort.signal]) : pairAbort.signal;

    const checkCombinedBudget = (): void => {
      const done = videoDone + audioDone;
      if (done > maxBytes && !pairAbort.signal.aborted) {
        pairAbort.abort(seraError('TOO_LARGE', { detail: `body exceeded ${maxBytes} bytes` }));
      }
      args.budget?.reportProgress(index, done);
    };

    const reportCombined = (): void => {
      checkCombinedBudget();
      if (pairAbort.signal.aborted || signal?.aborted) return;
      const done = videoDone + audioDone;
      const total =
        videoTotal !== undefined && audioTotal !== undefined
          ? videoTotal + audioTotal
          : plan.filesizeBytes;
      const elapsed = (Date.now() - startedAt) / 1000;
      const speed = elapsed > 0 ? done / elapsed : undefined;
      const fraction = total && total > 0 ? Math.min(0.99, done / total) * DOWNLOAD_SHARE : 0;
      args.report({
        state: 'downloading',
        step,
        progress: args.fileProgress(fraction, {
          bytesDownloaded: done,
          ...(total ? { bytesTotal: total } : {}),
          ...(speed ? { speedBytesPerSecond: speed } : {}),
          ...(speed && total && speed > 0
            ? { etaSeconds: Math.max(0, (total - done) / speed) }
            : {}),
        }),
      });
    };

    const downloads = [
      downloadDirect({
        url: videoSource.url,
        destination: videoPath,
        dispatcher: resolver.dispatcher,
        maxBytes,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        allowPrivateAddresses: config.allowPrivateAddresses,
        allowUrl,
        ...(videoSource.headers ? { headers: videoSource.headers } : {}),
        signal: combinedSignal,
        onBytes: (bytesDownloaded) => {
          videoDone = bytesDownloaded;
          checkCombinedBudget();
        },
        onProgress: (p) => {
          videoDone = p.bytesDownloaded;
          if (p.bytesTotal) videoTotal = p.bytesTotal;
          reportCombined();
        },
      }),
      downloadDirect({
        url: audioSource.url,
        destination: audioPath,
        dispatcher: resolver.dispatcher,
        maxBytes,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        allowPrivateAddresses: config.allowPrivateAddresses,
        allowUrl,
        ...(audioSource.headers ? { headers: audioSource.headers } : {}),
        signal: combinedSignal,
        onBytes: (bytesDownloaded) => {
          audioDone = bytesDownloaded;
          checkCombinedBudget();
        },
        onProgress: (p) => {
          audioDone = p.bytesDownloaded;
          if (p.bytesTotal) audioTotal = p.bytesTotal;
          reportCombined();
        },
      }),
    ] as const;

    try {
      await Promise.all(downloads);

      args.report({
        state: 'merging',
        step: 'Merging video and audio',
        progress: args.fileProgress(DOWNLOAD_SHARE),
      });

      await muxStreams({
        videoPath,
        audioPath,
        output: mergedPath,
        container,
        ffmpegPath: config.ffmpegPath,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        maxOutputBytes: maxBytes,
        threads: config.ffmpegThreads,
        ...(signal ? { signal } : {}),
      });

      await Promise.all([
        rm(videoPath, { force: true }).catch(() => undefined),
        rm(audioPath, { force: true }).catch(() => undefined),
      ]);
      return { path: mergedPath, freshlyMuxed: true };
    } catch (error) {
      if (!pairAbort.signal.aborted) {
        pairAbort.abort(error);
      }
      await Promise.allSettled(downloads);
      await Promise.all([
        rm(videoPath, { force: true }).catch(() => undefined),
        rm(audioPath, { force: true }).catch(() => undefined),
        rm(mergedPath, { force: true }).catch(() => undefined),
      ]);
      const effectiveError =
        pairAbort.signal.reason instanceof SeraError
          ? pairAbort.signal.reason
          : signal?.aborted && signal.reason instanceof SeraError
            ? signal.reason
            : error;
      if (
        signal?.aborted ||
        (effectiveError instanceof SeraError &&
          (effectiveError.code === 'CANCELLED' ||
            effectiveError.code === 'TOO_LARGE' ||
            effectiveError.code === 'BLOCKED_ADDRESS'))
      ) {
        throw effectiveError;
      }
      return undefined;
    }
  }

  const primaryCandidate = plan.fetch.audio ? (selector.split('/')[0]?.trim() ?? '') : selector;
  const singleMatch = SINGLE_SELECTOR_RE.exec(primaryCandidate);
  if (singleMatch?.[1] && !plan.fetch.merge) {
    const source = findDirectHttpsFormat(
      parsedInfo.formats,
      singleMatch[1],
      plan.fetch.headers,
      config,
      resolver,
    );
    if (!source) return undefined;
    const output = join(scratch, `media.${source.ext}`);
    args.budget?.resetItem(index);
    const maxBytes = args.budget ? args.budget.remainingFor(index) : config.maxFilesizeBytes;
    try {
      await downloadDirect({
        url: source.url,
        destination: output,
        dispatcher: resolver.dispatcher,
        maxBytes,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        allowPrivateAddresses: config.allowPrivateAddresses,
        allowUrl,
        ...(source.headers ? { headers: source.headers } : {}),
        ...(signal ? { signal } : {}),
        ...(args.budget
          ? {
              onBytes: (bytesDownloaded: number) => {
                args.budget?.reportProgress(index, bytesDownloaded);
              },
            }
          : {}),
        onProgress: (progress) => {
          args.budget?.reportProgress(index, progress.bytesDownloaded);
          const fraction = progress.bytesTotal
            ? (progress.bytesDownloaded / progress.bytesTotal) * DOWNLOAD_SHARE
            : 0;
          args.report({
            state: 'downloading',
            step,
            progress: args.fileProgress(fraction, {
              bytesDownloaded: progress.bytesDownloaded,
              ...(progress.bytesTotal ? { bytesTotal: progress.bytesTotal } : {}),
              ...(progress.speedBytesPerSecond
                ? { speedBytesPerSecond: progress.speedBytesPerSecond }
                : {}),
              ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
            }),
          });
        },
      });
      if (plan.fetch.audio) {
        const container = plan.fetch.audio.format as Extract<
          ConversionSpec,
          { kind: 'audio' }
        >['container'];
        const bitrateKbps = parseAudioBitrateKbps(plan.audioBitrateKbps, plan.fetch.audio.quality);
        return {
          path: output,
          freshlyMuxed: false,
          deferredConversion: {
            kind: 'audio',
            container,
            ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
          },
        };
      }
      return { path: output, freshlyMuxed: false };
    } catch (error) {
      await rm(output, { force: true }).catch(() => undefined);
      if (
        signal?.aborted ||
        (error instanceof SeraError &&
          (error.code === 'CANCELLED' ||
            error.code === 'TOO_LARGE' ||
            error.code === 'BLOCKED_ADDRESS'))
      ) {
        throw error;
      }
      return undefined;
    }
  }

  return undefined;
}
