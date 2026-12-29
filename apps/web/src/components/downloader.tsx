'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type {
  Job,
  JobError,
  MediaInfo,
  PackagingMode,
  ServiceInfo,
  SubtitleFormat,
} from '@sera/contracts/types';
import {
  cancelJob,
  createJob,
  getServiceInfo,
  prefetchMedia,
  resolveMedia,
  seedServiceInfoCache,
  toJobError,
} from '@/lib/api';
import { cx, formatBytes, isSafeDownloadPath, pluralize } from '@/lib/format';
import { addToHistory } from '@/lib/history';
import {
  availableKinds,
  initialKind,
  qualityLabels,
  recommendedLabel,
  resolveSelection,
  selectItemsUpToMax,
  type SelectableKind,
} from '@/lib/selection';
import { urlFromFragment } from '@/lib/share';
import { subtitleChoices, subtitleRequest } from '@/lib/subtitles';
import { endPlaceholder, summarizeTrim, type TrimSummary } from '@/lib/trim';
import { ActiveJobPanel } from './active-job-panel';
import { AdvancedOptions, SubtitleFields } from './advanced-options';
import { AnalyzingSkeleton } from './analyzing-skeleton';
import { BatchQueuePanel, type BatchItemStatus } from './batch-queue-panel';
import { ErrorPanel, type ErrorAction } from './error-panel';
import { FormatPicker } from './format-picker';
import { DownloadIcon } from './icons';
import { ItemPicker } from './item-picker';
import { MediaPreview } from './media-preview';
import { RecentDownloads } from './recent-downloads';
import { MAX_BATCH_URLS, UrlForm } from './url-form';

type Phase = 'idle' | 'analyzing' | 'ready' | 'submitting' | 'running' | 'done';

const PREFERRED_KIND_KEY = 'sera-preferred-kind';
const DEFAULT_MAX_SELECTED_ITEMS = 25;

function getPreferredKind(): SelectableKind | undefined {
  try {
    const saved = localStorage.getItem(PREFERRED_KIND_KEY);
    if (
      saved === 'video' ||
      saved === 'audio' ||
      saved === 'image' ||
      saved === 'gif' ||
      saved === 'file'
    ) {
      return saved;
    }
  } catch {}
  return undefined;
}

function setPreferredKind(kind: SelectableKind): void {
  try {
    localStorage.setItem(PREFERRED_KIND_KEY, kind);
  } catch {}
}

function seedFrom(
  info: MediaInfo,
  maxItems: number,
): {
  kind: SelectableKind;
  selectedIds: Set<string>;
  label: string | undefined;
} {
  const selectedIds = selectItemsUpToMax(info.items, maxItems);
  const available = availableKinds(info, selectedIds);
  const preferred = getPreferredKind();
  const kind = preferred && available.includes(preferred) ? preferred : initialKind(info);
  return { kind, selectedIds, label: recommendedLabel(info, kind, selectedIds) };
}

function buildDirectFilename(customName: string, title: string, container: string): string {
  const stem = (customName.trim() || title.trim() || 'download')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const cleanStem = stem || 'download';
  const ext = container.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  return cleanStem.toLowerCase().endsWith(`.${ext}`) ? cleanStem : `${cleanStem}.${ext}`;
}

function triggerBrowserDownload(href: string, downloadName: string): void {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = downloadName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function Downloader({
  initialInfo,
  initialServiceInfo,
  onResetImport,
}: {
  readonly initialInfo?: MediaInfo;
  readonly initialServiceInfo?: ServiceInfo;
  readonly onResetImport?: () => void;
} = {}) {
  const router = useRouter();
  const importMode = initialInfo !== undefined;
  const [serviceInfo, setServiceInfo] = useState<ServiceInfo | undefined>(initialServiceInfo);
  const maxSelectedItems = serviceInfo?.limits.maxItemsPerJob
    ? Math.max(1, Math.min(200, serviceInfo.limits.maxItemsPerJob))
    : DEFAULT_MAX_SELECTED_ITEMS;

  const initialSeed = useMemo(
    () => (initialInfo ? seedFrom(initialInfo, maxSelectedItems) : undefined),
    [initialInfo, maxSelectedItems],
  );
  const [url, setUrl] = useState('');
  const [batchQueue, setBatchQueue] = useState<readonly string[]>([]);
  const [batchIndex, setBatchIndex] = useState(0);
  const [batchStatuses, setBatchStatuses] = useState<readonly BatchItemStatus[]>([]);
  const [phase, setPhase] = useState<Phase>(initialInfo ? 'ready' : 'idle');
  const [info, setInfo] = useState<MediaInfo | undefined>(initialInfo);
  const [error, setError] = useState<JobError | undefined>();
  const [jobId, setJobId] = useState<string | undefined>();
  const [initialJob, setInitialJob] = useState<Job | undefined>();

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => initialSeed?.selectedIds ?? new Set(),
  );
  const [kind, setKind] = useState<SelectableKind>(() => initialSeed?.kind ?? 'video');
  const [label, setLabel] = useState<string | undefined>(() => initialSeed?.label);
  const [filename, setFilename] = useState('');
  const [trimStart, setTrimStart] = useState('');
  const [trimEnd, setTrimEnd] = useState('');
  const [packaging, setPackaging] = useState<PackagingMode>('auto');
  const [subtitleTrack, setSubtitleTrack] = useState('');
  const [subtitleFormat, setSubtitleFormat] = useState<SubtitleFormat>('embed');
  const [subtitlesOnly, setSubtitlesOnly] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const analyzeAbort = useRef<AbortController | undefined>(undefined);
  const submitAbort = useRef<AbortController | undefined>(undefined);
  const sessionRef = useRef(0);
  const sharedUrlRef = useRef<{ read: boolean; url: string | undefined }>({
    read: false,
    url: undefined,
  });
  const maxItemsRef = useRef(maxSelectedItems);
  maxItemsRef.current = maxSelectedItems;
  const activeJobIdRef = useRef<string | undefined>(jobId);
  activeJobIdRef.current = jobId;
  const activePhaseRef = useRef<Phase>(phase);
  activePhaseRef.current = phase;
  const batchIndexRef = useRef(batchIndex);
  batchIndexRef.current = batchIndex;

  useEffect(() => {
    if (initialServiceInfo) {
      seedServiceInfoCache(initialServiceInfo);
    }
    const controller = new AbortController();
    if (!initialServiceInfo) {
      getServiceInfo(controller.signal)
        .then((loaded) => {
          if (!controller.signal.aborted) setServiceInfo(loaded);
        })
        .catch(() => undefined);
    }
    return () => {
      controller.abort();
      sessionRef.current += 1;
      analyzeAbort.current?.abort();
      submitAbort.current?.abort();
    };
  }, [initialServiceInfo]);

  useEffect(() => {
    if (!info) return;
    setSelectedIds((current) => {
      if (current.size <= maxSelectedItems) return current;
      const clamped = new Set<string>();
      for (const item of info.items) {
        if (current.has(item.id)) {
          clamped.add(item.id);
          if (clamped.size >= maxSelectedItems) break;
        }
      }
      return clamped;
    });
  }, [info, maxSelectedItems]);

  const updateBatchStatus = useCallback((idx: number, status: BatchItemStatus) => {
    setBatchStatuses((prev) => {
      if (idx < 0 || idx >= prev.length || prev[idx] === status) return prev;
      const next = [...prev];
      next[idx] = status;
      return next;
    });
  }, []);

  const reset = useCallback(
    (preserveBatch = false) => {
      sessionRef.current += 1;
      analyzeAbort.current?.abort();
      submitAbort.current?.abort();
      setError(undefined);
      setJobId(undefined);
      setInitialJob(undefined);
      setFilename('');
      setTrimStart('');
      setTrimEnd('');
      setSubtitleTrack('');
      setSubtitleFormat('embed');
      setSubtitlesOnly(false);
      setPackaging('auto');
      setShowAdvanced(false);
      if (initialInfo) {
        const seeded = seedFrom(initialInfo, maxItemsRef.current);
        setInfo(initialInfo);
        setKind(seeded.kind);
        setSelectedIds(seeded.selectedIds);
        setLabel(seeded.label);
        setPhase('ready');
        return;
      }
      setPhase('idle');
      setInfo(undefined);
      setSelectedIds(new Set());
      setLabel(undefined);
      if (!preserveBatch) {
        setBatchQueue([]);
        setBatchIndex(0);
        setBatchStatuses([]);
      }
    },
    [initialInfo],
  );

  const clearAll = useCallback(() => {
    if (importMode) {
      sessionRef.current += 1;
      analyzeAbort.current?.abort();
      submitAbort.current?.abort();
      if (onResetImport) onResetImport();
      else router.push('/');
      return;
    }
    reset(false);
    setUrl('');
  }, [importMode, onResetImport, reset, router]);

  const handleNewLink = useCallback(() => {
    if (importMode) {
      sessionRef.current += 1;
      analyzeAbort.current?.abort();
      submitAbort.current?.abort();
      router.push('/');
      return;
    }
    clearAll();
  }, [importMode, clearAll, router]);

  const analyze = useCallback(
    async (raw: string, activeBatchIdx?: number, force = false) => {
      sessionRef.current += 1;
      analyzeAbort.current?.abort();
      submitAbort.current?.abort();
      const controller = new AbortController();
      analyzeAbort.current = controller;

      setPhase('analyzing');
      setError(undefined);
      setInfo(undefined);
      setJobId(undefined);
      setInitialJob(undefined);
      setFilename('');
      setTrimStart('');
      setTrimEnd('');
      setSubtitleTrack('');
      setSubtitleFormat('embed');
      setSubtitlesOnly(false);
      setPackaging('auto');
      setShowAdvanced(false);

      try {
        const resolved = await resolveMedia(
          raw,
          controller.signal,
          force ? { force: true } : undefined,
        );
        if (controller.signal.aborted) return;

        const everyItem = selectItemsUpToMax(resolved.items, maxItemsRef.current);
        const available = availableKinds(resolved, everyItem);
        const preferred = getPreferredKind();
        const startingKind =
          preferred && available.includes(preferred) ? preferred : initialKind(resolved);

        setInfo(resolved);
        setKind(startingKind);
        setSelectedIds(everyItem);
        setLabel(recommendedLabel(resolved, startingKind, everyItem));
        setPhase('ready');
        if (activeBatchIdx !== undefined) updateBatchStatus(activeBatchIdx, 'ready');
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(toJobError(caught));
        setPhase('idle');
        if (activeBatchIdx !== undefined) updateBatchStatus(activeBatchIdx, 'failed');
      }
    },
    [updateBatchStatus],
  );

  useEffect(() => {
    if (importMode) return;
    if (!sharedUrlRef.current.read) {
      const shared = urlFromFragment(window.location.hash);
      sharedUrlRef.current = { read: true, url: shared };
      if (shared) {
        try {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        } catch {}
      }
    }
    const shared = sharedUrlRef.current.url;
    if (shared) {
      setUrl(shared);
      void analyze(shared);
    }

    const onHashChange = (): void => {
      const nextShared = urlFromFragment(window.location.hash);
      if (!nextShared) return;
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch {}
      sharedUrlRef.current = { read: true, url: nextShared };
      const currentJobId = activeJobIdRef.current;
      const currentPhase = activePhaseRef.current;
      if (currentJobId && (currentPhase === 'running' || currentPhase === 'submitting')) {
        void cancelJob(currentJobId);
      }
      setBatchQueue([]);
      setBatchIndex(0);
      setBatchStatuses([]);
      setUrl(nextShared);
      void analyze(nextShared);
    };

    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      analyzeAbort.current?.abort();
    };
  }, [importMode, analyze]);

  const again = useCallback(
    (link: string) => {
      const currentJobId = activeJobIdRef.current;
      const currentPhase = activePhaseRef.current;
      if (currentJobId && (currentPhase === 'running' || currentPhase === 'submitting')) {
        void cancelJob(currentJobId);
      }
      setBatchQueue([]);
      setBatchIndex(0);
      setBatchStatuses([]);
      setUrl(link);
      void analyze(link);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    [analyze],
  );

  const activeKinds = useMemo(
    () => (info ? availableKinds(info, selectedIds) : []),
    [info, selectedIds],
  );
  const pickerKind: SelectableKind = activeKinds.includes(kind) ? kind : (activeKinds[0] ?? kind);
  const activeLabels = useMemo(
    () => (info ? qualityLabels(info, pickerKind, selectedIds) : []),
    [info, pickerKind, selectedIds],
  );
  const effectiveLabel =
    label && activeLabels.includes(label)
      ? label
      : info
        ? recommendedLabel(info, pickerKind, selectedIds)
        : activeLabels[0];

  const handleToggleItem = useCallback((itemId: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else if (next.size < maxItemsRef.current) {
        next.add(itemId);
      }
      return next;
    });
  }, []);

  const handleSelectAllItems = useCallback(
    (all: boolean) => {
      setSelectedIds(all && info ? selectItemsUpToMax(info.items, maxItemsRef.current) : new Set());
    },
    [info],
  );

  const selection = useMemo(
    () => (info ? resolveSelection(info, selectedIds, pickerKind, effectiveLabel) : undefined),
    [info, selectedIds, pickerKind, effectiveLabel],
  );

  const singleItem =
    info && selection?.fileCount === 1
      ? (info.items.find((item) => item.options.some((o) => o.id === selection.optionIds[0])) ??
        info.items.find((item) => selectedIds.has(item.id)))
      : undefined;

  const singleItemId = singleItem?.id;
  const prevSingleItemId = useRef<string | undefined>(singleItemId);
  useEffect(() => {
    if (prevSingleItemId.current !== singleItemId) {
      prevSingleItemId.current = singleItemId;
      setSubtitleTrack('');
      setSubtitlesOnly(false);
      setTrimStart('');
      setTrimEnd('');
    }
  }, [singleItemId]);

  const singleOption = singleItem?.options.find((option) => option.id === selection?.optionIds[0]);
  const subtitles = subtitleChoices(singleItem, singleOption);
  const effectiveKind = singleOption?.kind ?? pickerKind;

  useEffect(() => {
    if (effectiveKind !== 'video' && effectiveKind !== 'audio') {
      setTrimStart('');
      setTrimEnd('');
    }
  }, [effectiveKind]);

  const canTrim = Boolean(singleItem && (effectiveKind === 'video' || effectiveKind === 'audio'));
  const rawTrim: TrimSummary = useMemo(
    () =>
      canTrim && singleItem
        ? summarizeTrim(trimStart, trimEnd, singleItem.duration, selection?.totalBytes)
        : { state: 'none' },
    [canTrim, singleItem, trimStart, trimEnd, selection?.totalBytes],
  );
  const rawSubtitlesRequested = subtitleRequest(
    subtitles,
    subtitleTrack,
    subtitleFormat,
    subtitlesOnly,
  );
  const subtitlesRequested = rawTrim.state !== 'none' ? undefined : rawSubtitlesRequested;
  const trim: TrimSummary = subtitlesRequested ? { state: 'none' } : rawTrim;

  const hasNextInBatch = !importMode && batchQueue.length > 1 && batchIndex < batchQueue.length - 1;
  useEffect(() => {
    if (!hasNextInBatch) return;
    if (phase !== 'ready' && phase !== 'running' && phase !== 'done') return;
    const nextUrl = batchQueue[batchIndex + 1];
    if (nextUrl) prefetchMedia(nextUrl);
  }, [hasNextInBatch, phase, batchQueue, batchIndex]);

  const start = useCallback(async () => {
    if (!info) return;
    if (!selection?.optionIds.length) {
      setError({
        code: 'VALIDATION_ERROR',
        message: 'Select at least one item to download.',
        retryable: false,
      });
      return;
    }
    if (trim.state === 'invalid') {
      setShowAdvanced(true);
      setError({
        code: 'VALIDATION_ERROR',
        message: trim.message,
        retryable: false,
      });
      return;
    }

    const canDirectStream =
      selection.optionIds.length === 1 &&
      Boolean(singleOption?.streamUrl) &&
      isSafeDownloadPath(singleOption!.streamUrl!) &&
      trim.state === 'none' &&
      !subtitlesRequested &&
      packaging !== 'zip';

    if (canDirectStream && singleOption?.streamUrl) {
      const trimmedFilename = filename.trim();
      const suggestedName = buildDirectFilename(
        trimmedFilename,
        singleItem?.title ?? info.title,
        singleOption.container,
      );
      const downloadPath = trimmedFilename
        ? `${singleOption.streamUrl}?filename=${encodeURIComponent(trimmedFilename)}`
        : singleOption.streamUrl;
      triggerBrowserDownload(downloadPath, suggestedName);
      const now = Date.now();
      addToHistory({
        jobId: `stream-${info.id}-${singleOption.id}-${now}`,
        title: info.title,
        source: info.providerLabel,
        url: info.url,
        filename: suggestedName,
        downloadPath,
        savedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + Math.max(60, info.expiresIn) * 1000).toISOString(),
      });
      if (batchQueue.length > 1) {
        updateBatchStatus(batchIndexRef.current, 'done');
      }
      return;
    }

    const session = ++sessionRef.current;
    submitAbort.current?.abort();
    const controller = new AbortController();
    submitAbort.current = controller;
    setPhase('submitting');
    setError(undefined);

    try {
      const created: Job = await createJob(
        {
          infoId: info.id,
          optionIds: selection.optionIds,
          packaging,
          ...(filename.trim() ? { filename: filename.trim() } : {}),
          ...(trim.state === 'ok' ? { trim: trim.request } : {}),
          ...(subtitlesRequested ? { subtitles: subtitlesRequested } : {}),
        },
        controller.signal,
      );
      if (sessionRef.current !== session || controller.signal.aborted) {
        void cancelJob(created.id);
        return;
      }
      setInitialJob(created);
      setJobId(created.id);
      setPhase('running');
    } catch (caught) {
      if (sessionRef.current !== session || controller.signal.aborted) return;
      setError(toJobError(caught));
      setPhase('ready');
    }
  }, [
    info,
    selection,
    singleItem,
    singleOption,
    packaging,
    filename,
    trim,
    subtitlesRequested,
    batchQueue.length,
    updateBatchStatus,
  ]);

  const handleJobReady = useCallback(
    (readyJob: Job) => {
      setPhase('done');
      if (batchQueue.length > 1) {
        updateBatchStatus(batchIndexRef.current, 'done');
      }
      if (readyJob.result && info) {
        const resultFiles = readyJob.result.files;
        addToHistory({
          jobId: readyJob.id,
          title: info.title,
          source: info.providerLabel,
          url: info.url,
          filename: readyJob.result.filename,
          downloadPath: readyJob.result.downloadPath,
          savedAt: new Date().toISOString(),
          expiresAt: readyJob.result.expiresAt,
          ...(resultFiles && resultFiles.length > 1
            ? {
                fileCount: resultFiles.length,
                isArchive: readyJob.result.isArchive,
                ...(!readyJob.result.isArchive
                  ? {
                      files: resultFiles.map((file) => ({
                        name: file.name,
                        downloadPath: file.downloadPath,
                      })),
                    }
                  : {}),
              }
            : {}),
        });
      }
    },
    [info, batchQueue.length, updateBatchStatus],
  );

  const handleJobFailed = useCallback(
    (failedJob: Job) => {
      setError(
        failedJob.error ?? { code: 'INTERNAL', message: 'The download failed.', retryable: true },
      );
      setPhase('ready');
      setJobId(undefined);
      setInitialJob(undefined);
      if (batchQueue.length > 1) {
        updateBatchStatus(batchIndexRef.current, 'failed');
      }
    },
    [batchQueue.length, updateBatchStatus],
  );

  const cancel = useCallback(() => {
    sessionRef.current += 1;
    submitAbort.current?.abort();
    if (jobId) void cancelJob(jobId);
    setJobId(undefined);
    setInitialJob(undefined);
    setPhase('ready');
  }, [jobId]);

  const selectBatchItem = useCallback(
    (targetIdx: number) => {
      const target = batchQueue[targetIdx];
      if (!target) return;
      setBatchIndex(targetIdx);
      setUrl(target);
      void analyze(target, targetIdx);
    },
    [batchQueue, analyze],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if (event.key === 'Escape' && !event.defaultPrevented) {
        if (
          event.target instanceof HTMLElement &&
          event.target.matches('input, select, textarea, [contenteditable="true"]')
        ) {
          event.target.blur();
          return;
        }
        if (phase === 'running' || phase === 'submitting') cancel();
        else if (phase === 'ready' || phase === 'done' || phase === 'analyzing') {
          reset(batchQueue.length > 1);
        } else if (phase === 'idle' && error) {
          setError(undefined);
        }
        return;
      }
      if (event.key === 'Enter' && !event.defaultPrevented) {
        if (error) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('#sera-url, [data-item-picker="true"]')) return;
        const isModifier = event.metaKey || event.ctrlKey;
        const isInteractive = Boolean(
          target?.closest(
            'a, summary, button, input, select, textarea, [role="button"], [contenteditable="true"]',
          ),
        );
        if (isModifier || !isInteractive) {
          if (phase === 'ready' && selection?.optionIds.length && trim.state !== 'invalid') {
            event.preventDefault();
            void start();
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [phase, error, cancel, reset, selection, trim.state, start, batchQueue.length]);

  const handleUrlChange = useCallback(
    (next: string) => {
      setUrl(next);
      if (info || error || phase === 'analyzing') {
        reset(false);
      } else if (!next.trim() && batchQueue.length > 0) {
        setBatchQueue([]);
        setBatchIndex(0);
        setBatchStatuses([]);
      }
    },
    [info, error, phase, reset, batchQueue.length],
  );

  const handleUrlSubmit = useCallback(
    (next: string) => {
      setBatchQueue([]);
      setBatchIndex(0);
      setBatchStatuses([]);
      void analyze(next);
    },
    [analyze],
  );

  const handleBatchSubmit = useCallback(
    (urls: string[]) => {
      const capped = urls.slice(0, MAX_BATCH_URLS);
      setBatchQueue(capped);
      setBatchIndex(0);
      setBatchStatuses(capped.map(() => 'pending'));
      const first = capped[0] ?? '';
      setUrl(first);
      if (first) void analyze(first, 0);
    },
    [analyze],
  );

  const handleClearBatch = useCallback(() => {
    setBatchQueue([]);
    setBatchIndex(0);
    setBatchStatuses([]);
  }, []);

  const handleKindChange = useCallback(
    (nextKind: SelectableKind) => {
      setKind(nextKind);
      setPreferredKind(nextKind);
      if (info) {
        setLabel(recommendedLabel(info, nextKind, selectedIds));
      }
      if (nextKind !== 'video' && nextKind !== 'audio') {
        setTrimStart('');
        setTrimEnd('');
      }
    },
    [info, selectedIds],
  );

  const busy = phase === 'analyzing';
  const working = phase === 'running' || phase === 'submitting';
  const isCollection = (info?.items.length ?? 0) > 1;
  const batchNextLabel = hasNextInBatch
    ? `Next in batch (${batchIndex + 2}/${batchQueue.length}) →`
    : undefined;

  const handleNextInBatch = useCallback(() => {
    if (batchIndex < batchQueue.length - 1) {
      selectBatchItem(batchIndex + 1);
    }
  }, [batchIndex, batchQueue.length, selectBatchItem]);

  const handleDownloadAgain = useCallback(() => {
    if (!info) return;
    void analyze(info.url, batchQueue.length > 1 ? batchIndex : undefined, true);
  }, [info, analyze, batchQueue.length, batchIndex]);

  const errorActions = useMemo<ErrorAction[]>(() => {
    if (!error) return [];
    const actions: ErrorAction[] = [];
    if (error.retryable) {
      actions.push({
        label: 'Try again',
        primary: true,
        onClick: () => {
          if (info) {
            void start();
          } else {
            setError(undefined);
            void analyze(url, batchQueue.length > 1 ? batchIndex : undefined, true);
          }
        },
      });
    }
    if (!importMode && error.code === 'EXPIRED' && info) {
      actions.push({
        label: 'Refresh formats',
        primary: !error.retryable,
        onClick: () => {
          setError(undefined);
          void analyze(info.url, batchQueue.length > 1 ? batchIndex : undefined, true);
        },
      });
    }
    const isInstagramAuth =
      info?.provider === 'instagram' ||
      /(?:^|\/\/|\.)(?:instagram\.com|instagr\.am|ddinstagram\.com)(?:\/|$)/i.test(url.trim()) ||
      /instagram/i.test(error.message);
    if (!importMode && error.code === 'PROVIDER_AUTH_REQUIRED' && isInstagramAuth) {
      actions.push({
        label: 'Download from your browser',
        primary: !error.retryable,
        onClick: () => router.push('/import'),
      });
    }
    if (hasNextInBatch) {
      actions.push({
        label: 'Skip to next',
        onClick: handleNextInBatch,
      });
    }
    if (info && error.code !== 'EXPIRED') {
      actions.push({ label: 'Change format', onClick: () => setError(undefined) });
    }
    actions.push({ label: info ? 'Start over' : 'Clear', onClick: clearAll });
    return actions;
  }, [
    error,
    info,
    url,
    importMode,
    hasNextInBatch,
    handleNextInBatch,
    analyze,
    start,
    clearAll,
    batchQueue.length,
    batchIndex,
    router,
  ]);

  const showActiveJob = working || phase === 'done';
  const nodesOffline =
    Boolean(serviceInfo?.nodeAvailability?.enabled) &&
    (serviceInfo?.nodeAvailability?.healthyNodes ?? 0) === 0;

  return (
    <div className="flex flex-col gap-4">
      {!importMode && nodesOffline && phase === 'idle' && !error && (
        <p
          role="status"
          className="rounded-xl border border-[var(--color-line)] bg-[var(--color-sunken)] px-3.5 py-2.5 text-center text-xs text-[var(--color-ink-muted)]"
        >
          Residential extraction nodes are currently offline. Some sites may be temporarily
          unavailable.
        </p>
      )}
      {!importMode && (
        <UrlForm
          value={url}
          onChange={handleUrlChange}
          onSubmit={handleUrlSubmit}
          onSubmitBatch={handleBatchSubmit}
          busy={busy}
          disabled={working}
        />
      )}

      {!importMode && batchQueue.length > 1 && (
        <BatchQueuePanel
          queue={batchQueue}
          activeIndex={batchIndex}
          statuses={batchStatuses}
          disabled={working}
          onSelect={selectBatchItem}
          onClear={handleClearBatch}
        />
      )}

      {busy && <AnalyzingSkeleton />}

      {error && !working && <ErrorPanel error={error} actions={errorActions} />}

      {info && phase !== 'analyzing' && (
        <>
          <MediaPreview info={info} />

          {showActiveJob ? (
            <ActiveJobPanel
              jobId={jobId}
              initialJob={initialJob}
              submitting={phase === 'submitting'}
              onReady={handleJobReady}
              onFailed={handleJobFailed}
              onCancel={cancel}
              onReset={handleNewLink}
              onDownloadAgain={importMode ? clearAll : handleDownloadAgain}
              downloadAgainLabel={importMode ? 'Import again' : undefined}
              hasNextInBatch={hasNextInBatch}
              batchNextLabel={batchNextLabel}
              onNextInBatch={handleNextInBatch}
            />
          ) : (
            <section className="animate-fade-up flex flex-col gap-5 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-5 shadow-[var(--shadow-lift)]">
              {isCollection && (
                <ItemPicker
                  info={info}
                  selectedIds={selectedIds}
                  onToggle={handleToggleItem}
                  onSelectAll={handleSelectAllItems}
                  onSelectIds={setSelectedIds}
                  maxItems={maxSelectedItems}
                />
              )}

              <FormatPicker
                info={info}
                selectedIds={selectedIds}
                kind={pickerKind}
                onKindChange={handleKindChange}
                label={effectiveLabel}
                onLabelChange={setLabel}
              />

              {subtitles && (
                <SubtitleFields
                  choices={subtitles}
                  track={subtitleTrack}
                  onTrackChange={(nextTrack) => {
                    setSubtitleTrack(nextTrack);
                    if (!nextTrack) setSubtitlesOnly(false);
                  }}
                  format={subtitlesRequested?.format ?? subtitleFormat}
                  onFormatChange={(nextFormat) => {
                    if (nextFormat === 'embed') setSubtitlesOnly(false);
                    setSubtitleFormat(nextFormat);
                  }}
                  only={subtitlesOnly}
                  onOnlyChange={setSubtitlesOnly}
                  disabled={trim.state !== 'none'}
                />
              )}

              <AdvancedOptions
                open={showAdvanced || trim.state === 'invalid'}
                onToggle={() => {
                  if (trim.state === 'invalid') return;
                  setShowAdvanced((open) => !open);
                }}
                filename={filename}
                onFilenameChange={setFilename}
                packaging={packaging}
                onPackagingChange={setPackaging}
                multiple={(selection?.fileCount ?? 0) > 1}
                trim={
                  canTrim && singleItem
                    ? {
                        start: trimStart,
                        end: trimEnd,
                        onStartChange: (next) => {
                          if (next.trim()) {
                            setSubtitleTrack('');
                            setSubtitlesOnly(false);
                          }
                          setTrimStart(next);
                        },
                        onEndChange: (next) => {
                          if (next.trim()) {
                            setSubtitleTrack('');
                            setSubtitlesOnly(false);
                          }
                          setTrimEnd(next);
                        },
                        summary: trim,
                        endPlaceholder: endPlaceholder(singleItem.duration),
                        disabled: Boolean(subtitlesRequested),
                      }
                    : undefined
                }
              />

              <button
                type="button"
                onClick={() => void start()}
                disabled={!selection?.optionIds.length || trim.state === 'invalid'}
                className={cx(
                  'flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--radius-input)] text-[0.9375rem] font-medium transition-colors duration-200',
                  'bg-[var(--color-accent)] text-[var(--color-accent-ink)] hover:bg-[var(--color-accent-hover)]',
                  'disabled:cursor-not-allowed disabled:bg-[var(--color-sunken)] disabled:text-[var(--color-ink-faint)]',
                  'focus-visible:shadow-[var(--shadow-focus)]',
                )}
              >
                <DownloadIcon size={17} />
                {subtitlesRequested?.only
                  ? 'Download subtitles'
                  : selection && selection.fileCount > 1
                    ? `Download ${pluralize(selection.fileCount, 'file')}`
                    : 'Download'}
                {subtitlesRequested?.only ? null : trim.state === 'ok' && trim.estimatedBytes ? (
                  <span className="tabular font-normal opacity-75">
                    · ~{formatBytes(trim.estimatedBytes)}
                  </span>
                ) : selection?.totalBytes ? (
                  <span className="tabular font-normal opacity-75">
                    · {selection.anyApproximate ? '~' : ''}
                    {formatBytes(selection.totalBytes)}
                  </span>
                ) : null}
              </button>
            </section>
          )}
        </>
      )}

      {!importMode && <RecentDownloads onAgain={again} disabled={working} />}
    </div>
  );
}
