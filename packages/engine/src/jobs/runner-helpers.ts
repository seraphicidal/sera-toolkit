import { copyFile, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { TrimRange } from '@sera/contracts/types';
import type { EngineConfig } from '../config.js';
import type { ConversionSpec } from '../convert/ffmpeg.js';
import { seraError, SeraError } from '../errors.js';
import { nodeSupportsProvider, type RemoteExtraction } from '../extract/remote.js';
import type { NetworkClass } from '../extract/router.js';
import { importExpired, type ImportedEntry } from '../providers/instagram-media.js';
import {
  planKey,
  type DownloadPlan,
  type ResolvedItem,
  type ResolvedMedia,
} from '../providers/types.js';
import { contradicts, sniffContainer, SNIFF_BYTES } from '../util/sniff.js';

export interface JobSelection {
  readonly itemIndex: number;
  readonly sourceId?: string;
  readonly planKey: string;
}

export interface JobSubtitles {
  readonly lang: string;
  readonly auto: boolean;
  readonly format: 'srt' | 'vtt' | 'embed';
  readonly only: boolean;
}

export interface ImportedJob {
  readonly entries: readonly ImportedEntry[];
  readonly title: string;
  readonly author?: string;
  readonly expiresAt?: number;
}

interface MatchedSelection {
  readonly item: ResolvedItem;
  readonly plan: DownloadPlan;
}

export interface SharedByteBudget {
  remainingFor(index: number): number;
  resetItem(index: number): void;
  reportProgress(index: number, bytes: number): void;
  recordFile(index: number, path: string, extraBytes?: number): Promise<number>;
}

export const SECTION_STALL_MS = 20_000;

export const FORMAT_FALLBACK_ANSWERS = new Set([
  'FORMAT_UNAVAILABLE',
  'STREAM_403',
  'CDN_DOWNLOAD_FAILURE',
  'SOURCE_ERROR',
]);

export const NON_FALLBACK_TRIM_CODES = new Set([
  'TOO_LARGE',
  'BLOCKED_ADDRESS',
  'DRM_PROTECTED',
  'PRIVATE_CONTENT',
  'LOGIN_REQUIRED',
  'AGE_RESTRICTED',
  'GEO_RESTRICTED',
]);

export function createByteBudget(
  limitBytes: number,
  onExceed: (error: SeraError) => void,
): SharedByteBudget {
  const bytesByItem = new Map<number, number>();
  let exceeded = false;

  const totalBytes = (): number => {
    let total = 0;
    for (const value of bytesByItem.values()) total += value;
    return total;
  };

  const makeError = (total: number): SeraError =>
    seraError('TOO_LARGE', {
      message: 'The output exceeds the maximum allowed size.',
      hint: 'Try a lower quality or fewer items.',
      detail: `${total} bytes exceeded shared limit of ${limitBytes}`,
    });

  const triggerExceed = (total: number): SeraError => {
    const err = makeError(total);
    if (!exceeded) {
      exceeded = true;
      onExceed(err);
    }
    return err;
  };

  return {
    remainingFor(index: number): number {
      const current = bytesByItem.get(index) ?? 0;
      const others = totalBytes() - current;
      const remaining = limitBytes - others;
      if (remaining <= 0) {
        throw triggerExceed(others);
      }
      return remaining;
    },
    resetItem(index: number): void {
      bytesByItem.set(index, 0);
    },
    reportProgress(index: number, bytes: number): void {
      bytesByItem.set(index, Math.max(0, bytes));
      const total = totalBytes();
      if (total > limitBytes) {
        triggerExceed(total);
      }
    },
    async recordFile(index: number, path: string, extraBytes = 0): Promise<number> {
      const size = await stat(path).then(
        (info) => (info.isFile() ? info.size : 0),
        () => 0,
      );
      bytesByItem.set(index, size + extraBytes);
      const total = totalBytes();
      if (total > limitBytes) {
        throw triggerExceed(total);
      }
      return size;
    },
  };
}

export function localExtractorArgs(
  provider: string,
  planArgs: readonly string[] | undefined,
  config: EngineConfig,
): readonly string[] {
  const args = planArgs ? [...planArgs] : [];
  if (provider === 'youtube' && config.youtube.potProviderUrl) {
    const potArg = `youtubepot-bgutilhttp:base_url=${config.youtube.potProviderUrl}`;
    if (!args.some((arg) => arg.toLowerCase().startsWith('youtubepot-bgutilhttp:base_url='))) {
      args.push(potArg);
    }
  }
  return args;
}

export function matchSelection(resolved: ResolvedMedia, selection: JobSelection): MatchedSelection {
  const item =
    (selection.sourceId
      ? resolved.items.find((candidate) => candidate.sourceId === selection.sourceId)
      : undefined) ??
    resolved.items.find((candidate) => candidate.index === selection.itemIndex) ??
    resolved.items[selection.itemIndex];

  if (!item) {
    throw seraError('EXPIRED', {
      message: 'That item is no longer part of this post.',
      detail: `item ${selection.itemIndex} not found among ${resolved.items.length}`,
    });
  }

  const plan = item.plans.find((candidate) => planKey(candidate) === selection.planKey);
  if (!plan) {
    throw seraError('EXPIRED', {
      message: 'The quality you chose is no longer available.',
      hint: 'Analyze the link again to see the current options.',
      detail: `plan ${selection.planKey} missing`,
    });
  }
  return { item, plan };
}

export function assertImportFresh(imported: ImportedJob, now = Date.now()): void {
  if (imported.expiresAt !== undefined && imported.expiresAt * 1000 <= now) {
    throw importExpired('import: the media urls expired before the job reached them');
  }
}

export function isForbidden(error: unknown): boolean {
  return error instanceof SeraError && error.code === 'NETWORK_ERROR' && error.detail === 'GET 403';
}

export function assertWithinLimits(
  matched: readonly MatchedSelection[],
  config: EngineConfig,
): void {
  let total = 0;
  for (const { item, plan } of matched) {
    if (item.isLive) {
      throw seraError('LIVE_IN_PROGRESS');
    }
    if (item.duration && item.duration > config.maxDurationSeconds) {
      throw seraError('TOO_LONG', {
        message: `This server accepts media up to ${Math.round(config.maxDurationSeconds / 60)} minutes.`,
        detail: `${Math.round(item.duration)}s exceeds limit`,
      });
    }
    total += plan.filesizeBytes ?? 0;
  }
  if (total > config.maxFilesizeBytes) {
    throw seraError('TOO_LARGE', { detail: `${total} bytes across ${matched.length} items` });
  }
}

export function targetExtension(spec: ConversionSpec): string {
  switch (spec.kind) {
    case 'audio':
      return spec.container;
    case 'remux':
      return spec.container;
    case 'video':
      return spec.container;
    case 'gif':
      return 'gif';
  }
}

export function stepForPostprocessor(name: string, plan: DownloadPlan): string {
  switch (name) {
    case 'Merger':
      return 'Merging video and audio';
    case 'ExtractAudio':
      return `Converting to ${plan.container.toUpperCase()}`;
    case 'VideoRemuxer':
      return `Remuxing to ${plan.container.toUpperCase()}`;
    case 'MoveFiles':
      return 'Finishing up';
    default:
      return 'Processing';
  }
}

export function assertSubtitlesOffered(item: ResolvedItem, subtitles: JobSubtitles): void {
  const offered = item.subtitles?.some(
    (track) => track.lang === subtitles.lang && track.auto === subtitles.auto,
  );
  if (!offered) {
    throw seraError('MEDIA_UNAVAILABLE', {
      message: 'Those subtitles are not available any more.',
      detail: `subtitles ${subtitles.lang}${subtitles.auto ? ' (auto)' : ''} not offered`,
    });
  }
}

export function subtitleName(name: string, lang: string): string {
  const dot = name.lastIndexOf('.');
  const safe = lang.replace(/-orig$/, '').replace(/[^A-Za-z0-9_-]/g, '') || 'subtitles';
  if (dot <= 0) {
    return `${name}.${safe}`;
  }
  return `${name.slice(0, dot)}.${safe}${name.slice(dot)}`;
}

export async function moveFile(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
      await copyFile(source, destination);
      await unlink(source);
      return;
    }
    throw error;
  }
}

export function watchGrowth(directory: string, stallMs: number, onStall: () => void): () => void {
  let size = -1;
  let since = Date.now();
  let checking = false;
  let stopped = false;
  const timer = setInterval(
    () => {
      if (stopped || checking) return;
      checking = true;
      void directorySize(directory)
        .then((current) => {
          if (stopped) return;
          if (current !== size) {
            size = current;
            since = Date.now();
          } else if (Date.now() - since >= stallMs) {
            stopped = true;
            clearInterval(timer);
            onStall();
          }
        })
        .finally(() => {
          checking = false;
        });
    },
    Math.min(1000, Math.max(10, stallMs / 4)),
  );
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    total += await stat(join(directory, entry.name)).then(
      (info) => info.size,
      () => 0,
    );
  }
  return total;
}

export function sectionIsUsable(
  probed:
    | { readonly durationSeconds?: number; readonly video?: unknown; readonly audio?: unknown }
    | undefined,
  range: TrimRange,
  itemDuration?: number,
): boolean {
  if (!probed || (!probed.video && !probed.audio)) return false;
  const end = range.end ?? itemDuration;
  if (end === undefined) return probed.durationSeconds === undefined || probed.durationSeconds > 0;
  if (probed.durationSeconds === undefined) return false;
  const expected = end - range.start;
  return Math.abs(probed.durationSeconds - expected) <= Math.max(1, expected * 0.1);
}

export async function findSingleFile(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.endsWith('.part') &&
        !entry.name.endsWith('.tmp') &&
        entry.name !== 'info.json' &&
        !entry.name.endsWith('.info.json'),
    )
    .map((entry) => entry.name);

  if (!files.length) {
    throw seraError('MEDIA_UNAVAILABLE', {
      message: 'The download completed without producing a file.',
      detail: `empty scratch dir ${directory}`,
    });
  }
  if (files.length === 1) return join(directory, files[0]!);

  const sized = await Promise.all(
    files.map(async (name) => ({
      name,
      size: await stat(join(directory, name))
        .then((s) => s.size)
        .catch(() => 0),
    })),
  );
  sized.sort((a, b) => b.size - a.size);
  return join(directory, sized[0]!.name);
}

export function canUseRawInfoJson(
  rawInfoUrl: string | undefined,
  target: string,
  resolvedUrl: string,
  fetchTarget: string | undefined,
  usePlaylistItem: boolean,
): boolean {
  if (rawInfoUrl !== undefined) {
    return rawInfoUrl === target || (usePlaylistItem && rawInfoUrl === resolvedUrl);
  }
  return !fetchTarget || fetchTarget === resolvedUrl;
}

export function shouldUsePlaylistItem(
  resolved: ResolvedMedia,
  item: ResolvedItem,
  fetchTarget: string | undefined,
): boolean {
  if (resolved.items.length <= 1 && item.index <= 0) return false;
  if (!fetchTarget || fetchTarget === resolved.url) return true;
  const distinctTargets = new Set<string>();
  let itemsWithThisTarget = 0;
  for (const candidate of resolved.items) {
    const itemTargets = new Set<string>();
    for (const candidatePlan of candidate.plans) {
      if (candidatePlan.fetch.via === 'ytdlp' && candidatePlan.fetch.target) {
        itemTargets.add(candidatePlan.fetch.target);
        distinctTargets.add(candidatePlan.fetch.target);
      }
    }
    if (itemTargets.has(fetchTarget)) itemsWithThisTarget += 1;
  }
  if (resolved.metadata?.isCollectionTarget === true) {
    return distinctTargets.size <= 1;
  }
  return itemsWithThisTarget > 1 && distinctTargets.size === 1;
}

export function genericFallbackSelector(plan: DownloadPlan): string | undefined {
  if (plan.fetch.via !== 'ytdlp') return undefined;
  const selector = plan.fetch.selector.trim();
  if (/\b(?:best|worst)(?:video|audio)?\b/i.test(selector)) return undefined;
  if (plan.kind === 'audio') return 'bestaudio/best';
  if (plan.kind === 'video') return 'bestvideo+bestaudio/best';
  return undefined;
}

export function sameHeightFallbackSelector(plan: DownloadPlan): string | undefined {
  if (plan.kind !== 'video' || !plan.height || plan.fetch.via !== 'ytdlp') return undefined;
  const selector = plan.fetch.selector.trim();
  if (/\b(?:best|worst)(?:video|audio)?\b/i.test(selector)) return undefined;

  const h = plan.height;
  const plus = selector.indexOf('+');
  const rawAudioId = plus >= 0 ? selector.slice(plus + 1).trim() : undefined;
  const audioId = rawAudioId && /^[A-Za-z0-9_.-]+$/.test(rawAudioId) ? rawAudioId : undefined;

  if (plan.container === 'mov') {
    const vCodec = "[vcodec~='^(avc|h264|hev|hvc)']";
    const aCodec = "[acodec~='^(mp4a|aac|ac-3|ec-3)']";
    return audioId
      ? [
          `bestvideo[height=${h}][protocol^=http]${vCodec}+${audioId}`,
          `bestvideo[height=${h}][protocol^=http]${vCodec}+bestaudio[protocol^=http]${aCodec}`,
          `best[height=${h}][protocol^=http]${vCodec}`,
          `bestvideo[height=${h}]${vCodec}+${audioId}`,
          `bestvideo[height=${h}]${vCodec}+bestaudio${aCodec}`,
          `best[height=${h}]${vCodec}`,
        ].join('/')
      : [
          `best[height=${h}][protocol^=http]${vCodec}`,
          `bestvideo[height=${h}][protocol^=http]${vCodec}`,
          `best[height=${h}]${vCodec}`,
          `bestvideo[height=${h}]${vCodec}`,
        ].join('/');
  }

  if (plan.container === 'webm') {
    const vCodec = "[vcodec~='^(vp9|vp09|vp8|av01)']";
    return audioId
      ? [
          `bestvideo[height=${h}][protocol^=http]${vCodec}+${audioId}`,
          `bestvideo[height=${h}][protocol^=http]${vCodec}+bestaudio[protocol^=http][acodec=opus]`,
          `bestvideo[height=${h}][protocol^=http]+bestaudio[protocol^=http][acodec=opus]`,
          `bestvideo[height=${h}][protocol^=http]+bestaudio[protocol^=http]`,
          `best[height=${h}][protocol^=http]`,
          `bestvideo[height=${h}]+${audioId}`,
          `bestvideo[height=${h}]+bestaudio`,
          `best[height=${h}]`,
        ].join('/')
      : [
          `best[height=${h}][protocol^=http]${vCodec}`,
          `best[height=${h}][protocol^=http]`,
          `bestvideo[height=${h}][protocol^=http]${vCodec}`,
          `bestvideo[height=${h}][protocol^=http]`,
          `best[height=${h}]`,
          `bestvideo[height=${h}]`,
        ].join('/');
  }

  return audioId
    ? [
        `bestvideo[height=${h}][protocol^=http][vcodec^=avc]+${audioId}`,
        `bestvideo[height=${h}][protocol^=http][ext=mp4]+${audioId}`,
        `bestvideo[height=${h}][protocol^=http]+${audioId}`,
        `bestvideo[height=${h}][protocol^=http][vcodec^=avc]+bestaudio[protocol^=http][acodec^=mp4a]`,
        `bestvideo[height=${h}][protocol^=http][ext=mp4]+bestaudio[protocol^=http][acodec^=mp4a]`,
        `bestvideo[height=${h}][protocol^=http]+bestaudio[protocol^=http][acodec^=mp4a]`,
        `best[height=${h}][protocol^=http][ext=mp4]`,
        `best[height=${h}][protocol^=http]`,
        `bestvideo[height=${h}]+${audioId}`,
        `bestvideo[height=${h}]+bestaudio[acodec^=mp4a]`,
        `bestvideo[height=${h}]+bestaudio`,
        `best[height=${h}]`,
      ].join('/')
    : [
        `best[height=${h}][protocol^=http][ext=mp4]`,
        `best[height=${h}][protocol^=http]`,
        `bestvideo[height=${h}][protocol^=http][vcodec^=avc]+bestaudio[protocol^=http][acodec^=mp4a]`,
        `bestvideo[height=${h}][protocol^=http]+bestaudio[protocol^=http][acodec^=mp4a]`,
        `bestvideo[height=${h}][protocol^=http]`,
        `best[height=${h}]`,
        `bestvideo[height=${h}]+bestaudio`,
        `bestvideo[height=${h}]`,
      ].join('/');
}

export function lowerQualityAlternatives(
  item: ResolvedItem,
  chosen: DownloadPlan,
): readonly DownloadPlan[] {
  const ceiling = chosen.height ?? Number.POSITIVE_INFINITY;
  return item.plans
    .filter(
      (plan) =>
        plan !== chosen &&
        plan.kind === chosen.kind &&
        planKey(plan) !== planKey(chosen) &&
        (plan.height ?? 0) < ceiling,
    )
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))
    .slice(0, 2);
}

export async function headOf(path: string): Promise<Buffer> {
  try {
    const handle = await open(path, 'r');
    try {
      const head = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await handle.read(head, 0, SNIFF_BYTES, 0);
      return head.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return Buffer.alloc(0);
  }
}

export async function renameToActualFormat(path: string, claimed: string): Promise<string> {
  const head = await headOf(path);
  if (!head.length) return path;

  const actual = sniffContainer(head);
  if (actual === 'exe' && claimed !== 'exe') {
    throw seraError('MEDIA_UNAVAILABLE', {
      message: 'The source returned an unexpected file type instead of media.',
      detail: 'downloaded payload has executable PE header',
    });
  }
  if (!actual || !contradicts(claimed, actual)) return path;

  const corrected = path.replace(/\.[^.]+$/, `.${actual}`);
  await rename(path, corrected);
  return corrected;
}

export function remoteNetworkClassFor(
  remoteBackend: string,
  providerId: string,
  needsInstagramSession: boolean,
  remote: RemoteExtraction,
): NetworkClass | undefined {
  if (
    remoteBackend === 'residential' ||
    remoteBackend === 'datacenter' ||
    remoteBackend === 'unknown'
  ) {
    return remoteBackend;
  }
  if (!needsInstagramSession) return undefined;
  const statuses = typeof remote.status === 'function' ? remote.status() : [];
  const sessionNodes = statuses.filter(
    (node) =>
      node.healthy &&
      nodeSupportsProvider(node.providers, providerId) &&
      (node.features ?? []).includes('instagram-session'),
  );
  if (!sessionNodes.length) return 'residential';
  const classes = new Set(sessionNodes.map((node) => node.networkClass));
  return classes.size === 1 ? sessionNodes[0]!.networkClass : undefined;
}
