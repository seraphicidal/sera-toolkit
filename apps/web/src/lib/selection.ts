import type { DownloadOption, MediaInfo, MediaItem, MediaKind } from '@sera/contracts/types';
import { KIND_LABELS } from './format';

export type SelectableKind = Exclude<MediaKind, 'unknown'>;

const KIND_ORDER: readonly SelectableKind[] = ['video', 'audio', 'image', 'gif', 'file'];

interface KindOptionIndex {
  readonly recommended?: DownloadOption;
  readonly first?: DownloadOption;
  readonly byLabel: ReadonlyMap<string, DownloadOption>;
  readonly labels: readonly string[];
}

interface IndexedMediaItem {
  readonly item: MediaItem;
  readonly order: number;
  readonly defaultAny?: DownloadOption;
  readonly byKind: ReadonlyMap<SelectableKind, KindOptionIndex>;
}

interface MediaInfoIndex {
  readonly items: readonly IndexedMediaItem[];
  readonly byId: ReadonlyMap<string, IndexedMediaItem>;
}

const infoIndexCache = new WeakMap<MediaInfo, MediaInfoIndex>();

function buildItemIndex(item: MediaItem, order: number): IndexedMediaItem {
  let defaultAny: DownloadOption | undefined;
  const buckets = new Map<
    SelectableKind,
    {
      recommended?: DownloadOption;
      first?: DownloadOption;
      byLabel: Map<string, DownloadOption>;
      labels: string[];
    }
  >();

  for (const option of item.options) {
    if (option.recommended && !defaultAny) {
      defaultAny = option;
    }
    let bucket = buckets.get(option.kind);
    if (!bucket) {
      bucket = {
        byLabel: new Map<string, DownloadOption>(),
        labels: [],
      };
      buckets.set(option.kind, bucket);
    }
    bucket.first ??= option;
    if (option.recommended && !bucket.recommended) {
      bucket.recommended = option;
    }
    if (!bucket.byLabel.has(option.label)) {
      bucket.byLabel.set(option.label, option);
      bucket.labels.push(option.label);
    }
  }

  defaultAny ??= item.options[0];
  return {
    item,
    order,
    defaultAny,
    byKind: buckets,
  };
}

function getInfoIndex(info: MediaInfo): MediaInfoIndex {
  let cached = infoIndexCache.get(info);
  if (cached) return cached;

  const items: IndexedMediaItem[] = new Array<IndexedMediaItem>(info.items.length);
  const byId = new Map<string, IndexedMediaItem>();
  for (let i = 0; i < info.items.length; i += 1) {
    const entry = buildItemIndex(info.items[i]!, i);
    items[i] = entry;
    byId.set(entry.item.id, entry);
  }

  cached = { items, byId };
  infoIndexCache.set(info, cached);
  return cached;
}

function forEachSelectedItem(
  index: MediaInfoIndex,
  selectedIds: ReadonlySet<string> | undefined,
  treatEmptyAsAll: boolean,
  visit: (entry: IndexedMediaItem) => boolean | void,
): void {
  if (!selectedIds || selectedIds.size === 0) {
    if (!treatEmptyAsAll) return;
    for (const entry of index.items) {
      if (visit(entry) === false) return;
    }
    return;
  }
  if (selectedIds.size === 1) {
    for (const id of selectedIds) {
      const entry = index.byId.get(id);
      if (entry) visit(entry);
    }
    return;
  }
  if (selectedIds.size * 2 < index.items.length) {
    const selected: IndexedMediaItem[] = [];
    for (const id of selectedIds) {
      const entry = index.byId.get(id);
      if (entry) selected.push(entry);
    }
    selected.sort((a, b) => a.order - b.order);
    for (const entry of selected) {
      if (visit(entry) === false) return;
    }
    return;
  }
  for (const entry of index.items) {
    if (!selectedIds.has(entry.item.id)) continue;
    if (visit(entry) === false) return;
  }
}

function resolveIndexedOption(
  entry: IndexedMediaItem,
  preferredKind: SelectableKind | undefined,
  preferredLabel?: string,
): DownloadOption | undefined {
  if (preferredKind) {
    const kindIndex = entry.byKind.get(preferredKind);
    if (kindIndex) {
      const chosen =
        (preferredLabel ? kindIndex.byLabel.get(preferredLabel) : undefined) ??
        kindIndex.recommended ??
        kindIndex.first;
      if (chosen) return chosen;
    }
  }
  return entry.defaultAny;
}

export function availableKinds(
  info: MediaInfo,
  selectedIds?: ReadonlySet<string>,
): SelectableKind[] {
  const index = getInfoIndex(info);
  const present = new Set<SelectableKind>();
  forEachSelectedItem(index, selectedIds, true, (entry) => {
    for (const kind of entry.byKind.keys()) {
      present.add(kind);
    }
    if (present.size === KIND_ORDER.length) return false;
    return undefined;
  });
  return KIND_ORDER.filter((kind) => present.has(kind));
}

export function kindLabel(
  info: MediaInfo,
  kind: SelectableKind,
  selectedIds?: ReadonlySet<string>,
): string {
  if (kind === 'image') {
    const index = getInfoIndex(info);
    let hasImageItem = false;
    forEachSelectedItem(index, selectedIds, true, (entry) => {
      if (entry.item.kind === 'image') {
        hasImageItem = true;
        return false;
      }
      return undefined;
    });
    if (!hasImageItem) return 'Thumbnail';
  }
  return KIND_LABELS[kind];
}

export function optionsOfKind(item: MediaItem, kind: SelectableKind): DownloadOption[] {
  return item.options.filter((option) => option.kind === kind);
}

export function defaultOption(item: MediaItem, kind: SelectableKind): DownloadOption | undefined {
  let first: DownloadOption | undefined;
  for (const option of item.options) {
    if (option.kind !== kind) continue;
    if (option.recommended) return option;
    first ??= option;
  }
  return first;
}

export function optionForItem(
  item: MediaItem,
  preferredKind: SelectableKind | undefined,
  preferredLabel?: string,
): DownloadOption | undefined {
  if (preferredKind) {
    let matched: DownloadOption | undefined;
    let recommended: DownloadOption | undefined;
    let first: DownloadOption | undefined;
    for (const option of item.options) {
      if (option.kind !== preferredKind) continue;
      first ??= option;
      if (option.recommended && !recommended) recommended = option;
      if (preferredLabel && option.label === preferredLabel && !matched) {
        matched = option;
        break;
      }
    }
    const chosen = matched ?? recommended ?? first;
    if (chosen) return chosen;
  }
  let fallback: DownloadOption | undefined;
  for (const option of item.options) {
    if (option.recommended) return option;
    fallback ??= option;
  }
  return fallback;
}

export function initialKind(info: MediaInfo): SelectableKind {
  const first = getInfoIndex(info).items[0];
  const recommended = first?.item.options.find((option) => option.recommended);
  return recommended?.kind ?? availableKinds(info)[0] ?? 'video';
}

export function qualityLabels(
  info: MediaInfo,
  kind: SelectableKind,
  selectedIds: ReadonlySet<string>,
): string[] {
  const index = getInfoIndex(info);
  const seen = new Set<string>();
  const labels: string[] = [];
  forEachSelectedItem(index, selectedIds, true, (entry) => {
    const kindIndex = entry.byKind.get(kind);
    if (!kindIndex) return;
    for (const label of kindIndex.labels) {
      if (!seen.has(label)) {
        seen.add(label);
        labels.push(label);
      }
    }
  });
  return labels;
}

export function recommendedLabel(
  info: MediaInfo,
  kind: SelectableKind,
  selectedIds?: ReadonlySet<string>,
): string | undefined {
  const index = getInfoIndex(info);
  let recommended: string | undefined;
  let fallback: string | undefined;
  forEachSelectedItem(index, selectedIds, true, (entry) => {
    const kindIndex = entry.byKind.get(kind);
    if (!kindIndex) return;
    if (kindIndex.recommended) {
      recommended = kindIndex.recommended.label;
      return false;
    }
    fallback ??= kindIndex.first?.label;
    return undefined;
  });
  return recommended ?? fallback;
}

export interface QualityLabelSummary {
  readonly label: string;
  readonly option: DownloadOption;
  readonly sizeBytes?: number;
  readonly approximate: boolean;
}

export function summarizeQualityLabels(
  info: MediaInfo,
  kind: SelectableKind,
  selectedIds?: ReadonlySet<string>,
): QualityLabelSummary[] {
  const index = getInfoIndex(info);
  let resolvedCount = 0;
  let baseTotalBytes = 0;
  let baseUnknownCount = 0;
  let baseApproxCount = 0;

  const stats = new Map<
    string,
    {
      option: DownloadOption;
      deltaBytes: number;
      deltaUnknown: number;
      deltaApprox: number;
    }
  >();

  forEachSelectedItem(index, selectedIds, true, (entry) => {
    const kindIndex = entry.byKind.get(kind);
    const fallback = kindIndex?.recommended ?? kindIndex?.first ?? entry.defaultAny;
    if (!fallback) return;

    resolvedCount += 1;
    const fallbackBytes = fallback.filesizeBytes ?? 0;
    const fallbackUnknown = fallback.filesizeBytes === undefined ? 1 : 0;
    const fallbackApprox = fallback.filesizeIsApproximate ? 1 : 0;

    baseTotalBytes += fallbackBytes;
    baseUnknownCount += fallbackUnknown;
    baseApproxCount += fallbackApprox;

    if (!kindIndex) return;
    for (const label of kindIndex.labels) {
      const opt = kindIndex.byLabel.get(label);
      if (!opt) continue;
      const optBytes = opt.filesizeBytes ?? 0;
      const optUnknown = opt.filesizeBytes === undefined ? 1 : 0;
      const optApprox = opt.filesizeIsApproximate ? 1 : 0;

      const existing = stats.get(label);
      if (existing) {
        existing.deltaBytes += optBytes - fallbackBytes;
        existing.deltaUnknown += optUnknown - fallbackUnknown;
        existing.deltaApprox += optApprox - fallbackApprox;
      } else {
        stats.set(label, {
          option: opt,
          deltaBytes: optBytes - fallbackBytes,
          deltaUnknown: optUnknown - fallbackUnknown,
          deltaApprox: optApprox - fallbackApprox,
        });
      }
    }
  });

  const summaries: QualityLabelSummary[] = [];
  for (const [label, entry] of stats) {
    const unknownCount = baseUnknownCount + entry.deltaUnknown;
    const approximate = baseApproxCount + entry.deltaApprox > 0;
    summaries.push({
      label,
      option: entry.option,
      ...(unknownCount === 0 && resolvedCount > 0
        ? { sizeBytes: baseTotalBytes + entry.deltaBytes }
        : {}),
      approximate,
    });
  }
  return summaries;
}

export interface ResolvedSelection {
  readonly optionIds: string[];
  readonly totalBytes?: number;
  readonly anyApproximate: boolean;
  readonly fileCount: number;
}

export function resolveSelection(
  info: MediaInfo,
  selectedIds: ReadonlySet<string>,
  kind: SelectableKind | undefined,
  label: string | undefined,
): ResolvedSelection {
  if (selectedIds.size === 0) {
    return { optionIds: [], anyApproximate: false, fileCount: 0 };
  }

  const index = getInfoIndex(info);
  const optionIds: string[] = [];
  const seenOptionIds = new Set<string>();
  let totalBytes = 0;
  let everySizeKnown = true;
  let anyApproximate = false;

  forEachSelectedItem(index, selectedIds, false, (entry) => {
    const option = resolveIndexedOption(entry, kind, label);
    if (!option || seenOptionIds.has(option.id)) return;
    seenOptionIds.add(option.id);
    optionIds.push(option.id);
    if (option.filesizeBytes === undefined) everySizeKnown = false;
    else totalBytes += option.filesizeBytes;
    if (option.filesizeIsApproximate) anyApproximate = true;
  });

  return {
    optionIds,
    ...(everySizeKnown && optionIds.length ? { totalBytes } : {}),
    anyApproximate,
    fileCount: optionIds.length,
  };
}

export function filterMediaItems(items: readonly MediaItem[], query: string): MediaItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) => {
    const indexStr = String(item.index);
    const kindStr = KIND_LABELS[item.kind === 'unknown' ? 'video' : item.kind].toLowerCase();
    const titleStr = (item.title ?? '').toLowerCase();
    return (
      indexStr.includes(normalized) || titleStr.includes(normalized) || kindStr.includes(normalized)
    );
  });
}

export function selectItemsUpToMax(
  itemsToSelect: readonly MediaItem[],
  maxItems?: number,
  baseSelected?: ReadonlySet<string>,
): Set<string> {
  const limit =
    maxItems !== undefined && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : Number.POSITIVE_INFINITY;
  const next = new Set<string>(baseSelected);
  for (const item of itemsToSelect) {
    if (next.size >= limit) break;
    next.add(item.id);
  }
  return next;
}

export function selectItemRange(
  items: readonly MediaItem[],
  fromIndex: number,
  toIndex: number,
  maxItems?: number,
): Set<string> {
  if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex)) {
    return new Set();
  }
  const start = Math.min(Math.floor(fromIndex), Math.floor(toIndex));
  const end = Math.max(Math.floor(fromIndex), Math.floor(toIndex));
  const inRange = items.filter((item) => item.index >= start && item.index <= end);
  return selectItemsUpToMax(inRange, maxItems);
}
