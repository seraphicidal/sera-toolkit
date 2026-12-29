import { isSafeDownloadPath } from './format';

interface HistoryEntryFile {
  readonly name: string;
  readonly downloadPath: string;
}

export interface HistoryEntry {
  readonly jobId: string;
  readonly title: string;
  readonly source: string;
  readonly url: string;
  readonly filename: string;
  readonly downloadPath: string;
  readonly savedAt: string;
  readonly expiresAt: string;
  readonly fileCount?: number;
  readonly isArchive?: boolean;
  readonly files?: readonly HistoryEntryFile[];
}

export const HISTORY_KEY = 'sera-history';
export const HISTORY_LIMIT = 10;
export const HISTORY_EVENT = 'sera-history-change';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function browserStore(): Store | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function isSafeApiPath(value: unknown): value is string {
  return typeof value === 'string' && isSafeDownloadPath(value);
}

function isEntryFile(value: unknown): value is HistoryEntryFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as Record<string, unknown>;
  return typeof file.name === 'string' && file.name.length > 0 && isSafeApiPath(file.downloadPath);
}

function isEntry(value: unknown): value is HistoryEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  if (
    !['jobId', 'title', 'source', 'url', 'filename', 'downloadPath', 'savedAt', 'expiresAt'].every(
      (key) => typeof entry[key] === 'string',
    ) ||
    !isSafeApiPath(entry.downloadPath) ||
    !/^https?:\/\//i.test(entry.url as string)
  ) {
    return false;
  }
  if (
    entry.fileCount !== undefined &&
    (typeof entry.fileCount !== 'number' ||
      !Number.isInteger(entry.fileCount) ||
      entry.fileCount < 1)
  ) {
    return false;
  }
  if (entry.isArchive !== undefined && typeof entry.isArchive !== 'boolean') {
    return false;
  }
  if (
    entry.files !== undefined &&
    (!Array.isArray(entry.files) || !entry.files.every(isEntryFile))
  ) {
    return false;
  }
  return true;
}

export function readHistory(store: Store | undefined = browserStore()): HistoryEntry[] {
  try {
    const raw = store?.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isEntry).slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    readonly name?: unknown;
    readonly code?: unknown;
    readonly message?: unknown;
  };
  return (
    err.name === 'QuotaExceededError' ||
    err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    err.code === 22 ||
    err.code === 1014 ||
    err.message === 'QuotaExceededError'
  );
}

function stripFiles(entry: HistoryEntry): HistoryEntry {
  if (entry.files === undefined) return entry;
  const { files: _files, ...rest } = entry;
  return rest;
}

function write(store: Store | undefined, entries: readonly HistoryEntry[]): HistoryEntry[] {
  let stored: HistoryEntry[] = [...entries];
  if (store) {
    if (!entries.length) {
      try {
        store.removeItem(HISTORY_KEY);
      } catch {
        stored = [];
      }
    } else {
      const trySave = (candidate: readonly HistoryEntry[]): 'ok' | 'quota' | 'other' => {
        try {
          store.setItem(HISTORY_KEY, JSON.stringify(candidate));
          stored = [...candidate];
          return 'ok';
        } catch (error) {
          return isQuotaError(error) ? 'quota' : 'other';
        }
      };

      const initial = trySave(entries);
      if (initial === 'quota') {
        const compacted = entries.map((entry, index) => (index === 0 ? entry : stripFiles(entry)));
        const hadOlderFiles = entries.some(
          (entry, index) => index > 0 && entry.files !== undefined,
        );
        let status: 'ok' | 'quota' | 'other' = hadOlderFiles ? trySave(compacted) : 'quota';
        for (let len = compacted.length - 1; status === 'quota' && len >= 1; len -= 1) {
          status = trySave(compacted.slice(0, len));
        }
        if (status === 'quota' && compacted[0]?.files !== undefined) {
          trySave([stripFiles(compacted[0])]);
        }
      }
    }
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(HISTORY_EVENT));
  return stored;
}

export function addToHistory(
  entry: HistoryEntry,
  store: Store | undefined = browserStore(),
): HistoryEntry[] {
  const next = [entry, ...readHistory(store).filter((e) => e.jobId !== entry.jobId)].slice(
    0,
    HISTORY_LIMIT,
  );
  return write(store, next);
}

export function clearHistory(store: Store | undefined = browserStore()): void {
  write(store, []);
}

export function isExpired(entry: HistoryEntry, now: number = Date.now()): boolean {
  const expires = Date.parse(entry.expiresAt);
  return Number.isNaN(expires) || expires <= now;
}

export function timeAgo(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  if (hours < 48) return 'yesterday';
  return new Date(then).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
