import type { ImportRequest } from '@sera/contracts/types';

export const FRAGMENT_VERSION = '2';

const MAX_IMPORT_FRAGMENT_LENGTH = 65_536;

const IMPORT_MEDIA_HOSTS = ['cdninstagram.com', 'fbcdn.net'];

function onInstagramHost(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return host === 'instagram.com' || host === 'www.instagram.com';
}

function looksLikeImport(value: unknown): value is ImportRequest {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    onInstagramHost(record.url) &&
    typeof record.node === 'object' &&
    record.node !== null &&
    !Array.isArray(record.node)
  );
}

function onInstagramCdn(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  return IMPORT_MEDIA_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function mediaUrlsOf(node: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object') return;
    if (depth > 2) {
      out.push('invalid://nested-too-deep');
      return;
    }
    const isRecord = (item: unknown): item is Record<string, unknown> =>
      typeof item === 'object' && item !== null && !Array.isArray(item);
    const slide = value as {
      image_versions2?: { candidates?: unknown };
      video_versions?: unknown;
      carousel_media?: unknown;
    };
    const candidates =
      isRecord(slide.image_versions2) && Array.isArray(slide.image_versions2.candidates)
        ? slide.image_versions2.candidates
        : [];
    for (const candidate of candidates) {
      const url = isRecord(candidate) ? candidate.url : undefined;
      if (typeof url === 'string') out.push(url);
    }
    const videos = Array.isArray(slide.video_versions) ? slide.video_versions : [];
    for (const version of videos) {
      const url = isRecord(version) ? version.url : undefined;
      if (typeof url === 'string') out.push(url);
    }
    const carousel = Array.isArray(slide.carousel_media) ? slide.carousel_media : [];
    for (const child of carousel) walk(child, depth + 1);
  };
  walk(node, 0);
  return out;
}

type ImportFragment =
  | { readonly ok: true; readonly request: ImportRequest }
  | { readonly ok: false; readonly reason: 'off-cdn' | 'too-large' };

const IMPORT_FRAGMENT_PATTERN = /[#&](?:v|p)=/;

function stripWindowHash(target: Window): void {
  try {
    target.history.replaceState(null, '', target.location.pathname + target.location.search);
  } catch {
    return;
  }
}

export function readImportFragment(target: Window): ImportFragment | undefined {
  const hash = target.location.hash;
  if (!IMPORT_FRAGMENT_PATTERN.test(hash)) return undefined;

  stripWindowHash(target);

  if (!new RegExp(`[#&]v=${FRAGMENT_VERSION}(?:&|$)`).test(hash)) return undefined;
  const tooLong = hash.length > MAX_IMPORT_FRAGMENT_LENGTH;
  const encoded = tooLong ? undefined : /[#&]p=([^&]*)/.exec(hash)?.[1];

  if (tooLong) return { ok: false, reason: 'too-large' };
  if (!encoded) return undefined;

  let request: unknown;
  try {
    request = JSON.parse(decodeURIComponent(encoded));
  } catch {
    return undefined;
  }
  if (!looksLikeImport(request)) return undefined;

  const urls = mediaUrlsOf(request.node);
  if (urls.some((url) => !onInstagramCdn(url))) return { ok: false, reason: 'off-cdn' };
  return { ok: true, request };
}
