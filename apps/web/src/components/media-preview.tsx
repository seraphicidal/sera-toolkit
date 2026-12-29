'use client';

import { memo } from 'react';
import type { MediaInfo } from '@sera/contracts/types';
import { cx, formatDuration, pluralize } from '@/lib/format';
import { ProxyThumbnail } from './proxy-thumbnail';

export const MediaPreview = memo(function MediaPreview({ info }: { readonly info: MediaInfo }) {
  const primary = info.items[0];
  const subtitle = [
    info.author,
    info.duration ? formatDuration(info.duration) : undefined,
    info.items.length > 1 ? pluralize(info.items.length, 'item') : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section
      aria-label="Detected media"
      className="animate-fade-up overflow-hidden rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-lift)]"
    >
      <div className="flex gap-4 p-4">
        <div
          className={cx(
            'relative grid shrink-0 place-items-center overflow-hidden rounded-xl bg-[var(--color-sunken)]',
            'size-20 sm:size-24',
          )}
        >
          <ProxyThumbnail
            src={info.thumbnail}
            kind={primary?.kind ?? 'unknown'}
            iconSize={26}
            eager
          />
        </div>

        <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
          <h2
            title={info.title}
            className="line-clamp-3 text-[0.9375rem] leading-snug font-medium text-balance text-[var(--color-ink)] sm:text-base"
          >
            {info.title}
          </h2>
          {subtitle && (
            <p className="truncate text-[0.8125rem] text-[var(--color-ink-muted)]">{subtitle}</p>
          )}
          <p className="text-xs text-[var(--color-ink-faint)]">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-1.5 rounded-full bg-[var(--color-success)]"
              />
              {info.providerLabel}
            </span>
          </p>
        </div>
      </div>
    </section>
  );
});
