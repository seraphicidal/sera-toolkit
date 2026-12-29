import type { JobError, MediaInfo } from '@sera/contracts/types';
import {
  availableKinds,
  initialKind,
  recommendedLabel,
  selectItemsUpToMax,
  type SelectableKind,
} from '@/lib/selection';
import type { ErrorAction } from './error-panel';

export type Phase = 'idle' | 'analyzing' | 'ready' | 'submitting' | 'running' | 'done';

export const DEFAULT_MAX_SELECTED_ITEMS = 25;

const PREFERRED_KIND_KEY = 'sera-preferred-kind';

export function getPreferredKind(): SelectableKind | undefined {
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
  } catch {
    return undefined;
  }
  return undefined;
}

export function setPreferredKind(kind: SelectableKind): void {
  try {
    localStorage.setItem(PREFERRED_KIND_KEY, kind);
  } catch {
    return;
  }
}

export function clearUrlFragment(): void {
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch {
    return;
  }
}

export function seedFrom(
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

export function buildDirectFilename(customName: string, title: string, container: string): string {
  const stem = (customName.trim() || title.trim() || 'download')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const cleanStem = stem || 'download';
  const ext = container.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  return cleanStem.toLowerCase().endsWith(`.${ext}`) ? cleanStem : `${cleanStem}.${ext}`;
}

export function triggerBrowserDownload(href: string, downloadName: string): void {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = downloadName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function buildErrorActions(params: {
  readonly error: JobError | undefined;
  readonly info: MediaInfo | undefined;
  readonly url: string;
  readonly importMode: boolean;
  readonly hasNextInBatch: boolean;
  readonly onRetryJob: () => void;
  readonly onRetryAnalyze: () => void;
  readonly onRefreshFormats: () => void;
  readonly onOpenImport: () => void;
  readonly onNextInBatch: () => void;
  readonly onClearError: () => void;
  readonly onClearAll: () => void;
}): ErrorAction[] {
  const { error, info, url, importMode, hasNextInBatch } = params;
  if (!error) return [];
  const actions: ErrorAction[] = [];
  if (error.retryable) {
    actions.push({
      label: 'Try again',
      primary: true,
      onClick: () => {
        if (info) {
          params.onRetryJob();
        } else {
          params.onRetryAnalyze();
        }
      },
    });
  }
  if (!importMode && error.code === 'EXPIRED' && info) {
    actions.push({
      label: 'Refresh formats',
      primary: !error.retryable,
      onClick: params.onRefreshFormats,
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
      onClick: params.onOpenImport,
    });
  }
  if (hasNextInBatch) {
    actions.push({
      label: 'Skip to next',
      onClick: params.onNextInBatch,
    });
  }
  if (info && error.code !== 'EXPIRED') {
    actions.push({ label: 'Change format', onClick: params.onClearError });
  }
  actions.push({ label: info ? 'Start over' : 'Clear', onClick: params.onClearAll });
  return actions;
}
