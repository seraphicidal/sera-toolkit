'use client';

import type {
  MediaInfo,
  MediaItem,
  PackagingMode,
  SubtitleFormat,
  SubtitleRequest,
} from '@sera/contracts/types';
import { cx, formatBytes, pluralize } from '@/lib/format';
import type { SelectableKind } from '@/lib/selection';
import type { SubtitleChoices } from '@/lib/subtitles';
import { endPlaceholder, type TrimSummary } from '@/lib/trim';
import { AdvancedOptions, SubtitleFields } from './advanced-options';
import { FormatPicker } from './format-picker';
import { DownloadIcon } from './icons';
import { ItemPicker } from './item-picker';

interface SelectionSnapshot {
  readonly optionIds: readonly string[];
  readonly totalBytes?: number;
  readonly anyApproximate: boolean;
  readonly fileCount: number;
}

export function DownloaderOptionsPanel({
  info,
  isCollection,
  selectedIds,
  maxSelectedItems,
  pickerKind,
  effectiveLabel,
  subtitles,
  subtitleTrack,
  subtitleFormat,
  subtitlesOnly,
  subtitlesRequested,
  showAdvanced,
  filename,
  packaging,
  canTrim,
  singleItem,
  trimStart,
  trimEnd,
  trim,
  trimInvalid,
  selection,
  onToggleItem,
  onSelectAllItems,
  onSelectIds,
  onKindChange,
  onLabelChange,
  onSubtitleTrackChange,
  onSubtitleFormatChange,
  onSubtitlesOnlyChange,
  onToggleAdvanced,
  onFilenameChange,
  onPackagingChange,
  onTrimStartChange,
  onTrimEndChange,
  onStart,
}: {
  readonly info: MediaInfo;
  readonly isCollection: boolean;
  readonly selectedIds: ReadonlySet<string>;
  readonly maxSelectedItems: number;
  readonly pickerKind: SelectableKind;
  readonly effectiveLabel: string | undefined;
  readonly subtitles: SubtitleChoices | undefined;
  readonly subtitleTrack: string;
  readonly subtitleFormat: SubtitleFormat;
  readonly subtitlesOnly: boolean;
  readonly subtitlesRequested: SubtitleRequest | undefined;
  readonly showAdvanced: boolean;
  readonly filename: string;
  readonly packaging: PackagingMode;
  readonly canTrim: boolean;
  readonly singleItem: MediaItem | undefined;
  readonly trimStart: string;
  readonly trimEnd: string;
  readonly trim: TrimSummary;
  readonly trimInvalid: boolean;
  readonly selection: SelectionSnapshot | undefined;
  readonly onToggleItem: (itemId: string) => void;
  readonly onSelectAllItems: (all: boolean) => void;
  readonly onSelectIds: (ids: ReadonlySet<string>) => void;
  readonly onKindChange: (kind: SelectableKind) => void;
  readonly onLabelChange: (label: string) => void;
  readonly onSubtitleTrackChange: (track: string) => void;
  readonly onSubtitleFormatChange: (format: SubtitleFormat) => void;
  readonly onSubtitlesOnlyChange: (only: boolean) => void;
  readonly onToggleAdvanced: () => void;
  readonly onFilenameChange: (value: string) => void;
  readonly onPackagingChange: (mode: PackagingMode) => void;
  readonly onTrimStartChange: (value: string) => void;
  readonly onTrimEndChange: (value: string) => void;
  readonly onStart: () => void;
}) {
  return (
    <section className="animate-fade-up flex flex-col gap-5 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-5 shadow-[var(--shadow-lift)]">
      {isCollection && (
        <ItemPicker
          info={info}
          selectedIds={selectedIds}
          onToggle={onToggleItem}
          onSelectAll={onSelectAllItems}
          onSelectIds={onSelectIds}
          maxItems={maxSelectedItems}
        />
      )}

      <FormatPicker
        info={info}
        selectedIds={selectedIds}
        kind={pickerKind}
        onKindChange={onKindChange}
        label={effectiveLabel}
        onLabelChange={onLabelChange}
      />

      {subtitles && (
        <SubtitleFields
          choices={subtitles}
          track={subtitleTrack}
          onTrackChange={onSubtitleTrackChange}
          format={subtitlesRequested?.format ?? subtitleFormat}
          onFormatChange={onSubtitleFormatChange}
          only={subtitlesOnly}
          onOnlyChange={onSubtitlesOnlyChange}
          disabled={trim.state !== 'none'}
        />
      )}

      <AdvancedOptions
        open={showAdvanced || trim.state === 'invalid'}
        onToggle={onToggleAdvanced}
        filename={filename}
        onFilenameChange={onFilenameChange}
        packaging={packaging}
        onPackagingChange={onPackagingChange}
        multiple={(selection?.fileCount ?? 0) > 1}
        trim={
          canTrim && singleItem
            ? {
                start: trimStart,
                end: trimEnd,
                onStartChange: onTrimStartChange,
                onEndChange: onTrimEndChange,
                summary: trim,
                endPlaceholder: endPlaceholder(singleItem.duration),
                disabled: Boolean(subtitlesRequested),
              }
            : undefined
        }
      />

      <button
        type="button"
        onClick={onStart}
        disabled={!selection?.optionIds.length || trimInvalid}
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
  );
}
