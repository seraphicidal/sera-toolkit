import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { lookup as dnsLookupPromise } from 'node:dns/promises';

const DEFAULT_DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX_ENTRIES = 512;

interface DnsCacheEntry {
  readonly addresses: readonly LookupAddress[];
  readonly expiresAt: number;
}

const sharedDnsCache = new Map<string, DnsCacheEntry>();

export function orderIpv4First(addresses: readonly LookupAddress[]): readonly LookupAddress[] {
  if (addresses.length <= 1) return addresses;
  const v4: LookupAddress[] = [];
  const other: LookupAddress[] = [];
  for (const entry of addresses) {
    if (entry.family === 4) v4.push(entry);
    else other.push(entry);
  }
  return v4.length > 0 && other.length > 0 ? [...v4, ...other] : addresses;
}

export function getCachedDnsAddresses(hostname: string): readonly LookupAddress[] | undefined {
  const key = hostname.toLowerCase().replace(/\.+$/, '');
  const cached = sharedDnsCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    sharedDnsCache.delete(key);
    return undefined;
  }
  sharedDnsCache.delete(key);
  sharedDnsCache.set(key, cached);
  return cached.addresses;
}

export function setCachedDnsAddresses(
  hostname: string,
  addresses: readonly LookupAddress[],
  ttlMs = DEFAULT_DNS_CACHE_TTL_MS,
): readonly LookupAddress[] {
  const ordered = orderIpv4First(addresses);
  if (ttlMs <= 0 || ordered.length === 0) return ordered;
  const key = hostname.toLowerCase().replace(/\.+$/, '');
  if (sharedDnsCache.size >= DNS_CACHE_MAX_ENTRIES && !sharedDnsCache.has(key)) {
    const oldest = sharedDnsCache.keys().next().value;
    if (oldest !== undefined) sharedDnsCache.delete(oldest);
  }
  sharedDnsCache.set(key, { addresses: ordered, expiresAt: Date.now() + ttlMs });
  return ordered;
}

export async function resolveCachedDns(
  hostname: string,
  ttlMs = DEFAULT_DNS_CACHE_TTL_MS,
): Promise<readonly LookupAddress[]> {
  const cached = getCachedDnsAddresses(hostname);
  if (cached) return cached;
  const raw = await dnsLookupPromise(hostname, { all: true, verbatim: true });
  return setCachedDnsAddresses(hostname, raw, ttlMs);
}

export function lookupCachedDnsCallback(
  hostname: string,
  options: { family?: number | undefined; all?: boolean | undefined; hints?: number | undefined },
  callback: (err: NodeJS.ErrnoException | null, addresses: readonly LookupAddress[]) => void,
  ttlMs = DEFAULT_DNS_CACHE_TTL_MS,
): void {
  const cached = getCachedDnsAddresses(hostname);
  if (cached) {
    const filtered =
      options.family === 4 || options.family === 6
        ? cached.filter((entry) => entry.family === options.family)
        : cached;
    if (filtered.length > 0) {
      callback(null, filtered);
      return;
    }
  }
  dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    if (err) {
      callback(err, []);
      return;
    }
    const ordered =
      options.family === 4 || options.family === 6
        ? orderIpv4First(addresses)
        : setCachedDnsAddresses(hostname, addresses, ttlMs);
    callback(null, ordered);
  });
}

export function clearSharedDnsCache(): void {
  sharedDnsCache.clear();
}
