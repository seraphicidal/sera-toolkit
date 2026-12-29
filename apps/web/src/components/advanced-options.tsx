'use client';

import type { PackagingMode, SubtitleFormat } from '@sera/contracts/types';
import { cx, formatBytes, formatDuration, stepRadio } from '@/lib/format';
import { trackValue, type SubtitleChoices } from '@/lib/subtitles';
import type { TrimSummary } from '@/lib/trim';

const PACKAGING_OPTIONS: readonly (readonly [PackagingMode, string])[] = [
  ['auto', 'Automatic'],
  ['zip', 'One ZIP'],
  ['individual', 'Separate files'],
];

const FIELD_LABEL =
  'mb-1.5 block text-xs font-medium tracking-wide text-[var(--color-ink-faint)] uppercase';
const FIELD_INPUT =
  'tabular w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3.5 py-2.5 text-[0.875rem] text-[var(--color-ink)] transition-colors outline-none placeholder:text-[var(--color-ink-faint)] focus:border-[var(--color-accent)] focus-visible:shadow-[var(--shadow-focus)] aria-[invalid=true]:border-[var(--color-danger)]';

export interface TrimFieldsProps {
  readonly start: string;
  readonly end: string;
  readonly onStartChange: (value: string) => void;
  readonly onEndChange: (value: string) => void;
  readonly summary: TrimSummary;
  readonly endPlaceholder: string;
  readonly disabled?: boolean;
}

export function AdvancedOptions({
  open,
  onToggle,
  filename,
  onFilenameChange,
  packaging,
  onPackagingChange,
  multiple,
  trim,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly filename: string;
  readonly onFilenameChange: (value: string) => void;
  readonly packaging: PackagingMode;
  readonly onPackagingChange: (value: PackagingMode) => void;
  readonly multiple: boolean;
  readonly trim?: TrimFieldsProps;
}) {
  return (
    <div className="border-t border-[var(--color-line)] pt-4">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-h-9 cursor-pointer items-center gap-1.5 text-[0.8125rem] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-ink)]"
      >
        <span
          aria-hidden="true"
          className={cx('inline-block transition-transform duration-200', open && 'rotate-90')}
        >
          ›
        </span>
        More options
      </button>

      {open && (
        <div className="mt-3.5 flex flex-col gap-3.5">
          <div>
            <label htmlFor="sera-filename" className={FIELD_LABEL}>
              Filename
            </label>
            <input
              id="sera-filename"
              type="text"
              value={filename}
              maxLength={200}
              onChange={(event) => onFilenameChange(event.target.value)}
              placeholder="From the post's title"
              className="w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3.5 py-2.5 text-[0.875rem] text-[var(--color-ink)] transition-colors outline-none placeholder:text-[var(--color-ink-faint)] focus:border-[var(--color-accent)] focus-visible:shadow-[var(--shadow-focus)]"
            />
          </div>

          {trim && <TrimFields {...trim} />}

          {multiple && (
            <fieldset>
              <legend className="mb-1.5 text-xs font-medium tracking-wide text-[var(--color-ink-faint)] uppercase">
                Packaging
              </legend>
              <div
                role="radiogroup"
                aria-label="Packaging"
                className="flex gap-1 rounded-xl bg-[var(--color-sunken)] p-1"
              >
                {PACKAGING_OPTIONS.map(([value, text], index) => {
                  const selected = packaging === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => onPackagingChange(value)}
                      onKeyDown={(event) =>
                        stepRadio(
                          event,
                          PACKAGING_OPTIONS.map(([mode]) => mode),
                          index,
                          onPackagingChange,
                        )
                      }
                      className={cx(
                        'flex-1 cursor-pointer rounded-lg px-2 py-2 text-[0.8125rem] font-medium transition-all duration-150',
                        selected
                          ? 'bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[0_1px_2px_oklch(0_0_0/0.06)]'
                          : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]',
                      )}
                    >
                      {text}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}
        </div>
      )}
    </div>
  );
}

export function SubtitleFields({
  choices,
  track,
  onTrackChange,
  format,
  onFormatChange,
  only,
  onOnlyChange,
  disabled,
}: {
  readonly choices: SubtitleChoices;
  readonly track: string;
  readonly onTrackChange: (value: string) => void;
  readonly format: SubtitleFormat;
  readonly onFormatChange: (value: SubtitleFormat) => void;
  readonly only: boolean;
  readonly onOnlyChange: (value: boolean) => void;
  readonly disabled?: boolean;
}) {
  const formats: readonly (readonly [SubtitleFormat, string])[] = [
    ...(choices.canEmbed ? ([['embed', 'In the video']] as const) : []),
    ['srt', 'SRT file'],
    ['vtt', 'VTT file'],
  ];
  return (
    <fieldset className="flex flex-col gap-2.5">
      <legend className={FIELD_LABEL}>Subtitles</legend>
      <label htmlFor="sera-subtitles" className="sr-only">
        Subtitle language
      </label>
      <select
        id="sera-subtitles"
        value={disabled ? '' : track}
        disabled={disabled}
        onChange={(event) => onTrackChange(event.target.value)}
        className={cx(FIELD_INPUT, disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')}
      >
        <option value="">None</option>
        {choices.tracks.map((candidate) => (
          <option key={trackValue(candidate)} value={trackValue(candidate)}>
            {candidate.label}
          </option>
        ))}
      </select>
      {disabled ? (
        <p className="text-xs text-[var(--color-ink-faint)]">
          Subtitles cannot be combined with trimming.
        </p>
      ) : (
        choices.tracks.some((candidate) => trackValue(candidate) === track) && (
          <>
            <div
              role="radiogroup"
              aria-label="Subtitle format"
              className="flex gap-1 rounded-xl bg-[var(--color-sunken)] p-1"
            >
              {formats.map(([value, text], index) => {
                const selected = format === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => onFormatChange(value)}
                    onKeyDown={(event) =>
                      stepRadio(
                        event,
                        formats.map(([fmt]) => fmt),
                        index,
                        onFormatChange,
                      )
                    }
                    className={cx(
                      'flex-1 cursor-pointer rounded-lg px-2 py-2 text-[0.8125rem] font-medium transition-all duration-150',
                      selected
                        ? 'bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[0_1px_2px_oklch(0_0_0/0.06)]'
                        : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]',
                    )}
                  >
                    {text}
                  </button>
                );
              })}
            </div>
            {format !== 'embed' && (
              <label className="flex cursor-pointer items-center gap-2 text-[0.8125rem] text-[var(--color-ink-muted)]">
                <input
                  type="checkbox"
                  checked={only}
                  onChange={(event) => onOnlyChange(event.target.checked)}
                  className="size-4 cursor-pointer accent-[var(--color-accent)]"
                />
                Only the subtitles
              </label>
            )}
          </>
        )
      )}
    </fieldset>
  );
}

function TrimFields({
  start,
  end,
  onStartChange,
  onEndChange,
  summary,
  endPlaceholder: placeholder,
  disabled,
}: TrimFieldsProps) {
  const invalid = !disabled && summary.state === 'invalid';
  return (
    <fieldset>
      <legend className={FIELD_LABEL}>Trim</legend>
      <div className="grid grid-cols-2 gap-2.5">
        <div>
          <label htmlFor="sera-trim-start" className="sr-only">
            Start time
          </label>
          <input
            id="sera-trim-start"
            type="text"
            inputMode="text"
            pattern="(?:[0-9]{1,2}:)?[0-5]?[0-9]:[0-5][0-9]"
            autoComplete="off"
            value={start}
            maxLength={9}
            disabled={disabled}
            onChange={(event) => onStartChange(event.target.value)}
            placeholder="0:00"
            aria-invalid={invalid}
            aria-describedby="sera-trim-summary"
            className={cx(FIELD_INPUT, disabled && 'cursor-not-allowed opacity-60')}
          />
        </div>
        <div>
          <label htmlFor="sera-trim-end" className="sr-only">
            End time
          </label>
          <input
            id="sera-trim-end"
            type="text"
            inputMode="text"
            pattern="(?:[0-9]{1,2}:)?[0-5]?[0-9]:[0-5][0-9]"
            autoComplete="off"
            value={end}
            maxLength={9}
            disabled={disabled}
            onChange={(event) => onEndChange(event.target.value)}
            placeholder={placeholder}
            aria-invalid={invalid}
            aria-describedby="sera-trim-summary"
            className={cx(FIELD_INPUT, disabled && 'cursor-not-allowed opacity-60')}
          />
        </div>
      </div>
      <p
        id="sera-trim-summary"
        role={invalid ? 'alert' : undefined}
        className={cx(
          'mt-1.5 text-xs',
          invalid ? 'text-[var(--color-danger)]' : 'text-[var(--color-ink-faint)]',
        )}
      >
        {disabled
          ? "Trimming isn't available when downloading subtitles."
          : summary.state === 'invalid'
            ? summary.message
            : summary.state === 'ok'
              ? [
                  summary.keptSeconds !== undefined
                    ? `Keeps ${formatDuration(summary.keptSeconds)}`
                    : 'Keeps the part between these times',
                  summary.estimatedBytes
                    ? `about ${formatBytes(summary.estimatedBytes)}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Optional: start and end as m:ss or h:mm:ss.'}
      </p>
    </fieldset>
  );
}
