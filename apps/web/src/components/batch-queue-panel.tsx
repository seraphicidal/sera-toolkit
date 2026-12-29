'use client';

import { memo } from 'react';
import { cx } from '@/lib/format';

export type BatchItemStatus = 'pending' | 'ready' | 'done' | 'failed';

export const BatchQueuePanel = memo(function BatchQueuePanel({
  queue,
  activeIndex,
  statuses,
  disabled,
  onSelect,
  onClear,
}: {
  readonly queue: readonly string[];
  readonly activeIndex: number;
  readonly statuses: readonly BatchItemStatus[];
  readonly disabled: boolean;
  readonly onSelect: (index: number) => void;
  readonly onClear: () => void;
}) {
  return (
    <section
      aria-label="Batch URL queue"
      className="flex flex-col gap-2.5 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-[var(--color-ink-faint)] uppercase">
          Batch Queue · {activeIndex + 1} of {queue.length}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={disabled || activeIndex <= 0}
            onClick={() => onSelect(Math.max(0, activeIndex - 1))}
            className="min-h-8 cursor-pointer rounded-md border border-[var(--color-line)] px-2.5 py-1 text-xs font-medium text-[var(--color-ink-muted)] hover:text-[var(--color-ink)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            Prev
          </button>
          <button
            type="button"
            disabled={disabled || activeIndex >= queue.length - 1}
            onClick={() => onSelect(Math.min(queue.length - 1, activeIndex + 1))}
            className="min-h-8 cursor-pointer rounded-md border border-[var(--color-line)] px-2.5 py-1 text-xs font-medium text-[var(--color-ink-muted)] hover:text-[var(--color-ink)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            Next
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onClear}
            className="min-h-8 cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-[var(--color-ink-faint)] hover:text-[var(--color-danger)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            Clear batch
          </button>
        </div>
      </div>

      <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
        {queue.map((queuedUrl, idx) => {
          const active = idx === activeIndex;
          const status = statuses[idx] ?? 'pending';
          const marker = status === 'done' ? '✓ ' : status === 'failed' ? '! ' : '';
          return (
            <button
              key={`${idx}-${queuedUrl}`}
              type="button"
              disabled={disabled}
              aria-current={active ? 'true' : undefined}
              onClick={() => onSelect(idx)}
              className={cx(
                'max-w-full cursor-pointer truncate rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed',
                active
                  ? 'border-[var(--color-accent)] bg-[var(--color-accent-wash)] text-[var(--color-accent)]'
                  : status === 'done'
                    ? 'border-[var(--color-success)]/40 bg-[var(--color-canvas)] text-[var(--color-success)]'
                    : status === 'failed'
                      ? 'border-[var(--color-danger)]/40 bg-[var(--color-danger-wash)] text-[var(--color-danger)]'
                      : 'border-[var(--color-line)] bg-[var(--color-canvas)] text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]',
              )}
            >
              {marker}
              {idx + 1}. {queuedUrl}
            </button>
          );
        })}
      </div>
    </section>
  );
});
