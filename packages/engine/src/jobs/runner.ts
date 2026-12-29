import {
  copyFile,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type {
  JobProgress,
  JobResult,
  JobState,
  PackagingMode,
  TaskRequester,
  TrimRange,
} from '@sera/contracts/types';
import { trimSuffix } from '@sera/contracts/types';
import type { EngineConfig } from '../config.js';
import { convert, probe, type ConversionSpec } from '../convert/ffmpeg.js';
import { squareCover, tagAudio, TAGGABLE_AUDIO } from '../convert/tags.js';
import { trimMedia } from '../convert/trim.js';
import { seraError, SeraError } from '../errors.js';
import { downloadDirect } from '../extract/direct-download.js';
import { download as ytdlpDownload, downloadSubtitles } from '../extract/ytdlp.js';
import { classifyFailure, isDefinitive } from '../extract/failure.js';
import { logSafeUrl, type Logger } from '../logging.js';
import {
  importExpired,
  importRefused,
  isAllowedMediaUrl,
  mediaFromImport,
  type ImportedEntry,
} from '../providers/instagram-media.js';
import type { DownloadPlan, ResolvedItem, ResolvedMedia } from '../providers/types.js';
import { planKey } from '../providers/types.js';
import {
  contradicts,
  isExecutableHeader,
  sniffContainer,
  sniffTextImposter,
  SNIFF_BYTES,
} from '../util/sniff.js';
import { hostMatchesAny } from '../security/url.js';
import type { MediaResolver } from '../resolver.js';
import {
  hasAlternativeNode,
  nodeSupportsProvider,
  requiredFeatures,
  type RemoteExtraction,
} from '../extract/remote.js';
import type { NetworkClass } from '../extract/router.js';
import { mimeTypeFor, type Workspace, type WorkspaceManager } from '../storage/workspace.js';
import {
  assertSafeFilename,
  dedupeFilename,
  mediaFilename,
  sanitizeStem,
} from '../util/filename.js';
import { createZip } from './zip.js';

export interface JobSelection {
  readonly itemIndex: number;
  readonly sourceId?: string;
  readonly planKey: string;
}

export interface JobSpec {
  readonly jobId: string;
  readonly provider: string;
  readonly url: string;
  readonly selections: readonly JobSelection[];
  readonly packaging: PackagingMode;
  readonly filename?: string;
  readonly trim?: TrimRange;
  readonly subtitles?: JobSubtitles;
  readonly imported?: ImportedJob;
  readonly resolvedMedia?: ResolvedMedia;
  readonly rawInfoJson?: string;
  readonly rawInfoUrl?: string;
  readonly resolvedAt?: number;
  readonly requester?: TaskRequester;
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

export interface JobUpdate {
  readonly state: JobState;
  readonly step: string;
  readonly progress: JobProgress;
}

export type ReportFn = (update: JobUpdate) => void;

export interface JobRunnerDependencies {
  readonly config: EngineConfig;
  readonly logger: Logger;
  readonly resolver: MediaResolver;
  readonly workspaces: WorkspaceManager;
  readonly remote?: RemoteExtraction;
}

const DOWNLOAD_SHARE = 0.85;

export class JobRunner {
  constructor(private readonly deps: JobRunnerDependencies) {}

  async run(
    spec: JobSpec,
    report: ReportFn,
    signal?: AbortSignal,
    options?: { readonly onHandledBy?: (nodeId: string) => void },
  ): Promise<JobResult> {
    const startedAt = Date.now();
    const { config, logger, resolver, workspaces } = this.deps;

    if (spec.selections.length > config.maxItemsPerJob) {
      throw seraError('TOO_LARGE', {
        message: `A single download can include at most ${config.maxItemsPerJob} items.`,
        detail: `${spec.selections.length} selections`,
      });
    }

    if (
      (resolver as Partial<{ isBlocked: (target: string | URL) => boolean }>).isBlocked?.(
        new URL(spec.url),
      ) === true
    ) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
    }

    report({ state: 'resolving', step: 'Reading the link', progress: { percent: 0 } });

    const isResolvedFresh =
      Boolean(spec.resolvedMedia) &&
      (!spec.resolvedAt || Date.now() - spec.resolvedAt < 30 * 60_000);

    const resolved = spec.imported
      ? mediaFromImport({
          url: spec.url,
          title: spec.imported.title,
          ...(spec.imported.author ? { author: spec.imported.author } : {}),
          entries: spec.imported.entries,
        })
      : isResolvedFresh
        ? spec.resolvedMedia!
        : await resolver.resolveCanonical(new URL(spec.url), spec.provider, signal, {
            activityId: spec.jobId,
            ...(spec.requester ? { requester: spec.requester } : {}),
            ...(options?.onHandledBy ? { onHandledBy: options.onHandledBy } : {}),
          });
    const matched = spec.selections.map((selection) => matchSelection(resolved, selection));

    assertWithinLimits(matched, config);

    const workspace = await workspaces.create(spec.jobId);
    const totalFiles = matched.length;
    const produced: { path: string; name: string; probedValid?: boolean }[] = [];
    const taken = new Set<string>();
    const delivered: { requested: string; actual: string }[] = [];

    const remoteBackend = resolved.remoteBackend;
    if (remoteBackend && this.deps.remote) {
      report({ state: 'downloading', step: 'Downloading', progress: { percent: 0 } });
      const needsInstagramSession =
        remoteBackend === 'instagram-session' ||
        (spec.provider === 'instagram' &&
          (resolved.metadata?.source === 'web-api' ||
            ((resolved.type === 'collection' ||
              resolved.items.some((item) => item.kind === 'image')) &&
              resolved.metadata?.source !== 'oembed' &&
              resolved.metadata?.source !== 'embed')));
      const networkClass = remoteNetworkClassFor(
        remoteBackend,
        spec.provider,
        needsInstagramSession,
        this.deps.remote,
      );
      let files: readonly { name: string; mimeType: string; path: string }[] = [];
      const remoteTaskIds = new Set<string>();
      const remoteDispatchIds = new Set<string>();
      const jobItems = matched.map(({ item }) => ({
        index: item.index,
        ...(item.sourceId ? { sourceId: item.sourceId } : {}),
      }));
      const neededFeatures = requiredFeatures({
        ...(needsInstagramSession ? { requires: ['instagram-session'] as const } : {}),
        ...(spec.trim ? { trim: spec.trim } : {}),
        ...(spec.subtitles ? { subtitles: spec.subtitles } : {}),
        items: jobItems,
      });
      const triedNodes: string[] = [];
      try {
        for (;;) {
          let claimedBy: string | undefined;
          try {
            files = await this.deps.remote.dispatchJob(
              {
                kind: 'job',
                url: spec.url,
                providerId: spec.provider,
                ...(networkClass ? { networkClass } : {}),
                ...(needsInstagramSession ? { requires: ['instagram-session'] } : {}),
                ...(triedNodes.length ? { avoid: [...triedNodes] } : {}),
                planKeys: matched.map(({ plan }) => planKey(plan)),
                items: jobItems,
                ...(spec.filename ? { filename: spec.filename } : {}),
                ...(spec.trim ? { trim: spec.trim } : {}),
                ...(spec.subtitles ? { subtitles: spec.subtitles } : {}),
                activityId: spec.jobId,
                ...(spec.requester ? { requester: spec.requester } : {}),
              },
              {
                onClaimed: (nodeId) => {
                  claimedBy = nodeId;
                  options?.onHandledBy?.(nodeId);
                },
                onTaskId: (taskId) => {
                  remoteTaskIds.add(taskId);
                },
                onDispatchId: (dispatchId) => {
                  remoteDispatchIds.add(dispatchId);
                },
                onProgress: (progress) =>
                  report({
                    state: 'downloading',
                    step: progress.step,
                    progress: {
                      percent: Math.min(99, progress.percent),
                      ...(progress.bytesDownloaded !== undefined
                        ? { bytesDownloaded: Math.round(progress.bytesDownloaded) }
                        : {}),
                      ...(progress.bytesTotal !== undefined
                        ? { bytesTotal: Math.round(progress.bytesTotal) }
                        : {}),
                      ...(progress.speedBytesPerSecond !== undefined
                        ? { speedBytesPerSecond: progress.speedBytesPerSecond }
                        : {}),
                      ...(progress.etaSeconds !== undefined
                        ? { etaSeconds: progress.etaSeconds }
                        : {}),
                    },
                  }),
                ...(signal ? { signal } : {}),
              },
            );
            break;
          } catch (error) {
            const failure = classifyFailure(error);
            const code = SeraError.from(error).code;
            if (
              !claimedBy ||
              isDefinitive(failure) ||
              code === 'TOO_LARGE' ||
              code === 'TOO_LONG' ||
              code === 'PROVIDER_AUTH_REQUIRED' ||
              signal?.aborted
            ) {
              throw error;
            }
            triedNodes.push(claimedBy);
            await this.deps.remote.refreshStatus?.().catch(() => undefined);
            const hasAlternative = hasAlternativeNode(
              this.deps.remote,
              spec.provider,
              spec.url,
              networkClass,
              triedNodes,
              neededFeatures,
            );
            if (!hasAlternative) throw error;
          }
        }

        if (!files.length) {
          throw seraError('MEDIA_UNAVAILABLE', { detail: 'remote task produced no files' });
        }
        for (const file of files) {
          const safeName = assertSafeFilename(basename(file.name));
          const name = dedupeFilename(safeName, taken);
          const destination = workspace.outputPath(name);
          await moveFile(file.path, destination);
          produced.push({ path: destination, name, probedValid: true });
        }
      } finally {
        const uploads = new Set<string>();
        for (const file of files) {
          const directory = dirname(file.path);
          if (basename(directory).startsWith('remote-')) {
            uploads.add(directory);
          }
        }
        for (const taskId of remoteTaskIds) {
          uploads.add(join(config.dataDir, `remote-${taskId}`));
        }
        for (const directory of uploads) {
          await rm(directory, { recursive: true, force: true }).catch(() => undefined);
        }
        for (const dispatchId of remoteDispatchIds) {
          await this.deps.remote.acknowledgeDispatch?.(dispatchId).catch(() => undefined);
        }
      }

      logger.info(
        {
          jobId: spec.jobId,
          provider: spec.provider,
          strategy: remoteBackend,
          files: produced.length,
        },
        'job completed on a remote extraction backend',
      );
    } else {
      options?.onHandledBy?.('server');
      type ItemResult =
        | {
            readonly kind: 'subtitles';
            readonly index: number;
            readonly path: string;
            readonly item: ResolvedItem;
            readonly plan: DownloadPlan;
          }
        | {
            readonly kind: 'media';
            readonly index: number;
            readonly finished: string;
            readonly used: DownloadPlan;
            readonly item: ResolvedItem;
            readonly plan: DownloadPlan;
            readonly subtitlePath?: string;
            readonly probedValid?: boolean;
          };

      const results = new Array<ItemResult>(totalFiles);
      const itemFractions = new Array<number>(totalFiles).fill(0);
      let lastReportedPercent = 0;
      const willPackageZip =
        spec.packaging === 'zip' ||
        (spec.packaging === 'auto' &&
          (totalFiles > 1 ||
            Boolean(spec.subtitles && !spec.subtitles.only && spec.subtitles.format !== 'embed')));
      const itemProgressCap = willPackageZip ? 90 : 99;

      let rawInfoJson = isResolvedFresh ? spec.rawInfoJson : undefined;
      let rawInfoUrl = isResolvedFresh ? spec.rawInfoUrl : undefined;
      if (!rawInfoJson && !spec.imported) {
        const cacheLookup = resolver as Partial<{
          getCached: (
            providerId: string,
            url: string,
          ) => { readonly rawInfoJson?: string; readonly rawInfoUrl?: string } | undefined;
        }>;
        const cached =
          cacheLookup.getCached?.(spec.provider, resolved.url) ??
          (resolved.url !== spec.url
            ? cacheLookup.getCached?.(spec.provider, spec.url)
            : undefined);
        if (cached?.rawInfoJson) {
          rawInfoJson = cached.rawInfoJson;
          rawInfoUrl = cached.rawInfoUrl;
        }
      }

      let sharedInfoJsonPath: string | undefined;
      let sharedInfoJsonUrl: string | undefined = rawInfoUrl;
      const rawInfoSupportsRequestedSubtitles =
        !spec.subtitles?.auto || (rawInfoJson?.includes('"automatic_captions"') ?? false);
      if (rawInfoJson && rawInfoSupportsRequestedSubtitles) {
        if (sharedInfoJsonUrl === undefined) {
          try {
            const parsed = JSON.parse(rawInfoJson) as { webpage_url?: unknown };
            if (typeof parsed.webpage_url === 'string' && parsed.webpage_url.trim()) {
              sharedInfoJsonUrl = parsed.webpage_url.trim();
            }
          } catch {}
        }
        sharedInfoJsonPath = join(workspace.scratchDir, 'info.json');
        await writeFile(sharedInfoJsonPath, rawInfoJson, 'utf8');
      }

      const verifiedPaths = new Set<string>();
      const concurrency = Math.max(1, Math.min(config.itemConcurrency, totalFiles));
      const itemAbort = new AbortController();
      const onAbort = () => itemAbort.abort();
      signal?.addEventListener('abort', onAbort);

      const queue = matched.map((entry, index) => ({ ...entry, index }));
      let firstError: unknown;
      const budget = createByteBudget(config.maxFilesizeBytes, (error) => {
        firstError ??= error;
        itemAbort.abort();
      });

      const processItem = async (
        index: number,
        item: ResolvedItem,
        plan: DownloadPlan,
        itemSignal: AbortSignal,
      ): Promise<ItemResult> => {
        if (itemSignal.aborted) throw seraError('CANCELLED');
        if (spec.imported) assertImportFresh(spec.imported);

        const fileProgress = (fraction: number, extra: Partial<JobProgress> = {}): JobProgress => {
          itemFractions[index] = Math.min(1, Math.max(0, fraction));
          const sum = itemFractions.reduce((a, b) => a + b, 0);
          const percent = Math.min(
            itemProgressCap,
            Math.max(lastReportedPercent, (sum / totalFiles) * itemProgressCap),
          );
          lastReportedPercent = percent;
          const currentFile = Math.min(totalFiles, itemFractions.filter((f) => f >= 1).length + 1);
          return {
            percent,
            ...(totalFiles > 1 ? { currentFile, totalFiles } : {}),
            ...extra,
          };
        };

        const itemReport: ReportFn = (update) => {
          report(update);
        };

        if (spec.subtitles) assertSubtitlesOffered(item, spec.subtitles);

        if (spec.subtitles?.only) {
          itemReport({
            state: 'downloading',
            step: 'Downloading subtitles',
            progress: fileProgress(0),
          });
          const path = await this.fetchSubtitles({
            resolved,
            item,
            plan,
            workspace,
            index,
            subtitles: spec.subtitles,
            ...(sharedInfoJsonPath ? { loadInfoJsonPath: sharedInfoJsonPath } : {}),
            ...(sharedInfoJsonUrl !== undefined ? { rawInfoUrl: sharedInfoJsonUrl } : {}),
            signal: itemSignal,
          });
          await budget.recordFile(index, path);
          itemFractions[index] = 1;
          fileProgress(1);
          return { kind: 'subtitles', index, path, item, plan };
        }

        const coverDir = join(workspace.scratchDir, `cover-${index}`);
        const shouldPrefetchCover =
          plan.kind === 'audio' && !spec.imported && TAGGABLE_AUDIO.has(plan.container);
        const coverPromise = shouldPrefetchCover
          ? this.prepareCover({
              resolved,
              item,
              workspace,
              index,
              signal: itemSignal,
            }).catch(() => undefined)
          : undefined;

        try {
          const { path: downloaded, plan: used } = await this.fetchWithFallback({
            workspace,
            resolved,
            item,
            plan,
            index,
            report: itemReport,
            fileProgress,
            budget,
            verifiedPaths,
            ...(sharedInfoJsonPath ? { loadInfoJsonPath: sharedInfoJsonPath } : {}),
            ...(sharedInfoJsonUrl !== undefined ? { rawInfoUrl: sharedInfoJsonUrl } : {}),
            ...(spec.imported ? { imported: true } : {}),
            ...(spec.trim ? { trim: spec.trim } : {}),
            ...(spec.subtitles?.format === 'embed' ? { embedSubtitles: spec.subtitles } : {}),
            signal: itemSignal,
          });
          let itemBytes = await budget.recordFile(index, downloaded);

          const converted = used.convert
            ? await this.convertOne({
                input: downloaded,
                spec: used.convert,
                workspace,
                index,
                report: itemReport,
                fileProgress,
                budget,
                ...(item.duration !== undefined ? { durationSeconds: item.duration } : {}),
                signal: itemSignal,
              })
            : downloaded;
          if (used.convert) {
            if (converted !== downloaded) {
              await rm(downloaded, { force: true }).catch(() => undefined);
            }
            verifiedPaths.add(converted);
            itemBytes = await budget.recordFile(index, converted);
          }

          const finished =
            used.kind === 'audio'
              ? await this.tagOne({
                  input: converted,
                  resolved,
                  item,
                  workspace,
                  index,
                  ...(coverPromise ? { prefetchedCover: coverPromise } : {}),
                  ...(spec.imported ? { imported: true } : {}),
                  signal: itemSignal,
                })
              : converted;
          if (used.kind === 'audio') {
            if (finished !== converted) {
              await rm(converted, { force: true }).catch(() => undefined);
              verifiedPaths.add(finished);
            }
            itemBytes = await budget.recordFile(index, finished);
          }

          let subtitlePath: string | undefined;
          if (spec.subtitles && spec.subtitles.format !== 'embed') {
            itemReport({
              state: 'downloading',
              step: 'Downloading subtitles',
              progress: fileProgress(0.99),
            });
            subtitlePath = await this.fetchSubtitles({
              resolved,
              item,
              plan: used,
              workspace,
              index,
              subtitles: spec.subtitles,
              ...(sharedInfoJsonPath ? { loadInfoJsonPath: sharedInfoJsonPath } : {}),
              ...(sharedInfoJsonUrl !== undefined ? { rawInfoUrl: sharedInfoJsonUrl } : {}),
              signal: itemSignal,
            });
            await budget.recordFile(index, subtitlePath, itemBytes);
          }

          const probedValid = verifiedPaths.has(finished);
          itemFractions[index] = 1;
          fileProgress(1);
          return {
            kind: 'media',
            index,
            finished,
            used,
            item,
            plan,
            subtitlePath,
            ...(probedValid ? { probedValid: true } : {}),
          };
        } finally {
          if (coverPromise) {
            await coverPromise.catch(() => undefined);
            await rm(coverDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      };

      try {
        const worker = async () => {
          while (queue.length > 0) {
            if (itemAbort.signal.aborted) break;
            const next = queue.shift();
            if (!next) break;
            try {
              results[next.index] = await processItem(
                next.index,
                next.item,
                next.plan,
                itemAbort.signal,
              );
            } catch (error) {
              firstError ??= error;
              itemAbort.abort();
              break;
            }
          }
        };

        await Promise.all(Array.from({ length: concurrency }, () => worker()));
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }

      if (firstError) throw SeraError.from(firstError);
      if (signal?.aborted) throw seraError('CANCELLED');

      for (let i = 0; i < totalFiles; i++) {
        const res = results[i];
        if (!res) throw seraError('INTERNAL', { detail: 'missing item result' });
        if (res.kind === 'subtitles') {
          const name = dedupeFilename(
            subtitleName(
              this.nameFor(spec, resolved, res.item, res.plan, res.path, totalFiles),
              spec.subtitles!.lang,
            ),
            taken,
          );
          const destination = workspace.outputPath(name);
          await moveFile(res.path, destination);
          produced.push({ path: destination, name });
        } else {
          if (res.used !== res.plan) {
            delivered.push({ requested: res.plan.label, actual: res.used.label });
          }
          const name = dedupeFilename(
            this.nameFor(spec, resolved, res.item, res.used, res.finished, totalFiles),
            taken,
          );
          const destination = workspace.outputPath(name);
          await moveFile(res.finished, destination);
          produced.push({
            path: destination,
            name,
            ...(res.probedValid ? { probedValid: true } : {}),
          });

          if (res.subtitlePath) {
            const subExt = `.${spec.subtitles!.format}`;
            const subBase = /\.[^.]+$/.test(name)
              ? name.replace(/\.[^.]+$/, subExt)
              : `${name}${subExt}`;
            const subtitle = dedupeFilename(subtitleName(subBase, spec.subtitles!.lang), taken);
            const subtitleDestination = workspace.outputPath(subtitle);
            await moveFile(res.subtitlePath, subtitleDestination);
            produced.push({ path: subtitleDestination, name: subtitle });
          }
        }
      }
    }

    await workspace.clearScratch();
    await this.validateProduced(produced, signal);

    const packaged = await this.package(spec, resolved, workspace, produced, report, signal);
    const backend = spec.imported ? 'visitor-browser' : (remoteBackend ?? 'local');
    const result: JobResult = {
      ...packaged,
      delivery: {
        backend,
        ...(delivered.length ? { substituted: delivered } : {}),
      },
    };

    this.validateResultSize(result);

    logger.info(
      {
        jobId: spec.jobId,
        provider: spec.provider,
        source: logSafeUrl(spec.url),
        strategy: backend,
        ...(delivered.length ? { substituted: delivered } : {}),
        mediaType: resolved.type,
        mediaKinds: [...new Set(matched.map(({ item }) => item.kind))],
        outputFormat: result.isArchive
          ? 'zip'
          : [...new Set(matched.map(({ plan }) => plan.container))].join(','),
        files: produced.length,
        bytes: result.sizeBytes,
        durationMs: Date.now() - startedAt,
        outcome: 'success',
      },
      'job complete',
    );

    return result;
  }

  private async fetchWithFallback(args: {
    workspace: Workspace;
    resolved: ResolvedMedia;
    item: ResolvedItem;
    plan: DownloadPlan;
    index: number;
    report: ReportFn;
    fileProgress: (fraction: number, extra?: Partial<JobProgress>) => JobProgress;
    budget?: SharedByteBudget;
    verifiedPaths?: Set<string>;
    loadInfoJsonPath?: string;
    rawInfoUrl?: string;
    imported?: boolean;
    trim?: TrimRange;
    embedSubtitles?: JobSubtitles;
    signal?: AbortSignal;
  }): Promise<{ path: string; plan: DownloadPlan }> {
    const candidates = [args.plan, ...lowerQualityAlternatives(args.item, args.plan)];

    for (const [attempt, plan] of candidates.entries()) {
      try {
        return { path: await this.fetchOne({ ...args, plan }), plan };
      } catch (error) {
        const failure = classifyFailure(error);
        const next = candidates[attempt + 1];
        if (!next || !FORMAT_FALLBACK_ANSWERS.has(failure)) throw error;

        this.deps.logger.info(
          {
            jobId: args.workspace.jobId,
            provider: args.resolved.provider,
            failureClass: failure,
            requested: plan.label,
            fallingBackTo: next.label,
          },
          'the requested format could not be fetched; stepping down',
        );
      }
    }

    throw seraError('MEDIA_UNAVAILABLE', { detail: 'no format could be fetched' });
  }

  private async fetchOne(args: {
    workspace: Workspace;
    resolved: ResolvedMedia;
    item: ResolvedItem;
    plan: DownloadPlan;
    index: number;
    report: ReportFn;
    fileProgress: (fraction: number, extra?: Partial<JobProgress>) => JobProgress;
    budget?: SharedByteBudget;
    verifiedPaths?: Set<string>;
    loadInfoJsonPath?: string;
    rawInfoUrl?: string;
    imported?: boolean;
    trim?: TrimRange;
    embedSubtitles?: JobSubtitles;
    signal?: AbortSignal;
  }): Promise<string> {
    const { config } = this.deps;
    const { workspace, plan, item, index, report, fileProgress, signal } = args;

    const scratch = join(workspace.scratchDir, `sel-${index}`);
    await mkdir(scratch, { recursive: true });

    const loadInfoJsonPath = args.loadInfoJsonPath;

    const step = args.resolved.items.length > 1 ? `Downloading ${index + 1}` : 'Downloading';
    report({ state: 'downloading', step, progress: fileProgress(0) });

    if (plan.fetch.via === 'direct') {
      if (args.embedSubtitles) {
        throw seraError('MEDIA_UNAVAILABLE', {
          message: 'Subtitles cannot be embedded in this file.',
          detail: 'embed requested on a direct download',
        });
      }
      args.budget?.resetItem(index);
      const maxDownloadBytes = args.budget
        ? args.budget.remainingFor(index)
        : config.maxFilesizeBytes;
      const destination = join(scratch, `media.${plan.container}`);
      const importHosts = args.imported ? this.deps.resolver.importHosts : undefined;
      await downloadDirect({
        url: plan.fetch.url,
        destination,
        dispatcher: this.deps.resolver.dispatcher,
        maxBytes: maxDownloadBytes,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        allowPrivateAddresses: config.allowPrivateAddresses,
        ...(plan.fetch.headers ? { headers: plan.fetch.headers } : {}),
        allowUrl: (url: URL) =>
          !this.deps.resolver.isBlocked(url) &&
          !hostMatchesAny(url.hostname, config.blockedHosts) &&
          (!importHosts || isAllowedMediaUrl(url, importHosts)),
        ...(signal ? { signal } : {}),
        onProgress: (progress) => {
          args.budget?.reportProgress(index, progress.bytesDownloaded);
          const fraction = progress.bytesTotal
            ? (progress.bytesDownloaded / progress.bytesTotal) * DOWNLOAD_SHARE
            : 0;
          report({
            state: 'downloading',
            step,
            progress: fileProgress(fraction, {
              bytesDownloaded: progress.bytesDownloaded,
              ...(progress.bytesTotal ? { bytesTotal: progress.bytesTotal } : {}),
              ...(progress.speedBytesPerSecond
                ? { speedBytesPerSecond: progress.speedBytesPerSecond }
                : {}),
              ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
            }),
          });
        },
      }).catch((error: unknown) => {
        throw importHosts && isForbidden(error)
          ? importRefused('import: the cdn answered 403')
          : error;
      });
      const fetched = await renameToActualFormat(destination, plan.container);
      if (!args.trim) return fetched;

      report({ state: 'converting', step: 'Trimming', progress: fileProgress(DOWNLOAD_SHARE) });
      const trimmed = join(scratch, `trimmed${extname(fetched)}`);
      const maxTrimBytes = args.budget ? args.budget.remainingFor(index) : config.maxFilesizeBytes;
      await trimMedia({
        input: fetched,
        output: trimmed,
        range: args.trim,
        ffmpegPath: config.ffmpegPath,
        ffprobePath: config.ffprobePath,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        threads: config.ffmpegThreads,
        maxOutputBytes: maxTrimBytes,
        ...(signal ? { signal } : {}),
      });
      await rm(fetched, { force: true });
      return trimmed;
    }

    const fetchPlan = plan.fetch;
    let sawPostprocessor: string | undefined;

    const target = fetchPlan.target ?? args.resolved.url;
    if (
      fetchPlan.target &&
      (this.deps.resolver as Partial<{ isBlocked: (target: string | URL) => boolean }>).isBlocked?.(
        fetchPlan.target,
      ) === true
    ) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
    }
    const proxy = this.deps.resolver.egressProxy
      ? await this.deps.resolver.egressProxy(target, config.proxyFor(args.resolved.provider))
      : config.proxyFor(args.resolved.provider);

    const usePlaylistItem = shouldUsePlaylistItem(args.resolved, item, fetchPlan.target);
    const effectiveLoadInfoJsonPath =
      loadInfoJsonPath &&
      canUseRawInfoJson(
        args.rawInfoUrl,
        target,
        args.resolved.url,
        fetchPlan.target,
        usePlaylistItem,
      )
        ? loadInfoJsonPath
        : undefined;
    const effectiveExtractorArgs = localExtractorArgs(
      args.resolved.provider,
      fetchPlan.extractorArgs,
      config,
    );

    const runDownload = async (
      infoPath?: string,
      sections?: { start: number; end?: number; forceKeyframes: boolean },
      downloadSignal = signal,
      formatSelector = fetchPlan.selector,
    ) => {
      sawPostprocessor = undefined;
      args.budget?.resetItem(index);
      const maxDownloadBytes = args.budget
        ? args.budget.remainingFor(index)
        : config.maxFilesizeBytes;
      await rm(scratch, { recursive: true, force: true });
      await mkdir(scratch, { recursive: true });
      const cacheDir = config.dataDir ? join(config.dataDir, '.ytdlp-cache') : undefined;
      return ytdlpDownload({
        binary: config.ytdlpPath,
        ffmpegPath: config.ffmpegPath,
        ...(cacheDir ? { cacheDir } : {}),
        concurrentFragments: config.ytdlpConcurrentFragments,
        timeoutMs: config.jobTimeoutSeconds * 1000,
        url: target,
        format: formatSelector,
        workdir: scratch,
        outputTemplate: 'media.%(ext)s',
        maxFilesizeBytes: maxDownloadBytes,
        ...(proxy ? { proxy } : {}),
        ...(fetchPlan.useExtractors ? { useExtractors: fetchPlan.useExtractors } : {}),
        ...(fetchPlan.headers ? { headers: fetchPlan.headers } : {}),
        ...(infoPath ? { loadInfoJsonPath: infoPath } : {}),
        ...(fetchPlan.merge ? { mergeContainer: fetchPlan.merge } : {}),
        ...(fetchPlan.remux ? { remuxContainer: fetchPlan.remux } : {}),
        ...(fetchPlan.audio
          ? {
              audioFormat: fetchPlan.audio.format,
              ...(fetchPlan.audio.quality ? { audioQuality: fetchPlan.audio.quality } : {}),
            }
          : {}),
        ...(usePlaylistItem ? { playlistItem: item.index + 1 } : {}),
        ...(plan.filesizeBytes ? { expectedTotalBytes: plan.filesizeBytes } : {}),
        ...(effectiveExtractorArgs.length ? { extractorArgs: effectiveExtractorArgs } : {}),
        ...(args.embedSubtitles
          ? { subtitles: { lang: args.embedSubtitles.lang, auto: args.embedSubtitles.auto } }
          : {}),
        ...(sections ? { sections } : {}),
        ...(downloadSignal ? { signal: downloadSignal } : {}),
        onProgress: (progress) => {
          args.budget?.reportProgress(index, progress.bytesDownloaded);
          if (progress.postprocessor && progress.postprocessor !== sawPostprocessor) {
            sawPostprocessor = progress.postprocessor;
          }
          const state: JobState = sawPostprocessor
            ? sawPostprocessor === 'ExtractAudio'
              ? 'converting'
              : 'merging'
            : 'downloading';
          report({
            state,
            step: sawPostprocessor ? stepForPostprocessor(sawPostprocessor, plan) : step,
            progress: fileProgress((progress.percent / 100) * DOWNLOAD_SHARE, {
              bytesDownloaded: Math.round(progress.bytesDownloaded),
              ...(progress.bytesTotal ? { bytesTotal: Math.round(progress.bytesTotal) } : {}),
              ...(progress.speedBytesPerSecond
                ? { speedBytesPerSecond: progress.speedBytesPerSecond }
                : {}),
              ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
            }),
          });
        },
      });
    };

    const attemptFormat = async (
      formatSelector: string,
      sections?: { start: number; end?: number; forceKeyframes: boolean },
      downloadSignal = signal,
    ) => {
      if (effectiveLoadInfoJsonPath) {
        try {
          await runDownload(effectiveLoadInfoJsonPath, sections, downloadSignal, formatSelector);
          return;
        } catch (error) {
          if (downloadSignal?.aborted) throw error;
          const failure = classifyFailure(error);
          if (
            failure === 'STREAM_403' ||
            failure === 'CDN_DOWNLOAD_FAILURE' ||
            failure === 'FORMAT_UNAVAILABLE' ||
            failure === 'NETWORK_ERROR'
          ) {
            this.deps.logger.warn(
              { error, failure },
              'cached info.json download failed; retrying with direct url',
            );
            await runDownload(undefined, sections, downloadSignal, formatSelector);
            return;
          }
          throw error;
        }
      }
      await runDownload(undefined, sections, downloadSignal, formatSelector);
    };

    const sameHeightFallback = sameHeightFallbackSelector(plan) ?? genericFallbackSelector(plan);

    const download = async (
      sections?: { start: number; end?: number; forceKeyframes: boolean },
      downloadSignal = signal,
    ) => {
      try {
        await attemptFormat(fetchPlan.selector, sections, downloadSignal);
      } catch (error) {
        if (downloadSignal?.aborted || !sameHeightFallback) throw error;
        const failure = classifyFailure(error);
        if (!FORMAT_FALLBACK_ANSWERS.has(failure)) throw error;
        this.deps.logger.info(
          {
            jobId: workspace.jobId,
            provider: args.resolved.provider,
            failureClass: failure,
            requestedSelector: fetchPlan.selector,
            height: plan.height,
          },
          'the exact format failed; trying another stream at the same height',
        );
        await attemptFormat(sameHeightFallback, sections, downloadSignal);
      }
    };

    if (!args.trim) {
      await download();
      return findSingleFile(scratch);
    }

    const range = args.trim;
    const stalled = new AbortController();
    const stopWatching = watchGrowth(scratch, SECTION_STALL_MS, () => stalled.abort());
    try {
      await download(
        {
          start: range.start,
          ...(range.end !== undefined ? { end: range.end } : {}),
          forceKeyframes: range.start > 0,
        },
        signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal,
      );
      stopWatching();
      const cut = await findSingleFile(scratch);
      const probed = await probe(cut, {
        ffmpegPath: config.ffmpegPath,
        ffprobePath: config.ffprobePath,
        timeoutMs: 30_000,
        ...(signal ? { signal } : {}),
      }).catch(() => undefined);
      if (sectionIsUsable(probed, range, item.duration)) {
        if (
          probed &&
          (probed.video || probed.audio) &&
          (probed.durationSeconds === undefined || probed.durationSeconds > 0)
        ) {
          args.verifiedPaths?.add(cut);
        }
        return cut;
      }
      this.deps.logger.warn(
        { jobId: workspace.jobId, provider: args.resolved.provider, got: probed?.durationSeconds },
        'section download came back wrong; cutting the full file instead',
      );
    } catch (error) {
      stopWatching();
      if (signal?.aborted) throw error;
      if (
        error instanceof SeraError &&
        (NON_FALLBACK_TRIM_CODES.has(error.code) ||
          (!stalled.signal.aborted && error.code === 'CANCELLED'))
      ) {
        throw error;
      }
      this.deps.logger.warn(
        {
          jobId: workspace.jobId,
          provider: args.resolved.provider,
          ...(stalled.signal.aborted ? { stalledMs: SECTION_STALL_MS } : { err: error }),
        },
        stalled.signal.aborted
          ? 'section download stalled; cutting the full file instead'
          : 'section download failed; cutting the full file instead',
      );
    }

    await download();
    const full = await findSingleFile(scratch);
    report({ state: 'converting', step: 'Trimming', progress: fileProgress(DOWNLOAD_SHARE) });
    const trimmed = join(scratch, `trimmed${extname(full)}`);
    const maxTrimBytes = args.budget ? args.budget.remainingFor(index) : config.maxFilesizeBytes;
    await trimMedia({
      input: full,
      output: trimmed,
      range,
      ffmpegPath: config.ffmpegPath,
      ffprobePath: config.ffprobePath,
      timeoutMs: config.jobTimeoutSeconds * 1000,
      threads: config.ffmpegThreads,
      maxOutputBytes: maxTrimBytes,
      ...(signal ? { signal } : {}),
    });
    await rm(full, { force: true });
    return trimmed;
  }

  private async prepareCover(args: {
    resolved: ResolvedMedia;
    item: ResolvedItem;
    workspace: Workspace;
    index: number;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    const { config, logger } = this.deps;
    const { item, resolved } = args;
    const candidates = [
      ...new Set([item.thumbnailUrl, item.thumbnailFallbackUrl, resolved.thumbnailUrl]),
    ].filter((url): url is string => Boolean(url));
    if (!candidates.length) return undefined;

    const dir = join(args.workspace.scratchDir, `cover-${args.index}`);
    await mkdir(dir, { recursive: true });
    const tools = {
      ffmpegPath: config.ffmpegPath,
      ffprobePath: config.ffprobePath,
      timeoutMs: config.jobTimeoutSeconds * 1000,
      ...(args.signal ? { signal: args.signal } : {}),
    };

    for (const [attempt, thumbnail] of candidates.entries()) {
      const source = join(dir, `thumbnail-${attempt}.img`);
      try {
        await downloadDirect({
          url: thumbnail,
          destination: source,
          dispatcher: this.deps.resolver.dispatcher,
          maxBytes: 10 * 1024 * 1024,
          timeoutMs: 30_000,
          allowPrivateAddresses: config.allowPrivateAddresses,
          allowUrl: (url: URL) =>
            !this.deps.resolver.isBlocked(url) &&
            !hostMatchesAny(url.hostname, config.blockedHosts),
          ...(args.signal ? { signal: args.signal } : {}),
        });
        const coverPath = join(dir, 'cover.jpg');
        await squareCover(source, coverPath, tools);
        await rm(source, { force: true }).catch(() => undefined);
        return coverPath;
      } catch (error) {
        await rm(source, { force: true }).catch(() => undefined);
        if (args.signal?.aborted) return undefined;
        logger.info(
          { jobId: args.workspace.jobId, attempt, err: SeraError.from(error).detail },
          'a thumbnail could not be used as cover art',
        );
      }
    }
    return undefined;
  }

  private async tagOne(args: {
    input: string;
    resolved: ResolvedMedia;
    item: ResolvedItem;
    workspace: Workspace;
    index: number;
    prefetchedCover?: Promise<string | undefined>;
    imported?: boolean;
    signal?: AbortSignal;
  }): Promise<string> {
    const { config, logger } = this.deps;
    const extension = extname(args.input).slice(1).toLowerCase();
    if (!TAGGABLE_AUDIO.has(extension)) return args.input;

    const dir = join(args.workspace.scratchDir, `sel-${args.index}`);
    const tools = {
      ffmpegPath: config.ffmpegPath,
      ffprobePath: config.ffprobePath,
      timeoutMs: config.jobTimeoutSeconds * 1000,
      ...(args.signal ? { signal: args.signal } : {}),
    };
    const { item, resolved } = args;
    const artist = item.tags?.artist ?? resolved.author;
    const title = item.tags?.track ?? item.title ?? resolved.title;

    const coverPath = args.imported
      ? undefined
      : args.prefetchedCover !== undefined
        ? await args.prefetchedCover
        : await this.prepareCover({
            resolved,
            item,
            workspace: args.workspace,
            index: args.index,
            ...(args.signal ? { signal: args.signal } : {}),
          });

    const output = join(dir, `tagged.${extension}`);
    try {
      await tagAudio({
        ...tools,
        input: args.input,
        output,
        scratchDir: dir,
        tags: {
          ...(title ? { title } : {}),
          ...(artist ? { artist } : {}),
          ...(item.tags?.album ? { album: item.tags.album } : {}),
        },
        ...(coverPath ? { coverPath } : {}),
      });
      return output;
    } catch (error) {
      logger.warn(
        { jobId: args.workspace.jobId, err: SeraError.from(error).detail },
        'audio left untagged: tagging failed',
      );
      return args.input;
    }
  }

  private async fetchSubtitles(args: {
    resolved: ResolvedMedia;
    item: ResolvedItem;
    plan?: DownloadPlan;
    workspace: Workspace;
    index: number;
    subtitles: JobSubtitles;
    loadInfoJsonPath?: string;
    rawInfoUrl?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const { config } = this.deps;
    const workdir = join(args.workspace.scratchDir, `subs-${args.index}`);
    await mkdir(workdir, { recursive: true });
    const ytdlpFetch =
      args.plan?.fetch.via === 'ytdlp'
        ? args.plan.fetch
        : args.item.plans.find((candidate) => candidate.fetch.via === 'ytdlp')?.fetch;
    const fetchTarget = ytdlpFetch?.via === 'ytdlp' ? ytdlpFetch.target : undefined;
    const target = fetchTarget ?? args.resolved.url;
    if (
      fetchTarget &&
      (this.deps.resolver as Partial<{ isBlocked: (target: string | URL) => boolean }>).isBlocked?.(
        fetchTarget,
      ) === true
    ) {
      throw seraError('UNSUPPORTED_SOURCE', { detail: 'This URL has been blocked' });
    }
    const usePlaylistItem = shouldUsePlaylistItem(args.resolved, args.item, fetchTarget);
    const effectiveLoadInfoJsonPath =
      args.loadInfoJsonPath &&
      canUseRawInfoJson(args.rawInfoUrl, target, args.resolved.url, fetchTarget, usePlaylistItem)
        ? args.loadInfoJsonPath
        : undefined;
    const effectiveExtractorArgs = localExtractorArgs(
      args.resolved.provider,
      ytdlpFetch?.via === 'ytdlp' ? ytdlpFetch.extractorArgs : undefined,
      config,
    );
    const useExtractors = ytdlpFetch?.via === 'ytdlp' ? ytdlpFetch.useExtractors : undefined;
    const headers = ytdlpFetch?.via === 'ytdlp' ? ytdlpFetch.headers : undefined;
    const upstreamProxy = config.proxyFor(args.resolved.provider);
    const proxy = this.deps.resolver.egressProxy
      ? await this.deps.resolver.egressProxy(target, upstreamProxy)
      : upstreamProxy;
    const cacheDir = config.dataDir ? join(config.dataDir, '.ytdlp-cache') : undefined;
    const runSubtitles = (infoPath?: string) =>
      downloadSubtitles({
        binary: config.ytdlpPath,
        ffmpegPath: config.ffmpegPath,
        ...(cacheDir ? { cacheDir } : {}),
        timeoutMs: Math.min(config.jobTimeoutSeconds * 1000, 120_000),
        url: target,
        workdir,
        lang: args.subtitles.lang,
        auto: args.subtitles.auto,
        format: args.subtitles.format === 'vtt' ? 'vtt' : 'srt',
        ...(usePlaylistItem ? { playlistItem: args.item.index + 1 } : {}),
        ...(effectiveExtractorArgs.length ? { extractorArgs: effectiveExtractorArgs } : {}),
        ...(useExtractors ? { useExtractors } : {}),
        ...(headers ? { headers } : {}),
        ...(proxy ? { proxy } : {}),
        ...(infoPath ? { loadInfoJsonPath: infoPath } : {}),
        ...(args.signal ? { signal: args.signal } : {}),
      });
    if (effectiveLoadInfoJsonPath) {
      try {
        return await runSubtitles(effectiveLoadInfoJsonPath);
      } catch (error) {
        if (args.signal?.aborted) throw error;
        if (error instanceof SeraError && NON_FALLBACK_TRIM_CODES.has(error.code)) throw error;
        this.deps.logger.warn(
          { error },
          'cached info.json subtitle download failed; retrying with direct url',
        );
        await rm(workdir, { recursive: true, force: true });
        await mkdir(workdir, { recursive: true });
        return runSubtitles(undefined);
      }
    }
    return runSubtitles(undefined);
  }

  private async convertOne(args: {
    input: string;
    spec: ConversionSpec;
    workspace: Workspace;
    index: number;
    report: ReportFn;
    fileProgress: (fraction: number, extra?: Partial<JobProgress>) => JobProgress;
    budget?: SharedByteBudget;
    durationSeconds?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const { config } = this.deps;
    const target = targetExtension(args.spec);
    const output = join(args.workspace.scratchDir, `sel-${args.index}`, `converted.${target}`);
    const step = `Converting to ${target.toUpperCase()}`;

    args.report({
      state: 'converting',
      step,
      progress: args.fileProgress(DOWNLOAD_SHARE),
    });

    const maxOutputBytes = args.budget
      ? args.budget.remainingFor(args.index)
      : config.maxFilesizeBytes;

    await convert({
      ffmpegPath: config.ffmpegPath,
      ffprobePath: config.ffprobePath,
      timeoutMs: config.jobTimeoutSeconds * 1000,
      input: args.input,
      output,
      spec: args.spec,
      maxOutputBytes,
      threads: config.ffmpegThreads,
      ...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
      ...(args.signal ? { signal: args.signal } : {}),
      onProgress: (percent) => {
        args.report({
          state: 'converting',
          step,
          progress: args.fileProgress(DOWNLOAD_SHARE + (percent / 100) * (1 - DOWNLOAD_SHARE)),
        });
      },
    });

    return output;
  }

  private nameFor(
    spec: JobSpec,
    resolved: ResolvedMedia,
    item: ResolvedItem,
    plan: DownloadPlan,
    producedPath: string,
    totalFiles: number,
  ): string {
    const ext = extname(producedPath).slice(1).toLowerCase();
    const extension = ext || plan.container;
    const suffix = spec.trim ? trimSuffix(spec.trim, item.duration) : '';
    if (spec.filename && totalFiles === 1) {
      return `${sanitizeStem(spec.filename)}${suffix}.${extension}`;
    }
    const name = mediaFilename({
      author: resolved.author,
      title: item.title ?? resolved.title,
      container: extension,
      ...(totalFiles > 1 || resolved.items.length > 1 ? { index: item.index + 1 } : {}),
    });
    if (!suffix) return name;
    const dot = name.lastIndexOf('.');
    return `${name.slice(0, dot)}${suffix}${name.slice(dot)}`;
  }

  private async package(
    spec: JobSpec,
    resolved: ResolvedMedia,
    workspace: Workspace,
    produced: readonly { path: string; name: string }[],
    report: ReportFn,
    signal?: AbortSignal,
  ): Promise<JobResult> {
    const { config } = this.deps;
    const expiresAt = new Date(Date.now() + config.retentionSeconds * 1000).toISOString();

    const shouldZip =
      spec.packaging === 'zip' || (spec.packaging === 'auto' && produced.length > 1);

    const files = await Promise.all(
      produced.map(async (file) => ({
        name: file.name,
        sizeBytes: (await stat(file.path)).size,
        mimeType: mimeTypeFor(file.name),
        downloadPath: `/api/jobs/${spec.jobId}/files/${encodeURIComponent(file.name)}`,
      })),
    );

    if (!shouldZip) {
      const primary = files[0]!;
      await workspace.writeManifest({
        jobId: spec.jobId,
        createdAt: new Date().toISOString(),
        expiresAt,
        primary: primary.name,
        isArchive: false,
        files: files.map(({ name, sizeBytes, mimeType }) => ({ name, sizeBytes, mimeType })),
      });
      return {
        downloadPath: `/api/jobs/${spec.jobId}/download`,
        filename: primary.name,
        sizeBytes: primary.sizeBytes,
        mimeType: primary.mimeType,
        isArchive: false,
        ...(files.length > 1 ? { files } : {}),
        expiresAt,
      };
    }

    report({
      state: 'packaging',
      step: `Packaging ${produced.length} files`,
      progress: { percent: 90, totalFiles: produced.length },
    });

    const takenArchiveNames = new Set(produced.map((file) => file.name.toLowerCase()));
    const archiveName = dedupeFilename(
      `${sanitizeStem(
        spec.filename ?? [resolved.author, resolved.title].filter(Boolean).join(' - '),
        'media',
      )}.zip`,
      takenArchiveNames,
    );
    const archivePath = workspace.outputPath(archiveName);
    const stagingArchivePath = `${archivePath}.tmp`;

    let sizeBytes: number;
    try {
      ({ sizeBytes } = await createZip({
        entries: produced.map((file) => ({ path: file.path, name: file.name })),
        destination: stagingArchivePath,
        maxOutputBytes: config.maxFilesizeBytes,
        ...(signal ? { signal } : {}),
        onProgress: (percent, currentFile, totalFiles) => {
          const scaled = Math.min(99, 90 + Math.round(percent * 0.09));
          report({
            state: 'packaging',
            step: `Packaging ${currentFile} of ${totalFiles}`,
            progress: { percent: scaled, currentFile, totalFiles },
          });
        },
      }));
      await rename(stagingArchivePath, archivePath);
    } finally {
      await unlink(stagingArchivePath).catch(() => undefined);
    }

    const keepIndividualFiles = spec.packaging !== 'zip';
    if (!keepIndividualFiles) {
      await Promise.all(produced.map((file) => unlink(file.path).catch(() => undefined)));
    }

    await workspace.writeManifest({
      jobId: spec.jobId,
      createdAt: new Date().toISOString(),
      expiresAt,
      primary: archiveName,
      isArchive: true,
      files: [
        { name: archiveName, sizeBytes, mimeType: 'application/zip' },
        ...(keepIndividualFiles
          ? files.map(({ name, sizeBytes: size, mimeType }) => ({
              name,
              sizeBytes: size,
              mimeType,
            }))
          : []),
      ],
    });

    return {
      downloadPath: `/api/jobs/${spec.jobId}/download`,
      filename: archiveName,
      sizeBytes,
      mimeType: 'application/zip',
      isArchive: true,
      ...(keepIndividualFiles ? { files } : {}),
      expiresAt,
    };
  }

  private async validateProduced(
    produced: readonly { path: string; name: string; probedValid?: boolean }[],
    signal?: AbortSignal,
  ): Promise<void> {
    const { config } = this.deps;
    let totalBytes = 0;
    const probeTargets: { path: string; name: string }[] = [];

    for (const file of produced) {
      const info = await stat(file.path).catch(() => undefined);
      if (!info || info.size === 0) {
        throw seraError('CONVERSION_FAILED', {
          message: 'The download finished but produced an empty file.',
          detail: `empty output: ${file.name}`,
        });
      }
      if (info.size > config.maxFilesizeBytes) {
        throw seraError('TOO_LARGE', {
          message: 'The converted file is larger than this server allows.',
          hint: 'Try a lower quality.',
          detail: `${info.size} bytes: ${file.name}`,
        });
      }
      totalBytes += info.size;
      if (totalBytes > config.maxFilesizeBytes) {
        throw seraError('TOO_LARGE', {
          message: 'The output exceeds the maximum allowed size.',
          hint: 'Try a lower quality or fewer items.',
          detail: `${totalBytes} total bytes across ${produced.length} items`,
        });
      }

      const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (extension !== 'srt' && extension !== 'vtt') {
        const head = await headOf(file.path);
        const imposter = sniffTextImposter(head);
        if (imposter) {
          throw seraError('MEDIA_UNAVAILABLE', {
            message: 'The source returned a page instead of the media.',
            hint: 'The post may have become private, or the site may be asking for a login.',
            detail: `${file.name} is ${imposter}, not media`,
          });
        }
        if (isExecutableHeader(head)) {
          throw seraError('MEDIA_UNAVAILABLE', {
            message: 'The source returned an unexpected file type instead of media.',
            detail: `${file.name} has an executable header`,
          });
        }
      }
      if (
        !file.probedValid &&
        ['mp4', 'webm', 'mov', 'mkv', 'mp3', 'm4a', 'opus', 'wav', 'flac', 'ogg'].includes(
          extension,
        )
      ) {
        probeTargets.push(file);
      }
    }

    if (!probeTargets.length) return;
    const probeAbort = new AbortController();
    const onAbort = () => probeAbort.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let cursor = 0;
    let firstError: Error | undefined;
    const workerCount = Math.max(1, Math.min(config.itemConcurrency, probeTargets.length));
    try {
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          for (;;) {
            if (firstError !== undefined || probeAbort.signal.aborted) return;
            const index = cursor;
            cursor += 1;
            if (index >= probeTargets.length) return;
            const file = probeTargets[index]!;
            const probed = await probe(file.path, {
              ffmpegPath: config.ffmpegPath,
              ffprobePath: config.ffprobePath,
              timeoutMs: 30_000,
              signal: probeAbort.signal,
            }).catch(() => undefined);
            if (signal?.aborted) {
              firstError ??= seraError('CANCELLED');
              probeAbort.abort();
              return;
            }
            if (probed?.durationSeconds !== undefined && probed.durationSeconds <= 0) {
              firstError ??= seraError('CONVERSION_FAILED', {
                message: 'The download finished but the file has no playable content.',
                detail: `zero duration: ${file.name}`,
              });
              probeAbort.abort();
              return;
            }
            if (!probed || (!probed.video && !probed.audio)) {
              firstError ??= seraError('CONVERSION_FAILED', {
                message: 'The download finished but the file could not be verified.',
                detail: `unreadable output: ${file.name}`,
              });
              probeAbort.abort();
              return;
            }
          }
        }),
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (firstError !== undefined) throw firstError;
  }

  private validateResultSize(result: JobResult): void {
    const { config } = this.deps;
    if (result.sizeBytes <= 0) {
      throw seraError('CONVERSION_FAILED', { detail: 'result has no bytes' });
    }
    if (result.sizeBytes > config.maxFilesizeBytes) {
      throw seraError('TOO_LARGE', {
        message: 'The output exceeds the maximum allowed size.',
        hint: 'Try a lower quality or fewer items.',
        detail: `${result.sizeBytes} total bytes`,
      });
    }
  }
}

interface MatchedSelection {
  readonly item: ResolvedItem;
  readonly plan: DownloadPlan;
}

interface SharedByteBudget {
  remainingFor(index: number): number;
  resetItem(index: number): void;
  reportProgress(index: number, bytes: number): void;
  recordFile(index: number, path: string, extraBytes?: number): Promise<number>;
}

function createByteBudget(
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

function localExtractorArgs(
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

function assertImportFresh(imported: ImportedJob, now = Date.now()): void {
  if (imported.expiresAt !== undefined && imported.expiresAt * 1000 <= now) {
    throw importExpired('import: the media urls expired before the job reached them');
  }
}

function isForbidden(error: unknown): boolean {
  return error instanceof SeraError && error.code === 'NETWORK_ERROR' && error.detail === 'GET 403';
}

function assertWithinLimits(matched: readonly MatchedSelection[], config: EngineConfig): void {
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

function targetExtension(spec: ConversionSpec): string {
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

function stepForPostprocessor(name: string, plan: DownloadPlan): string {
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

function assertSubtitlesOffered(item: ResolvedItem, subtitles: JobSubtitles): void {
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

function subtitleName(name: string, lang: string): string {
  const dot = name.lastIndexOf('.');
  const safe = lang.replace(/-orig$/, '').replace(/[^A-Za-z0-9_-]/g, '') || 'subtitles';
  if (dot <= 0) {
    return `${name}.${safe}`;
  }
  return `${name.slice(0, dot)}.${safe}${name.slice(dot)}`;
}

async function moveFile(source: string, destination: string): Promise<void> {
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

export const SECTION_STALL_MS = 20_000;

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

async function findSingleFile(directory: string): Promise<string> {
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

export { lowerQualityAlternatives, sameHeightFallbackSelector, SeraError };

const FORMAT_FALLBACK_ANSWERS = new Set([
  'FORMAT_UNAVAILABLE',
  'STREAM_403',
  'CDN_DOWNLOAD_FAILURE',
  'SOURCE_ERROR',
]);

const NON_FALLBACK_TRIM_CODES = new Set([
  'TOO_LARGE',
  'BLOCKED_ADDRESS',
  'DRM_PROTECTED',
  'PRIVATE_CONTENT',
  'LOGIN_REQUIRED',
  'AGE_RESTRICTED',
  'GEO_RESTRICTED',
]);

function canUseRawInfoJson(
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

function shouldUsePlaylistItem(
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

function genericFallbackSelector(plan: DownloadPlan): string | undefined {
  if (plan.fetch.via !== 'ytdlp') return undefined;
  const selector = plan.fetch.selector.trim();
  if (/\b(?:best|worst)(?:video|audio)?\b/i.test(selector)) return undefined;
  if (plan.kind === 'audio') return 'bestaudio/best';
  if (plan.kind === 'video') return 'bestvideo+bestaudio/best';
  return undefined;
}

function sameHeightFallbackSelector(plan: DownloadPlan): string | undefined {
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

function lowerQualityAlternatives(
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

async function headOf(path: string): Promise<Buffer> {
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

async function renameToActualFormat(path: string, claimed: string): Promise<string> {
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

function remoteNetworkClassFor(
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
