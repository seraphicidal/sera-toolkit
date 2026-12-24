import { basename, extname } from 'node:path';
import { sliceUtf16Safe } from './format.js';

const ILLEGAL = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;
const RESERVED_WINDOWS =
  /^(con|prn|aux|nul|com[0-9\u00b2\u00b3\u00b9]|lpt[0-9\u00b2\u00b3\u00b9])$/i;

const DECEPTIVE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const MAX_STEM_LENGTH = 120;

export function sanitizeStem(input: string, fallback = 'media'): string {
  let out = input.normalize('NFC').replace(DECEPTIVE, '').replace(ILLEGAL, ' ');

  out = out.replace(/\s+/g, ' ').trim();
  out = out.replace(/^[.\-\s]+/, '').replace(/[.\s]+$/, '');

  if (out.length > MAX_STEM_LENGTH) {
    out =
      sliceUtf16Safe(out, MAX_STEM_LENGTH)
        .replace(/\s+\S*$/, '')
        .trim() || sliceUtf16Safe(out, MAX_STEM_LENGTH);
  }
  out = out.replace(/[.\-\s]+$/, '').trim();

  const primaryStem = out.split('.')[0] ?? '';
  if (!out || RESERVED_WINDOWS.test(out) || RESERVED_WINDOWS.test(primaryStem)) return fallback;
  return out;
}

export function sanitizeExtension(ext: string, fallback = 'bin'): string {
  const cleaned = ext
    .replace(/^\.+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (!cleaned || cleaned.length > 8) return fallback;
  return cleaned;
}

export function buildFilename(stem: string, ext: string, fallbackStem = 'media'): string {
  return `${sanitizeStem(stem, fallbackStem)}.${sanitizeExtension(ext)}`;
}

function truncateStemTo(stem: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (stem.length <= maxLength) return stem;
  const cut =
    sliceUtf16Safe(stem, maxLength)
      .replace(/\s+\S*$/, '')
      .trim() || sliceUtf16Safe(stem, maxLength);
  return cut.replace(/[.\-\s]+$/, '').trim();
}

export function mediaFilename(parts: {
  author?: string | undefined;
  title?: string | undefined;
  container: string;
  index?: number | undefined;
}): string {
  const author = parts.author ? sanitizeStem(parts.author, '') : '';
  const title = parts.title ? sanitizeStem(parts.title, '') : '';
  let stem = [author, title].filter(Boolean).join(' - ');
  if (parts.index !== undefined && parts.index > 0) {
    const suffix = ` (${parts.index})`;
    const base = truncateStemTo(stem, MAX_STEM_LENGTH - suffix.length);
    stem = base ? `${base}${suffix}` : `media${suffix}`;
  }
  return buildFilename(stem, String(parts.container));
}

export function dedupeFilename(name: string, taken: Set<string>): string {
  const key = name.toLowerCase();
  if (!taken.has(key)) {
    taken.add(key);
    return name;
  }
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = ` (${n})`;
    const base = truncateStemTo(stem, MAX_STEM_LENGTH - suffix.length) || 'media';
    const candidate = `${base}${suffix}${ext}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
  const suffix = ` (${Date.now()})`;
  const base = truncateStemTo(stem, MAX_STEM_LENGTH - suffix.length) || 'media';
  const unique = `${base}${suffix}${ext}`;
  taken.add(unique.toLowerCase());
  return unique;
}

export function assertSafeFilename(name: string): string {
  if (
    !name ||
    name.length > 255 ||
    name.includes('\u0000') ||
    name.includes('/') ||
    name.includes('\\') ||
    name === '.' ||
    name === '..' ||
    /^[a-zA-Z]:/.test(name) ||
    basename(name) !== name
  ) {
    throw new Error(`unsafe filename: ${JSON.stringify(name.slice(0, 64))}`);
  }
  return name;
}

function toWellFormedString(value: string): string {
  return value.replace(
    /(?<![\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?![\udc00-\udfff])/g,
    '\ufffd',
  );
}

export function contentDispositionValue(filename: string): string {
  const safe = toWellFormedString(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
