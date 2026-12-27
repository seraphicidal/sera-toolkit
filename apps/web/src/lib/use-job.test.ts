import { describe, expect, it } from 'vitest';
import type { Job } from '@sera/contracts/types';
import {
  hasJobPollChanged,
  MAX_POLL_INTERVAL_MS,
  mergeJobUpdate,
  nextPollDelayMs,
  POLL_INTERVAL_MS,
} from './use-job';

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job1',
    state: 'downloading',
    step: 'Downloading',
    progress: {
      percent: 50,
      bytesDownloaded: 5_000,
      bytesTotal: 10_000,
      speedBytesPerSecond: 1_000,
      etaSeconds: 5,
    },
    provider: 'youtube',
    createdAt: '2026-10-04T10:00:00.000Z',
    updatedAt: '2026-10-04T10:00:05.000Z',
    ...overrides,
  };
}

describe('mergeJobUpdate', () => {
  it('keeps fresh speed/bytes/eta while clamping percent dips within the same state', () => {
    const prev = makeJob({
      progress: {
        percent: 85,
        bytesDownloaded: 42_000,
        bytesTotal: 42_000,
        speedBytesPerSecond: 8_000,
        etaSeconds: 0,
      },
    });
    const next = makeJob({
      progress: {
        percent: 12,
        bytesDownloaded: 1_200,
        bytesTotal: 10_000,
        speedBytesPerSecond: 2_500,
        etaSeconds: 4,
      },
    });
    const merged = mergeJobUpdate(prev, next);
    expect(merged.progress.percent).toBe(85);
    expect(merged.progress.bytesDownloaded).toBe(1_200);
    expect(merged.progress.speedBytesPerSecond).toBe(2_500);
    expect(merged.progress.etaSeconds).toBe(4);
  });

  it('does not clamp across state transitions or file index changes', () => {
    const prev = makeJob({
      state: 'downloading',
      progress: { percent: 85, currentFile: 1, totalFiles: 2 },
    });
    const converting = makeJob({
      state: 'converting',
      progress: { percent: 10 },
    });
    expect(mergeJobUpdate(prev, converting).progress.percent).toBe(10);

    const nextFile = makeJob({
      state: 'downloading',
      progress: { percent: 5, currentFile: 2, totalFiles: 2 },
    });
    expect(mergeJobUpdate(prev, nextFile).progress.percent).toBe(5);
  });

  it('always accepts terminal job transitions', () => {
    const prev = makeJob({ progress: { percent: 85 } });
    const failed = makeJob({ state: 'failed', progress: { percent: 0 } });
    expect(mergeJobUpdate(prev, failed)).toEqual(failed);
  });

  it('keeps terminal states sticky when subsequent updates arrive', () => {
    const ready = makeJob({ state: 'ready', progress: { percent: 100 } });
    const staleRunning = makeJob({
      state: 'downloading',
      progress: { percent: 90 },
      updatedAt: '2026-10-04T10:00:10.000Z',
    });
    const lateFailed = makeJob({
      state: 'failed',
      progress: { percent: 0 },
      updatedAt: '2026-10-04T10:00:12.000Z',
    });
    expect(mergeJobUpdate(ready, staleRunning)).toBe(ready);
    expect(mergeJobUpdate(ready, lateFailed)).toBe(ready);
  });

  it('ignores stale running updates with an earlier updatedAt timestamp', () => {
    const prev = makeJob({
      progress: { percent: 60 },
      updatedAt: '2026-10-04T10:00:10.000Z',
    });
    const stale = makeJob({
      progress: { percent: 75 },
      updatedAt: '2026-10-04T10:00:05.000Z',
    });
    expect(mergeJobUpdate(prev, stale)).toBe(prev);
  });

  it('ignores running updates whose currentFile index moves backwards', () => {
    const prev = makeJob({
      progress: { percent: 20, currentFile: 2, totalFiles: 3 },
      updatedAt: '2026-10-04T10:00:10.000Z',
    });
    const regressed = makeJob({
      progress: { percent: 95, currentFile: 1, totalFiles: 3 },
      updatedAt: '2026-10-04T10:00:11.000Z',
    });
    expect(mergeJobUpdate(prev, regressed)).toBe(prev);
  });
});

describe('nextPollDelayMs', () => {
  it('stays at POLL_INTERVAL_MS on first poll and whenever state, step, or percent changes', () => {
    const first = makeJob({ state: 'downloading', step: 'Downloading', progress: { percent: 10 } });
    const morePercent = makeJob({
      state: 'downloading',
      step: 'Downloading',
      progress: { percent: 25 },
    });
    const newStep = makeJob({
      state: 'downloading',
      step: 'Merging streams',
      progress: { percent: 25 },
    });
    const newState = makeJob({
      state: 'converting',
      step: 'Merging streams',
      progress: { percent: 25 },
    });

    expect(POLL_INTERVAL_MS).toBe(1_000);
    expect(MAX_POLL_INTERVAL_MS).toBe(3_000);
    expect(hasJobPollChanged(undefined, first)).toBe(true);
    expect(nextPollDelayMs(undefined, first, POLL_INTERVAL_MS)).toBe(POLL_INTERVAL_MS);
    expect(nextPollDelayMs(first, morePercent, 3_000)).toBe(POLL_INTERVAL_MS);
    expect(nextPollDelayMs(morePercent, newStep, 3_000)).toBe(POLL_INTERVAL_MS);
    expect(nextPollDelayMs(newStep, newState, 3_000)).toBe(POLL_INTERVAL_MS);
  });

  it('backs off gently up to 3000ms on identical consecutive polls and resets on any change', () => {
    const stagnant = makeJob({
      state: 'downloading',
      step: 'Downloading',
      progress: { percent: 42 },
    });
    const same = makeJob({
      state: 'downloading',
      step: 'Downloading',
      progress: { percent: 42 },
    });

    expect(hasJobPollChanged(stagnant, same)).toBe(false);
    const delay1 = nextPollDelayMs(stagnant, same, POLL_INTERVAL_MS);
    const delay2 = nextPollDelayMs(stagnant, same, delay1);
    const delay3 = nextPollDelayMs(stagnant, same, delay2);
    const delay4 = nextPollDelayMs(stagnant, same, delay3);

    expect(delay1).toBe(1_500);
    expect(delay2).toBe(2_250);
    expect(delay3).toBe(3_000);
    expect(delay4).toBe(3_000);

    const moved = makeJob({
      state: 'downloading',
      step: 'Downloading',
      progress: { percent: 43 },
    });
    expect(nextPollDelayMs(same, moved, delay4)).toBe(POLL_INTERVAL_MS);
    expect(nextPollDelayMs(stagnant, same, 8_000)).toBe(MAX_POLL_INTERVAL_MS);
  });
});
