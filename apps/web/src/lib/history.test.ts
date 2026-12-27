import { describe, expect, it } from 'vitest';
import {
  addToHistory,
  clearHistory,
  HISTORY_KEY,
  HISTORY_LIMIT,
  isExpired,
  readHistory,
  timeAgo,
  type HistoryEntry,
} from './history';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

const throwing = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
  removeItem: () => {
    throw new Error('SecurityError');
  },
};

function entry(n: number, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    jobId: `job${String(n)}`,
    title: `Video ${String(n)}`,
    source: 'YouTube',
    url: `https://www.youtube.com/watch?v=${String(n)}`,
    filename: `video-${String(n)}.mp4`,
    downloadPath: `/api/jobs/job${String(n)}/download`,
    savedAt: '2026-10-04T10:00:00.000Z',
    expiresAt: '2026-10-04T10:30:00.000Z',
    ...overrides,
  };
}

describe('the history', () => {
  it('keeps the newest first, one entry per job', () => {
    const store = memoryStore();
    addToHistory(entry(1), store);
    addToHistory(entry(2), store);
    addToHistory(entry(1, { title: 'Video 1, again' }), store);
    expect(readHistory(store).map((e) => e.title)).toEqual(['Video 1, again', 'Video 2']);
  });

  it(`keeps only the last ${String(HISTORY_LIMIT)}`, () => {
    const store = memoryStore();
    for (let n = 1; n <= HISTORY_LIMIT + 3; n += 1) addToHistory(entry(n), store);
    const kept = readHistory(store);
    expect(kept).toHaveLength(HISTORY_LIMIT);
    expect(kept[0]?.jobId).toBe(`job${String(HISTORY_LIMIT + 3)}`);
  });

  it('clears to nothing, leaving no key behind', () => {
    const store = memoryStore();
    addToHistory(entry(1), store);
    clearHistory(store);
    expect(readHistory(store)).toEqual([]);
    expect(store.data.has(HISTORY_KEY)).toBe(false);
  });

  it('reads storage it cannot use as an empty history, and writes without throwing', () => {
    expect(readHistory(throwing)).toEqual([]);
    expect(() => addToHistory(entry(1), throwing)).not.toThrow();
    expect(() => clearHistory(throwing)).not.toThrow();
    expect(readHistory(undefined)).toEqual([]);
  });

  it('survives junk in its key', () => {
    expect(readHistory(memoryStore({ [HISTORY_KEY]: '{not json' }))).toEqual([]);
    expect(readHistory(memoryStore({ [HISTORY_KEY]: '{"a":1}' }))).toEqual([]);
    expect(
      readHistory(memoryStore({ [HISTORY_KEY]: JSON.stringify([entry(1), { jobId: 2 }, null]) })),
    ).toHaveLength(1);
  });

  it('drops an entry whose link would lead off this site, or whose source is not a web link', () => {
    const store = memoryStore({
      [HISTORY_KEY]: JSON.stringify([
        entry(1, { downloadPath: 'https://evil.example/file' }),
        entry(2, { downloadPath: 'javascript:alert(1)' }),
        entry(3, { url: 'javascript:alert(1)' }),
        entry(4),
      ]),
    });
    expect(readHistory(store).map((e) => e.jobId)).toEqual(['job4']);
  });

  it('preserves multi-file metadata and drops entries with unsafe individual file paths', () => {
    const store = memoryStore();
    addToHistory(
      entry(1, {
        fileCount: 2,
        isArchive: false,
        files: [
          { name: 'clip-1.mp4', downloadPath: '/api/jobs/job1/files/clip-1.mp4' },
          { name: 'clip-2.mp4', downloadPath: '/api/jobs/job1/files/clip-2.mp4' },
        ],
      }),
      store,
    );
    const saved = readHistory(store);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.fileCount).toBe(2);
    expect(saved[0]?.isArchive).toBe(false);
    expect(saved[0]?.files).toHaveLength(2);

    const poisoned = memoryStore({
      [HISTORY_KEY]: JSON.stringify([
        entry(2, {
          fileCount: 2,
          isArchive: false,
          files: [{ name: 'bad.mp4', downloadPath: 'https://evil.example/bad.mp4' }],
        }),
        entry(3, { fileCount: 0 }),
        entry(4),
      ]),
    });
    expect(readHistory(poisoned).map((e) => e.jobId)).toEqual(['job4']);
  });

  it('strips older file lists before dropping entries when storage hits quota', () => {
    const bigFiles = (prefix: string) =>
      Array.from({ length: 12 }, (_, idx) => ({
        name: `${prefix}-clip-${String(idx)}.mp4`,
        downloadPath: `/api/jobs/${prefix}/files/clip-${String(idx)}.mp4`,
      }));
    const first = entry(1, { fileCount: 12, isArchive: false, files: bigFiles('job1') });
    const second = entry(2, { fileCount: 12, isArchive: false, files: bigFiles('job2') });
    const { files: _stripped, ...firstWithoutFiles } = first;
    const budget = JSON.stringify([second, firstWithoutFiles]).length + 10;

    const data = new Map<string, string>();
    const quotaStore = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value.length > budget) {
          throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
        }
        data.set(key, value);
      },
      removeItem: (key: string) => void data.delete(key),
    };

    addToHistory(first, quotaStore);
    const saved = addToHistory(second, quotaStore);
    expect(saved.map((e) => e.jobId)).toEqual(['job2', 'job1']);
    expect(saved[0]?.files).toHaveLength(12);
    expect(saved[1]?.files).toBeUndefined();
    expect(readHistory(quotaStore)).toEqual(saved);
  });

  it('drops older entries and strips newest files when quota only fits a minimal entry', () => {
    const bigFiles = Array.from({ length: 15 }, (_, idx) => ({
      name: `segment-${String(idx)}.mp4`,
      downloadPath: `/api/jobs/job3/files/segment-${String(idx)}.mp4`,
    }));
    const newest = entry(3, { fileCount: 15, isArchive: false, files: bigFiles });
    const { files: _stripped, ...newestWithoutFiles } = newest;
    const tightBudget = JSON.stringify([newestWithoutFiles]).length + 5;

    const data = new Map<string, string>();
    const tightStore = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value.length > tightBudget) {
          throw Object.assign(new Error('Quota'), { code: 22 });
        }
        data.set(key, value);
      },
      removeItem: (key: string) => void data.delete(key),
    };

    addToHistory(entry(1), tightStore);
    const saved = addToHistory(newest, tightStore);
    expect(saved).toEqual([newestWithoutFiles]);
    expect(readHistory(tightStore)).toEqual([newestWithoutFiles]);
  });
});

describe('isExpired', () => {
  const now = Date.parse('2026-10-04T10:15:00.000Z');

  it('is false within retention and true after it', () => {
    expect(isExpired(entry(1), now)).toBe(false);
    expect(isExpired(entry(1), Date.parse('2026-10-04T10:30:00.000Z'))).toBe(true);
  });

  it('treats an unreadable time as expired, so no dead link is offered', () => {
    expect(isExpired(entry(1, { expiresAt: 'soon' }), now)).toBe(true);
  });
});

describe('timeAgo', () => {
  const now = Date.parse('2026-10-04T12:00:00.000Z');

  it('says how long ago, coarsely', () => {
    expect(timeAgo('2026-10-04T11:59:40.000Z', now)).toBe('just now');
    expect(timeAgo('2026-10-04T11:55:00.000Z', now)).toBe('5 min ago');
    expect(timeAgo('2026-10-04T09:00:00.000Z', now)).toBe('3 h ago');
    expect(timeAgo('2026-10-03T08:00:00.000Z', now)).toBe('yesterday');
    expect(timeAgo('2026-09-20T08:00:00.000Z', now)).not.toBe('');
    expect(timeAgo('whenever', now)).toBe('');
  });
});
