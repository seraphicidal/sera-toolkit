import { describe, expect, it } from 'vitest';
import type { DownloadOption, MediaInfo, MediaItem } from '@sera/contracts/types';
import {
  availableKinds,
  defaultOption,
  filterMediaItems,
  initialKind,
  kindLabel,
  optionForItem,
  qualityLabels,
  recommendedLabel,
  resolveSelection,
  selectItemRange,
  selectItemsUpToMax,
  summarizeQualityLabels,
} from './selection';

function option(
  partial: Partial<DownloadOption> & Pick<DownloadOption, 'id' | 'kind' | 'label'>,
): DownloadOption {
  return {
    itemId: 'item-0',
    container: 'mp4',
    requiresConversion: false,
    recommended: false,
    ...partial,
  };
}

function item(
  id: string,
  index: number,
  kind: MediaItem['kind'],
  options: DownloadOption[],
): MediaItem {
  return { id, index, kind, options };
}

function info(items: MediaItem[]): MediaInfo {
  return {
    id: 'info-1',
    provider: 'test',
    providerLabel: 'Test',
    url: 'https://example.com/post',
    type: items.length > 1 ? 'collection' : 'single',
    title: 'A post',
    items,
    expiresIn: 3600,
  };
}

const videoItem = item('i0', 1, 'video', [
  option({ id: 'v1080', kind: 'video', label: '1080p', filesizeBytes: 100, recommended: true }),
  option({ id: 'v720', kind: 'video', label: '720p', filesizeBytes: 50 }),
  option({
    id: 'mp3',
    kind: 'audio',
    label: 'MP3',
    container: 'mp3',
    filesizeBytes: 10,
    recommended: true,
  }),
  option({ id: 'wav', kind: 'audio', label: 'WAV', container: 'wav', filesizeBytes: 90 }),
]);

const imageItem = item('i1', 2, 'image', [
  option({
    id: 'img',
    kind: 'image',
    label: 'Original',
    container: 'jpg',
    filesizeBytes: 5,
    recommended: true,
  }),
]);

describe('availableKinds', () => {
  it('lists only the kinds the source actually has, in display order', () => {
    expect(availableKinds(info([videoItem]))).toEqual(['video', 'audio']);
    expect(availableKinds(info([imageItem]))).toEqual(['image']);
    expect(availableKinds(info([videoItem, imageItem]))).toEqual(['video', 'audio', 'image']);
  });
});

describe('kindLabel', () => {
  const withThumbnail = item('i2', 1, 'video', [
    option({ id: 'v', kind: 'video', label: '720p' }),
    option({ id: 't', kind: 'image', label: 'Original', container: 'jpg' }),
  ]);

  it("calls a video's picture its thumbnail", () => {
    expect(kindLabel(info([withThumbnail]), 'image')).toBe('Thumbnail');
    const song = item('s', 1, 'audio', [
      option({ id: 'a', kind: 'audio', label: 'MP3' }),
      option({ id: 'c', kind: 'image', label: 'Original', container: 'jpg' }),
    ]);
    expect(kindLabel(info([song]), 'image')).toBe('Thumbnail');
  });

  it('keeps "Image" for a photo post, and for a carousel with photos in it', () => {
    expect(kindLabel(info([imageItem]), 'image')).toBe('Image');
    expect(kindLabel(info([withThumbnail, imageItem]), 'image')).toBe('Image');
  });

  it('scopes Thumbnail vs Image labeling to selectedIds in mixed collections', () => {
    const mixed = info([withThumbnail, imageItem]);
    expect(kindLabel(mixed, 'image', new Set(['i2']))).toBe('Thumbnail');
    expect(kindLabel(mixed, 'image', new Set(['i1']))).toBe('Image');
    expect(kindLabel(mixed, 'image', new Set(['i2', 'i1']))).toBe('Image');
  });

  it('leaves the other kinds as they are', () => {
    expect(kindLabel(info([withThumbnail]), 'video')).toBe('Video');
    expect(kindLabel(info([withThumbnail]), 'gif')).toBe('GIF');
  });
});

describe('initialKind', () => {
  it('opens on whatever the engine marked as the default', () => {
    expect(initialKind(info([videoItem]))).toBe('video');
    expect(initialKind(info([imageItem]))).toBe('image');
  });

  it('falls back to the first available kind when nothing is marked', () => {
    const unmarked = item('x', 1, 'audio', [option({ id: 'a', kind: 'audio', label: 'MP3' })]);
    expect(initialKind(info([unmarked]))).toBe('audio');
  });
});

describe('defaultOption', () => {
  it('prefers the engine’s recommendation', () => {
    expect(defaultOption(videoItem, 'video')?.id).toBe('v1080');
    expect(defaultOption(videoItem, 'audio')?.id).toBe('mp3');
  });

  it('returns nothing for a kind the item does not have', () => {
    expect(defaultOption(imageItem, 'video')).toBeUndefined();
  });
});

describe('optionForItem', () => {
  it('honours an exact label when the item has it', () => {
    expect(optionForItem(videoItem, 'video', '720p')?.id).toBe('v720');
  });

  it('falls back to the recommended option of that kind when the label is absent', () => {
    expect(optionForItem(videoItem, 'video', '4K')?.id).toBe('v1080');
  });

  it('falls back to the item’s own default when the kind does not apply', () => {
    expect(optionForItem(imageItem, 'audio', 'MP3')?.id).toBe('img');
    expect(optionForItem(imageItem, 'video', '1080p')?.id).toBe('img');
  });
});

describe('qualityLabels', () => {
  it('deduplicates across the selected items', () => {
    const second = item('i2', 2, 'video', [
      option({ id: 'x1080', kind: 'video', label: '1080p' }),
      option({ id: 'x480', kind: 'video', label: '480p' }),
    ]);
    const both = new Set(['i0', 'i2']);
    expect(qualityLabels(info([videoItem, second]), 'video', both)).toEqual([
      '1080p',
      '720p',
      '480p',
    ]);
  });

  it('ignores items that are not selected', () => {
    const second = item('i2', 2, 'video', [option({ id: 'x480', kind: 'video', label: '480p' })]);
    expect(qualityLabels(info([videoItem, second]), 'video', new Set(['i0']))).toEqual([
      '1080p',
      '720p',
    ]);
  });
});

describe('recommendedLabel', () => {
  it('picks the recommended option label for a kind within selected items', () => {
    const first = item('v1', 1, 'video', [
      option({ id: 'a4k', kind: 'video', label: '4K' }),
      option({ id: 'a1080', kind: 'video', label: '1080p', recommended: true }),
    ]);
    const second = item('v2', 2, 'video', [
      option({ id: 'b720', kind: 'video', label: '720p', recommended: true }),
    ]);
    const collection = info([first, second]);
    expect(recommendedLabel(collection, 'video')).toBe('1080p');
    expect(recommendedLabel(collection, 'video', new Set(['v2']))).toBe('720p');
  });

  it('falls back to the first matching label when none is recommended and returns undefined when absent', () => {
    const unmarked = item('u1', 1, 'video', [
      option({ id: 'u720', kind: 'video', label: '720p' }),
      option({ id: 'u480', kind: 'video', label: '480p' }),
    ]);
    expect(recommendedLabel(info([unmarked]), 'video')).toBe('720p');
    expect(recommendedLabel(info([unmarked]), 'audio')).toBeUndefined();
  });
});

describe('resolveSelection', () => {
  it('resolves one item to one option', () => {
    const result = resolveSelection(info([videoItem]), new Set(['i0']), 'video', '720p');
    expect(result.optionIds).toEqual(['v720']);
    expect(result.fileCount).toBe(1);
    expect(result.totalBytes).toBe(50);
  });

  it('applies the preference per item and falls back where it does not fit', () => {
    const result = resolveSelection(
      info([videoItem, imageItem]),
      new Set(['i0', 'i1']),
      'audio',
      'WAV',
    );
    expect(result.optionIds).toEqual(['wav', 'img']);
    expect(result.totalBytes).toBe(95);
  });

  it('skips items that are not selected', () => {
    const result = resolveSelection(
      info([videoItem, imageItem]),
      new Set(['i1']),
      'video',
      '1080p',
    );
    expect(result.optionIds).toEqual(['img']);
  });

  it('reports no total when any chosen option has no known size', () => {
    const unsized = item('i3', 3, 'video', [
      option({ id: 'u', kind: 'video', label: '1080p', recommended: true }),
    ]);
    const result = resolveSelection(
      info([videoItem, unsized]),
      new Set(['i0', 'i3']),
      'video',
      '1080p',
    );
    expect(result.optionIds).toEqual(['v1080', 'u']);
    expect(result.totalBytes).toBeUndefined();
  });

  it('flags an estimate when any chosen option is approximate', () => {
    const approx = item('i4', 4, 'video', [
      option({
        id: 'a',
        kind: 'video',
        label: '1080p',
        filesizeBytes: 10,
        filesizeIsApproximate: true,
        recommended: true,
      }),
    ]);
    const result = resolveSelection(info([approx]), new Set(['i4']), 'video', '1080p');
    expect(result.anyApproximate).toBe(true);
  });

  it('resolves an empty selection to nothing, not to everything', () => {
    const result = resolveSelection(info([videoItem, imageItem]), new Set(), 'video', '1080p');
    expect(result.optionIds).toEqual([]);
    expect(result.fileCount).toBe(0);
  });

  it('deduplicates identical option IDs without double-counting bytes', () => {
    const dupA = item('dup-a', 1, 'image', [
      option({
        id: 'same-opt',
        kind: 'image',
        label: 'Original',
        filesizeBytes: 25,
        recommended: true,
      }),
    ]);
    const dupB = item('dup-b', 2, 'image', [
      option({
        id: 'same-opt',
        kind: 'image',
        label: 'Original',
        filesizeBytes: 25,
        recommended: true,
      }),
    ]);
    const result = resolveSelection(
      info([dupA, dupB]),
      new Set(['dup-a', 'dup-b']),
      'image',
      'Original',
    );
    expect(result.optionIds).toEqual(['same-opt']);
    expect(result.fileCount).toBe(1);
    expect(result.totalBytes).toBe(25);
  });
});

describe('playlist filtering and bulk selection helpers', () => {
  const playlistItems: MediaItem[] = [
    { id: 'p1', index: 1, kind: 'video', title: 'Intro & Opening', options: [] },
    { id: 'p2', index: 2, kind: 'video', title: 'Main Lecture Part 1', options: [] },
    { id: 'p3', index: 3, kind: 'audio', title: 'Bonus Q&A Audio', options: [] },
    { id: 'p4', index: 4, kind: 'video', title: 'Closing Remarks', options: [] },
  ];

  it('filters playlist items by title, index, or kind', () => {
    expect(filterMediaItems(playlistItems, '').map((i) => i.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(filterMediaItems(playlistItems, 'lecture').map((i) => i.id)).toEqual(['p2']);
    expect(filterMediaItems(playlistItems, '3').map((i) => i.id)).toEqual(['p3']);
    expect(filterMediaItems(playlistItems, 'audio').map((i) => i.id)).toEqual(['p3']);
  });

  it('selects items up to maxItems cap', () => {
    expect([...selectItemsUpToMax(playlistItems, 2)]).toEqual(['p1', 'p2']);
    expect([...selectItemsUpToMax(playlistItems)]).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect([...selectItemsUpToMax(playlistItems, 3, new Set(['p4']))]).toEqual(['p4', 'p1', 'p2']);
  });

  it('selects an inclusive index range in either direction', () => {
    expect([...selectItemRange(playlistItems, 2, 4)]).toEqual(['p2', 'p3', 'p4']);
    expect([...selectItemRange(playlistItems, 4, 2, 2)]).toEqual(['p2', 'p3']);
  });
});

describe('summarizeQualityLabels', () => {
  it('matches qualityLabels and resolveSelection across mixed, unsized, approximate, and large playlists', () => {
    const unsized = item('i3', 3, 'video', [
      option({ id: 'u1080', kind: 'video', label: '1080p', recommended: true }),
      option({
        id: 'u720',
        kind: 'video',
        label: '720p',
        filesizeBytes: 40,
        filesizeIsApproximate: true,
      }),
    ]);
    const mixed = info([videoItem, imageItem, unsized]);
    const allIds = new Set(['i0', 'i1', 'i3']);

    const summaries = summarizeQualityLabels(mixed, 'video', allIds);
    expect(summaries.map((s) => s.label)).toEqual(qualityLabels(mixed, 'video', allIds));
    for (const summary of summaries) {
      const resolved = resolveSelection(mixed, allIds, 'video', summary.label);
      expect(summary.sizeBytes).toBe(resolved.totalBytes);
      expect(summary.approximate).toBe(resolved.anyApproximate);
    }

    const largeItems: MediaItem[] = Array.from({ length: 150 }, (_, idx) =>
      item(`item-${idx}`, idx + 1, 'video', [
        option({
          id: `v1080-${idx}`,
          kind: 'video',
          label: '1080p',
          filesizeBytes: 1000 + idx,
          recommended: true,
        }),
        option({
          id: `v720-${idx}`,
          kind: 'video',
          label: '720p',
          filesizeBytes: 500 + idx,
          filesizeIsApproximate: idx === 75,
        }),
        option({
          id: `v480-${idx}`,
          kind: 'video',
          label: '480p',
          filesizeBytes: 250 + idx,
        }),
      ]),
    );
    const largeInfo = info(largeItems);
    const subset = new Set(largeItems.slice(10, 110).map((entry) => entry.id));
    const largeSummaries = summarizeQualityLabels(largeInfo, 'video', subset);
    expect(largeSummaries.map((s) => s.label)).toEqual(['1080p', '720p', '480p']);
    for (const summary of largeSummaries) {
      const resolved = resolveSelection(largeInfo, subset, 'video', summary.label);
      expect(summary.sizeBytes).toBe(resolved.totalBytes);
      expect(summary.approximate).toBe(resolved.anyApproximate);
    }
  });
});
