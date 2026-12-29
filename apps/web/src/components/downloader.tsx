'use client';

import { useEffect, useState } from 'react';
import type { MediaInfo, ServiceInfo } from '@sera/contracts/types';
import { getServiceInfo, seedServiceInfoCache } from '@/lib/api';
import { ActiveJobPanel } from './active-job-panel';
import { AnalyzingSkeleton } from './analyzing-skeleton';
import { BatchQueuePanel } from './batch-queue-panel';
import { DownloaderOptionsPanel } from './downloader-options-panel';
import { ErrorPanel } from './error-panel';
import { MediaPreview } from './media-preview';
import { RecentDownloads } from './recent-downloads';
import { UrlForm } from './url-form';
import { useDownloader } from './use-downloader';

export function Downloader({
  initialInfo,
  initialServiceInfo,
  onResetImport,
}: {
  readonly initialInfo?: MediaInfo;
  readonly initialServiceInfo?: ServiceInfo;
  readonly onResetImport?: () => void;
} = {}) {
  const [serviceInfo, setServiceInfo] = useState<ServiceInfo | undefined>(initialServiceInfo);

  useEffect(() => {
    if (initialServiceInfo) {
      seedServiceInfoCache(initialServiceInfo);
      return;
    }
    const controller = new AbortController();
    getServiceInfo(controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setServiceInfo(loaded);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [initialServiceInfo]);

  const state = useDownloader({ initialInfo, serviceInfo, onResetImport });
  const nodesOffline =
    Boolean(serviceInfo?.nodeAvailability?.enabled) &&
    (serviceInfo?.nodeAvailability?.healthyNodes ?? 0) === 0;
  const trim = state.trim;
  const trimInvalid = trim.state === 'invalid';

  return (
    <div className="flex flex-col gap-4">
      {!state.importMode && nodesOffline && state.phase === 'idle' && !state.error && (
        <p
          role="status"
          className="rounded-xl border border-[var(--color-line)] bg-[var(--color-sunken)] px-3.5 py-2.5 text-center text-xs text-[var(--color-ink-muted)]"
        >
          Residential extraction nodes are currently offline. Some sites may be temporarily
          unavailable.
        </p>
      )}
      {!state.importMode && (
        <UrlForm
          value={state.url}
          onChange={state.handleUrlChange}
          onSubmit={state.handleUrlSubmit}
          onSubmitBatch={state.handleBatchSubmit}
          busy={state.busy}
          disabled={state.working}
        />
      )}

      {!state.importMode && state.batchQueue.length > 1 && (
        <BatchQueuePanel
          queue={state.batchQueue}
          activeIndex={state.batchIndex}
          statuses={state.batchStatuses}
          disabled={state.working}
          onSelect={state.selectBatchItem}
          onClear={state.handleClearBatch}
        />
      )}

      {state.busy && <AnalyzingSkeleton />}

      {state.error && !state.working && (
        <ErrorPanel error={state.error} actions={state.errorActions} />
      )}

      {state.info && state.phase !== 'analyzing' && (
        <>
          <MediaPreview info={state.info} />

          {state.showActiveJob ? (
            <ActiveJobPanel
              jobId={state.jobId}
              initialJob={state.initialJob}
              submitting={state.phase === 'submitting'}
              onReady={state.handleJobReady}
              onFailed={state.handleJobFailed}
              onCancel={state.cancel}
              onReset={state.handleNewLink}
              onDownloadAgain={state.importMode ? state.clearAll : state.handleDownloadAgain}
              downloadAgainLabel={state.importMode ? 'Import again' : undefined}
              hasNextInBatch={state.hasNextInBatch}
              batchNextLabel={state.batchNextLabel}
              onNextInBatch={state.handleNextInBatch}
            />
          ) : (
            <DownloaderOptionsPanel
              info={state.info}
              isCollection={state.isCollection}
              selectedIds={state.selectedIds}
              maxSelectedItems={state.maxSelectedItems}
              pickerKind={state.pickerKind}
              effectiveLabel={state.effectiveLabel}
              subtitles={state.subtitles}
              subtitleTrack={state.subtitleTrack}
              subtitleFormat={state.subtitleFormat}
              subtitlesOnly={state.subtitlesOnly}
              subtitlesRequested={state.subtitlesRequested}
              showAdvanced={state.showAdvanced}
              filename={state.filename}
              packaging={state.packaging}
              canTrim={state.canTrim}
              singleItem={state.singleItem}
              trimStart={state.trimStart}
              trimEnd={state.trimEnd}
              trim={trim}
              trimInvalid={trimInvalid}
              selection={state.selection}
              onToggleItem={state.handleToggleItem}
              onSelectAllItems={state.handleSelectAllItems}
              onSelectIds={state.setSelectedIds}
              onKindChange={state.handleKindChange}
              onLabelChange={state.setLabel}
              onSubtitleTrackChange={state.handleSubtitleTrackChange}
              onSubtitleFormatChange={state.handleSubtitleFormatChange}
              onSubtitlesOnlyChange={state.setSubtitlesOnly}
              onToggleAdvanced={state.handleToggleAdvanced}
              onFilenameChange={state.setFilename}
              onPackagingChange={state.setPackaging}
              onTrimStartChange={state.handleTrimStartChange}
              onTrimEndChange={state.handleTrimEndChange}
              onStart={() => void state.start()}
            />
          )}
        </>
      )}

      {!state.importMode && <RecentDownloads onAgain={state.again} disabled={state.working} />}
    </div>
  );
}
