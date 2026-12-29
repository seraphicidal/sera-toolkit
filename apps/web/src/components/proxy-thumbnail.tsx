'use client';

import { memo, useEffect, useRef, useState } from 'react';
import type { MediaKind } from '@sera/contracts/types';
import { isSafeDownloadPath } from '@/lib/format';
import { KIND_ICON } from './icons';

export const ProxyThumbnail = memo(function ProxyThumbnail({
  src,
  kind,
  iconSize,
  eager = false,
  className = 'size-full object-cover',
}: {
  readonly src: string | undefined;
  readonly kind: MediaKind;
  readonly iconSize: number;
  readonly eager?: boolean;
  readonly className?: string;
}) {
  const [retryState, setRetryState] = useState<{ readonly url: string; readonly count: number }>({
    url: '',
    count: 0,
  });
  const [failedThumbnail, setFailedThumbnail] = useState<string | undefined>(undefined);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const Icon = KIND_ICON[kind];
  const safeThumbnail = src && isSafeDownloadPath(src) ? src : undefined;
  const retries = safeThumbnail && retryState.url === safeThumbnail ? retryState.count : 0;
  const showThumbnail = Boolean(safeThumbnail) && failedThumbnail !== safeThumbnail;

  useEffect(() => {
    setFailedThumbnail(undefined);
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    }
    return () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [safeThumbnail]);

  if (!showThumbnail || !safeThumbnail) {
    return (
      <span className="grid size-full place-items-center">
        <Icon size={iconSize} className="text-[var(--color-ink-faint)]" />
      </span>
    );
  }

  return (
    <img
      src={
        retries > 0
          ? `${safeThumbnail}${safeThumbnail.includes('?') ? '&' : '?'}retry=${retries}`
          : safeThumbnail
      }
      alt=""
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'low'}
      decoding="async"
      onError={() => {
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (!isOffline && retries < 1) {
          const nextRetry = retries + 1;
          if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
          retryTimerRef.current = setTimeout(
            () => setRetryState({ url: safeThumbnail, count: nextRetry }),
            1000,
          );
        } else {
          setFailedThumbnail(safeThumbnail);
        }
      }}
      className={className}
    />
  );
});
