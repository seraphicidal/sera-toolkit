import { isIpLiteral, isPublicAddress, unwrapIpv4Mapped } from '../security/ip.js';

export interface GeoHint {
  readonly city?: string;
  readonly region?: string;
  readonly countryCode?: string;
  readonly trusted?: boolean;
}

export interface GeoPlace {
  readonly place: string;
  readonly countryCode?: string;
}

export type GeoLookupFn = (ip: string, signal: AbortSignal) => Promise<GeoPlace | undefined>;

export interface GeoIpResolverOptions {
  readonly enabled?: boolean;
  readonly successTtlMs?: number;
  readonly failureTtlMs?: number;
  readonly timeoutMs?: number;
  readonly maxEntries?: number;
  readonly lookup?: GeoLookupFn;
}

interface CacheEntry {
  readonly value: GeoPlace | undefined;
  readonly expiresAt: number;
}

const DEFAULT_SUCCESS_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 2_500;
const DEFAULT_MAX_ENTRIES = 512;
const MAX_GEO_BODY_BYTES = 32 * 1024;
const COUNTRY_CODE_PATTERN = /^[A-Z]{2}$/;
const IGNORED_COUNTRY_CODES = new Set(['XX', 'T1', 'ZZ']);
const REGION_DETAIL_COUNTRIES = new Set(['US', 'CA', 'AU', 'BR', 'IN', 'RU']);

let regionDisplayNames: Intl.DisplayNames | undefined;

function countryNameFor(code: string): string | undefined {
  try {
    regionDisplayNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
    const resolved = regionDisplayNames.of(code);
    if (!resolved || resolved.toUpperCase() === code) return undefined;
    return resolved;
  } catch {
    return undefined;
  }
}

export function cleanClientIp(raw: string): string {
  let address = raw.trim();
  if (!address) return '';
  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1);
  }
  const zoneIndex = address.indexOf('%');
  if (zoneIndex !== -1) {
    address = address.slice(0, zoneIndex);
  }
  const unwrapped = unwrapIpv4Mapped(address) ?? address;
  return unwrapped.trim().slice(0, 64);
}

export function normalizeCountryCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const code = raw.trim().toUpperCase();
  if (!COUNTRY_CODE_PATTERN.test(code) || IGNORED_COUNTRY_CODES.has(code)) return undefined;
  return code;
}

function cleanTextPart(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned || cleaned.toLowerCase() === 'unknown' || cleaned.toLowerCase() === 'none') {
    return undefined;
  }
  return cleaned.slice(0, 80);
}

export function formatGeoPlace(parts: {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly countryCode?: string;
}): GeoPlace | undefined {
  const city = cleanTextPart(parts.city);
  const region = cleanTextPart(parts.region);
  const countryCode = normalizeCountryCode(parts.countryCode);
  const country =
    cleanTextPart(parts.country) ?? (countryCode ? countryNameFor(countryCode) : undefined);

  const segments: string[] = [];
  if (city) segments.push(city);
  if (region) {
    const regionLower = region.toLowerCase();
    const cityLower = city?.toLowerCase() ?? '';
    const countryLower = country?.toLowerCase() ?? '';
    const overlapsCity =
      Boolean(cityLower) && (regionLower.includes(cityLower) || cityLower.includes(regionLower));
    const matchesCountry = Boolean(countryLower) && regionLower === countryLower;
    const includeRegion =
      !city || (Boolean(countryCode && REGION_DETAIL_COUNTRIES.has(countryCode)) && !overlapsCity);
    if (includeRegion && !matchesCountry && !overlapsCity) {
      segments.push(region);
    }
  }
  if (country) {
    const countryLower = country.toLowerCase();
    if (!segments.some((segment) => segment.toLowerCase() === countryLower)) {
      segments.push(country);
    }
  } else if (countryCode && !segments.length) {
    segments.push(countryCode);
  }

  if (!segments.length) return undefined;
  const place = segments.join(', ').slice(0, 160);
  return {
    place,
    ...(countryCode ? { countryCode } : {}),
  };
}

async function readSmallJson(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step: { readonly done: boolean; readonly value?: unknown } = await reader.read();
      if (step.done) break;
      if (!(step.value instanceof Uint8Array)) continue;
      total += step.value.byteLength;
      if (total > MAX_GEO_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(step.value);
    }
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringProp(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

async function lookupIpWhoIs(ip: string, signal: AbortSignal): Promise<GeoPlace | undefined> {
  const response = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  const data = await readSmallJson(response);
  if (!data || data.success === false) return undefined;
  return formatGeoPlace({
    ...(stringProp(data, 'city') ? { city: stringProp(data, 'city')! } : {}),
    ...(stringProp(data, 'region') ? { region: stringProp(data, 'region')! } : {}),
    ...(stringProp(data, 'country') ? { country: stringProp(data, 'country')! } : {}),
    ...(stringProp(data, 'country_code') ? { countryCode: stringProp(data, 'country_code')! } : {}),
  });
}

async function lookupGeoJs(ip: string, signal: AbortSignal): Promise<GeoPlace | undefined> {
  const response = await fetch(`https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  const data = await readSmallJson(response);
  if (!data) return undefined;
  return formatGeoPlace({
    ...(stringProp(data, 'city') ? { city: stringProp(data, 'city')! } : {}),
    ...(stringProp(data, 'region') ? { region: stringProp(data, 'region')! } : {}),
    ...(stringProp(data, 'country') ? { country: stringProp(data, 'country')! } : {}),
    ...(stringProp(data, 'country_code') ? { countryCode: stringProp(data, 'country_code')! } : {}),
  });
}

export async function defaultGeoLookup(
  ip: string,
  signal: AbortSignal,
): Promise<GeoPlace | undefined> {
  try {
    const primary = await lookupIpWhoIs(ip, signal);
    if (primary) return primary;
  } catch {
    if (signal.aborted) return undefined;
  }
  if (signal.aborted) return undefined;
  try {
    return await lookupGeoJs(ip, signal);
  } catch {
    return undefined;
  }
}

export class GeoIpResolver {
  private readonly enabled: boolean;
  private readonly successTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly timeoutMs: number;
  private readonly maxEntries: number;
  private readonly lookupFn: GeoLookupFn;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<GeoPlace | undefined>>();

  constructor(options: GeoIpResolverOptions = {}) {
    this.enabled = options.enabled ?? process.env.NODE_ENV !== 'test';
    this.successTtlMs = options.successTtlMs ?? DEFAULT_SUCCESS_TTL_MS;
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.lookupFn = options.lookup ?? defaultGeoLookup;
  }

  peek(rawIp: string, hint?: GeoHint): GeoPlace | undefined {
    const ip = cleanClientIp(rawIp);
    if (!ip) return undefined;
    if (!isIpLiteral(ip) || !isPublicAddress(ip)) {
      return { place: 'Local Network' };
    }
    const now = Date.now();
    const cached = this.cache.get(ip);
    if (cached && cached.expiresAt > now) {
      if (cached.value) return cached.value;
    } else if (cached) {
      this.cache.delete(ip);
    }
    return hint ? formatGeoPlace(hint) : undefined;
  }

  async resolve(rawIp: string, hint?: GeoHint): Promise<GeoPlace | undefined> {
    const ip = cleanClientIp(rawIp);
    if (!ip) return undefined;
    if (!isIpLiteral(ip) || !isPublicAddress(ip)) {
      return { place: 'Local Network' };
    }

    const hintPlace = hint ? formatGeoPlace(hint) : undefined;
    const hintHasCity = Boolean(cleanTextPart(hint?.city) && hintPlace?.countryCode);
    if (hint?.trusted && hintHasCity && hintPlace) {
      this.putCache(ip, hintPlace, this.successTtlMs);
      return hintPlace;
    }

    const now = Date.now();
    const cached = this.cache.get(ip);
    if (cached && cached.expiresAt > now) {
      return cached.value ?? hintPlace;
    }
    if (cached) {
      this.cache.delete(ip);
    }

    if (hintHasCity && hintPlace) {
      return hintPlace;
    }

    if (!this.enabled) {
      return hintPlace;
    }

    const existing = this.inFlight.get(ip);
    if (existing) {
      const resolved = await existing;
      return resolved ?? hintPlace;
    }

    const pending = (async (): Promise<GeoPlace | undefined> => {
      try {
        const result = await this.lookupFn(ip, AbortSignal.timeout(this.timeoutMs));
        if (result) {
          this.putCache(ip, result, this.successTtlMs);
          return result;
        }
        this.putCache(ip, undefined, this.failureTtlMs);
        return undefined;
      } catch {
        this.putCache(ip, undefined, this.failureTtlMs);
        return undefined;
      } finally {
        this.inFlight.delete(ip);
      }
    })();

    this.inFlight.set(ip, pending);
    const resolved = await pending;
    return resolved ?? hintPlace;
  }

  clear(): void {
    this.cache.clear();
  }

  private putCache(ip: string, value: GeoPlace | undefined, ttlMs: number): void {
    this.cache.delete(ip);
    this.cache.set(ip, { value, expiresAt: Date.now() + ttlMs });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }
}
