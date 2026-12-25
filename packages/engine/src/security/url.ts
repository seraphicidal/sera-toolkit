import { seraError } from '../errors.js';
import { isIpLiteral, isPublicAddress } from './ip.js';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const ALLOWED_PORTS = new Set(['', '80', '443']);

function hasForbiddenUrlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
    if (code >= 0x200b && code <= 0x200f) return true;
    if (code >= 0x202a && code <= 0x202e) return true;
    if (code >= 0x2066 && code <= 0x2069) return true;
    if (code === 0x3000 || code === 0xfeff) return true;
  }
  return false;
}

const UNIVERSAL_TRACKING_PARAMS = [
  /^utm_/i,
  /^fbclid$/i,
  /^gclid$/i,
  /^dclid$/i,
  /^msclkid$/i,
  /^mc_[ce]id$/i,
  /^igshid$/i,
  /^igsh$/i,
  /^__twitter_impression$/i,
  /^spm_id_from$/i,
  /^ref_src$/i,
  /^ref_url$/i,
];

const SOCIAL_TRACKING_PARAMS = [
  /^si$/i,
  /^feature$/i,
  /^s$/i,
  /^t$/i,
  /^_r$/i,
  /^_t$/i,
  /^share_(app_)?id$/i,
  /^is_from_webapp$/i,
  /^sender_device$/i,
  /^web_id$/i,
];

const KNOWN_SOCIAL_DOMAINS = [
  'x.com',
  'twitter.com',
  't.co',
  'vxtwitter.com',
  'fxtwitter.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'instagram.com',
  'reddit.com',
];

const PRESERVE_PARAMS = new Set(['v', 'list', 'index', 'id', 'p', 'story_fbid', 'set']);

export interface ParsedUrl {
  readonly url: URL;
  readonly host: string;
  readonly rawHost: string;
}

export interface ParseUrlOptions {
  readonly allowPrivateAddresses?: boolean;
}

export function parseUserUrl(input: string, options: ParseUrlOptions = {}): ParsedUrl {
  const trimmed = input.trim();
  if (!trimmed) throw seraError('INVALID_URL', { message: 'Enter a link.' });

  if (hasForbiddenUrlChar(trimmed)) {
    throw seraError('INVALID_URL', { detail: 'control character or space in url' });
  }

  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw seraError('INVALID_URL');
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw seraError('INVALID_URL', {
      message: 'Only http and https links are supported.',
      detail: `protocol ${url.protocol}`,
    });
  }
  if (url.username || url.password) {
    throw seraError('INVALID_URL', {
      message: 'Links with embedded credentials are not accepted.',
    });
  }
  if (!options.allowPrivateAddresses && !ALLOWED_PORTS.has(url.port)) {
    throw seraError('BLOCKED_ADDRESS', { detail: `port ${url.port}` });
  }

  const rawHost = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!rawHost) throw seraError('INVALID_URL');
  url.hostname = rawHost;

  if (!options.allowPrivateAddresses && isIpLiteral(rawHost)) {
    const bare = rawHost.startsWith('[') ? rawHost.slice(1, -1) : rawHost;
    if (!isPublicAddress(bare)) throw seraError('BLOCKED_ADDRESS');
  }

  const cleanHost = stripWww(rawHost);
  if (cleanHost !== 'mega.nz' && cleanHost !== 'mega.co.nz') {
    url.hash = '';
  }
  return { url, host: cleanHost, rawHost };
}

export function stripWww(host: string): string {
  const clean = host.startsWith('www.') ? host.slice(4) : host;
  return clean.replace(/\.+$/, '');
}

export function decodeUnreservedPathname(pathname: string): string {
  return pathname.replace(/%([0-9A-Fa-f]{2})/g, (match, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2d ||
      code === 0x2e ||
      code === 0x5f ||
      code === 0x7e
    ) {
      return String.fromCharCode(code);
    }
    return match;
  });
}

export function normalizeUrl(url: URL): URL {
  const out = new URL(url.toString());
  out.hostname = out.hostname.toLowerCase().replace(/\.+$/, '');
  const cleanHost = stripWww(out.hostname);
  if (cleanHost !== 'mega.nz' && cleanHost !== 'mega.co.nz') {
    out.hash = '';
  }

  const isSocial = hostMatchesAny(out.hostname, KNOWN_SOCIAL_DOMAINS);
  const params = [...out.searchParams.entries()].filter(([key]) => {
    if (PRESERVE_PARAMS.has(key.toLowerCase())) return true;
    if (UNIVERSAL_TRACKING_PARAMS.some((re) => re.test(key))) return false;
    if (isSocial && SOCIAL_TRACKING_PARAMS.some((re) => re.test(key))) return false;
    return true;
  });
  out.search = '';
  for (const [key, value] of params.sort(([a], [b]) => a.localeCompare(b))) {
    out.searchParams.append(key, value);
  }

  out.pathname = decodeUnreservedPathname(out.pathname);
  if (out.pathname.length > 1 && out.pathname.endsWith('/')) {
    out.pathname = out.pathname.replace(/\/+$/, '');
  }
  return out;
}

export function hostMatches(host: string, domain: string): boolean {
  const h = stripWww(host.toLowerCase());
  const d = stripWww(domain.toLowerCase());
  return Boolean(d) && (h === d || h.endsWith(`.${d}`));
}

export function hostMatchesAny(host: string, domains: Iterable<string>): boolean {
  for (const d of domains) {
    if (hostMatches(host, d)) return true;
  }
  return false;
}

export const MEDIA_EXTENSIONS = new Set([
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'avi',
  'flv',
  'ts',
  'm3u8',
  'mpd',
  'mp3',
  'm4a',
  'aac',
  'opus',
  'ogg',
  'oga',
  'wav',
  'flac',
  'wma',
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'bmp',
  'tif',
  'tiff',
  'heic',
  'pdf',
  'iso',
  'zip',
  'tar',
  '7z',
  'epub',
]);

export function urlExtension(url: URL): string | undefined {
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {}
  const match = /\.([a-z0-9]{1,5})$/i.exec(pathname);
  return match?.[1]?.toLowerCase();
}

export interface ProviderUrlValidationOptions {
  readonly allowPrivateAddresses?: boolean;
  readonly blockedHosts?: readonly string[];
  readonly allowUrl?: (url: string | URL) => URL;
}

export function validateProviderUrl(
  raw: unknown,
  options: ProviderUrlValidationOptions = {},
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || hasForbiddenUrlChar(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!options.allowPrivateAddresses && !ALLOWED_PORTS.has(parsed.port)) return undefined;
  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!rawHost) return undefined;
  if (!options.allowPrivateAddresses && isIpLiteral(rawHost)) {
    const bare = rawHost.startsWith('[') ? rawHost.slice(1, -1) : rawHost;
    if (!isPublicAddress(bare)) return undefined;
  }
  const cleanHost = stripWww(rawHost);
  if (options.blockedHosts?.length && hostMatchesAny(cleanHost, options.blockedHosts)) {
    return undefined;
  }
  if (options.allowUrl) {
    try {
      return options.allowUrl(parsed).toString();
    } catch {
      return undefined;
    }
  }
  return parsed.toString();
}

export function scrubCredentials(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(
      /([?&](?:token|access_token|auth|key|apikey|api_key|sig|signature|password)=)[^&\s]+/gi,
      '$1[redacted]',
    );
}
