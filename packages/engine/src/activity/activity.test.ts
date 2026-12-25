import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logging.js';
import { cleanClientIp, formatGeoPlace, GeoIpResolver, normalizeCountryCode } from './geoip.js';
import { MemoryTaskActivityStore, RedisTaskActivityStore, type ActivityRedis } from './tracker.js';

describe('GeoIpResolver', () => {
  it('cleans bracketed, zoned, and IPv4-mapped addresses', () => {
    expect(cleanClientIp('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(cleanClientIp('[2001:db8::1%eth0]')).toBe('2001:db8::1');
    expect(normalizeCountryCode('sk')).toBe('SK');
    expect(normalizeCountryCode('XX')).toBeUndefined();
    expect(normalizeCountryCode('T1')).toBeUndefined();
  });

  it('formats places concisely without redundant region repetition', () => {
    expect(
      formatGeoPlace({
        city: 'Bratislava',
        region: 'Bratislava Region',
        country: 'Slovakia',
        countryCode: 'SK',
      }),
    ).toEqual({ place: 'Bratislava, Slovakia', countryCode: 'SK' });

    expect(
      formatGeoPlace({
        city: 'Austin',
        region: 'Texas',
        country: 'United States',
        countryCode: 'US',
      }),
    ).toEqual({ place: 'Austin, Texas, United States', countryCode: 'US' });

    expect(formatGeoPlace({ countryCode: 'DE' })).toEqual({
      place: 'Germany',
      countryCode: 'DE',
    });
  });

  it('returns Local Network for loopback and private IPs without calling lookup', async () => {
    const lookup = vi.fn();
    const resolver = new GeoIpResolver({ enabled: true, lookup });

    expect(resolver.peek('127.0.0.1')).toEqual({ place: 'Local Network' });
    expect(await resolver.resolve('192.168.1.44')).toEqual({ place: 'Local Network' });
    expect(await resolver.resolve('::1')).toEqual({ place: 'Local Network' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('uses city+country proxy hints directly and caches remote lookups', async () => {
    const lookup = vi.fn(async (ip: string) => ({
      place: ip === '8.8.8.8' ? 'Prague, Czechia' : 'Vienna, Austria',
      countryCode: ip === '8.8.8.8' ? 'CZ' : 'AT',
    }));
    const resolver = new GeoIpResolver({ enabled: true, lookup });

    const fromHint = await resolver.resolve('1.1.1.1', {
      city: 'Bratislava',
      countryCode: 'SK',
    });
    expect(fromHint).toEqual({ place: 'Bratislava, Slovakia', countryCode: 'SK' });
    expect(lookup).not.toHaveBeenCalled();

    const [a, b] = await Promise.all([resolver.resolve('8.8.8.8'), resolver.resolve('8.8.8.8')]);
    expect(a).toEqual({ place: 'Prague, Czechia', countryCode: 'CZ' });
    expect(b).toEqual({ place: 'Prague, Czechia', countryCode: 'CZ' });
    expect(lookup).toHaveBeenCalledTimes(1);

    expect(resolver.peek('8.8.8.8')).toEqual({ place: 'Prague, Czechia', countryCode: 'CZ' });
  });

  it('falls back to country-only hint when external lookup fails and negative-caches failures', async () => {
    const lookup = vi.fn(async () => undefined);
    const resolver = new GeoIpResolver({ enabled: true, lookup, failureTtlMs: 60_000 });

    const first = await resolver.resolve('9.9.9.9', { countryCode: 'PL' });
    expect(first).toEqual({ place: 'Poland', countryCode: 'PL' });
    expect(lookup).toHaveBeenCalledTimes(1);

    const second = await resolver.resolve('9.9.9.9', { countryCode: 'PL' });
    expect(second).toEqual({ place: 'Poland', countryCode: 'PL' });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('never writes untrusted geo hints into the shared cache and caches only trusted hints', async () => {
    const lookup = vi.fn(async (ip: string) => ({
      place: ip === '1.1.1.1' ? 'Vienna, Austria' : 'Prague, Czechia',
      countryCode: ip === '1.1.1.1' ? 'AT' : 'CZ',
    }));
    const resolver = new GeoIpResolver({ enabled: true, lookup });

    const spoofed = await resolver.resolve('1.1.1.1', {
      city: 'Spoofville',
      countryCode: 'AQ',
    });
    expect(spoofed).toEqual({ place: 'Spoofville, Antarctica', countryCode: 'AQ' });
    expect(resolver.peek('1.1.1.1')).toBeUndefined();

    const real = await resolver.resolve('1.1.1.1');
    expect(real).toEqual({ place: 'Vienna, Austria', countryCode: 'AT' });
    expect(lookup).toHaveBeenCalledTimes(1);

    const afterCached = await resolver.resolve('1.1.1.1', {
      city: 'PoisonCity',
      countryCode: 'AQ',
    });
    expect(afterCached).toEqual({ place: 'Vienna, Austria', countryCode: 'AT' });
    expect(resolver.peek('1.1.1.1')).toEqual({ place: 'Vienna, Austria', countryCode: 'AT' });

    const trusted = await resolver.resolve('8.8.8.8', {
      city: 'Bratislava',
      countryCode: 'SK',
      trusted: true,
    });
    expect(trusted).toEqual({ place: 'Bratislava, Slovakia', countryCode: 'SK' });
    expect(resolver.peek('8.8.8.8')).toEqual({ place: 'Bratislava, Slovakia', countryCode: 'SK' });
    expect(await resolver.resolve('8.8.8.8')).toEqual({
      place: 'Bratislava, Slovakia',
      countryCode: 'SK',
    });
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe('MemoryTaskActivityStore', () => {
  it('records, patches, protects terminal status, trims, and persists to disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-activity-store-'));
    const filePath = join(dir, 'task-activity.json');
    try {
      const store = new MemoryTaskActivityStore({ maxEntries: 2, filePath });
      await store.record({
        id: 't1',
        kind: 'resolve',
        status: 'running',
        provider: 'youtube',
        ip: '198.51.100.1',
        createdAt: 1000,
        updatedAt: 1000,
      });
      await store.patch('t1', {
        status: 'succeeded',
        handledBy: 'android-node',
        durationMs: 420,
        updatedAt: 1420,
      });
      await store.patch('t1', {
        status: 'running',
        place: 'Bratislava, Slovakia',
        countryCode: 'SK',
        updatedAt: 1500,
      });
      await store.record({
        id: 't2',
        kind: 'job',
        status: 'failed',
        provider: 'instagram',
        ip: '198.51.100.2',
        errorCode: 'SOURCE_BLOCKED',
        errorMessage: 'Blocked',
        createdAt: 2000,
        updatedAt: 2100,
      });
      await store.record({
        id: 't3',
        kind: 'resolve',
        status: 'succeeded',
        provider: 'tiktok',
        ip: '198.51.100.3',
        createdAt: 3000,
        updatedAt: 3100,
      });

      const list = await store.list();
      expect(list.map((entry) => entry.id)).toEqual(['t3', 't2']);
      await store.close();

      const reloaded = new MemoryTaskActivityStore({ maxEntries: 2, filePath });
      await reloaded.load();
      expect((await reloaded.list()).map((entry) => entry.id)).toEqual(['t3', 't2']);
      await reloaded.clear();
      expect(await reloaded.list()).toEqual([]);
      await reloaded.close();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('RedisTaskActivityStore', () => {
  function createFakeActivityRedis() {
    const hash = new Map<string, string>();
    const zset = new Map<string, number>();
    let evalCalls = 0;
    let hgetCalls = 0;

    const redis: ActivityRedis = {
      async eval(script, numkeys, ...args) {
        evalCalls += 1;
        expect(numkeys).toBe(2);
        const entriesKey = String(args[0]);
        const orderKey = String(args[1]);
        expect(entriesKey).toBe('sera:activity:entries');
        expect(orderKey).toBe('sera:activity:order');
        expect(script).not.toMatch(/^\s*--/m);
        const id = String(args[2]);
        const payload = JSON.parse(String(args[3])) as Record<string, unknown>;
        if (script.includes("redis.call('zadd'")) {
          const maxEntries = Number(args[5]);
          const existingRaw = hash.get(id);
          let merged: Record<string, unknown> = { ...payload };
          if (existingRaw) {
            const existing = JSON.parse(existingRaw) as Record<string, unknown>;
            if (Object.keys(existing).length > 0 && existing.id !== undefined) {
              const existingTerminal =
                existing.status === 'succeeded' ||
                existing.status === 'failed' ||
                existing.status === 'cancelled';
              const nextStatus =
                typeof payload.status === 'string' &&
                !(existingTerminal && payload.status === 'running')
                  ? payload.status
                  : existing.status;
              merged = {
                ...existing,
                ...payload,
                id,
                createdAt:
                  typeof existing.createdAt === 'number' ? existing.createdAt : payload.createdAt,
                status: nextStatus,
                updatedAt: Math.max(
                  Number(existing.updatedAt ?? 0),
                  Number(payload.updatedAt ?? 0),
                ),
              };
            }
          }
          const encoded = JSON.stringify(merged);
          hash.set(id, encoded);
          zset.set(id, Number(merged.createdAt ?? 0));
          if (zset.size > maxEntries) {
            const sorted = [...zset.entries()]
              .sort((a, b) => a[1] - b[1])
              .map(([entryId]) => entryId);
            for (const staleId of sorted.slice(0, zset.size - maxEntries)) {
              zset.delete(staleId);
              hash.delete(staleId);
            }
          }
          return encoded;
        }
        const existingRaw = hash.get(id);
        if (!existingRaw) return null;
        const existing = JSON.parse(existingRaw) as Record<string, unknown>;
        if (!Object.keys(existing).length || existing.id === undefined) return null;
        const existingTerminal =
          existing.status === 'succeeded' ||
          existing.status === 'failed' ||
          existing.status === 'cancelled';
        const nextStatus =
          typeof payload.status === 'string' && !(existingTerminal && payload.status === 'running')
            ? payload.status
            : existing.status;
        const updated: Record<string, unknown> = {
          ...existing,
          ...payload,
          id: existing.id,
          createdAt: existing.createdAt,
          status: nextStatus,
          updatedAt: Math.max(Number(existing.updatedAt ?? 0), Number(args[5] ?? 0)),
        };
        const encoded = JSON.stringify(updated);
        hash.set(id, encoded);
        return encoded;
      },
      async hset(_key, field, value) {
        hash.set(field, value);
        return 1;
      },
      async hget(_key, field) {
        hgetCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return hash.get(field) ?? null;
      },
      async hmget(_key, ...fields) {
        return fields.map((field) => hash.get(field) ?? null);
      },
      async hdel(_key, ...fields) {
        let deleted = 0;
        for (const field of fields) {
          if (hash.delete(field)) deleted += 1;
        }
        return deleted;
      },
      async zadd(_key, score, member) {
        zset.set(member, score);
        return 1;
      },
      async zcard() {
        return zset.size;
      },
      async zrange(_key, start, stop) {
        const sorted = [...zset.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
        return sorted.slice(start, stop + 1);
      },
      async zrevrange(_key, start, stop) {
        const sorted = [...zset.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
        return sorted.slice(start, stop + 1);
      },
      async zrem(_key, ...members) {
        let deleted = 0;
        for (const member of members) {
          if (zset.delete(member)) deleted += 1;
        }
        return deleted;
      },
      async expire() {
        return 1;
      },
      async del() {
        hash.clear();
        zset.clear();
        return 2;
      },
      async quit() {
        return 'OK';
      },
    };

    return {
      redis,
      hash,
      zset,
      get evalCalls() {
        return evalCalls;
      },
      get hgetCalls() {
        return hgetCalls;
      },
    };
  }

  it('stores, patches, trims, lists, and clears entries via Redis', async () => {
    const fake = createFakeActivityRedis();
    const store = new RedisTaskActivityStore(fake.redis, silentLogger(), 2);
    await store.record({
      id: 'a1',
      kind: 'resolve',
      status: 'running',
      provider: 'youtube',
      ip: '198.51.100.1',
      createdAt: 100,
      updatedAt: 100,
    });
    await store.patch('a1', {
      status: 'succeeded',
      place: 'Vienna, Austria',
      countryCode: 'AT',
      handledBy: 'pc-node',
      durationMs: 250,
    });
    await store.record({
      id: 'a2',
      kind: 'job',
      status: 'failed',
      provider: 'reddit',
      ip: '198.51.100.2',
      errorCode: 'TIMEOUT',
      createdAt: 200,
      updatedAt: 250,
    });
    await store.record({
      id: 'a3',
      kind: 'resolve',
      status: 'succeeded',
      provider: 'tiktok',
      ip: '198.51.100.3',
      createdAt: 300,
      updatedAt: 310,
    });

    const entries = await store.list();
    expect(entries.map((entry) => entry.id)).toEqual(['a3', 'a2']);
    expect(fake.hash.has('a1')).toBe(false);

    await store.clear();
    expect(await store.list()).toEqual([]);
    await store.close();
  });

  it('merges concurrent status and geo patches atomically without losing terminal state', async () => {
    const fake = createFakeActivityRedis();
    const store = new RedisTaskActivityStore(fake.redis, silentLogger(), 2);
    await store.record({
      id: 'race1',
      kind: 'job',
      status: 'running',
      provider: 'youtube',
      ip: '198.51.100.1',
      createdAt: 1000,
      updatedAt: 1000,
    });

    await Promise.all([
      store.patch('race1', {
        status: 'succeeded',
        handledBy: 'pc-node',
        durationMs: 250,
        updatedAt: 1250,
      }),
      store.patch('race1', {
        place: 'Vienna, Austria',
        countryCode: 'AT',
        updatedAt: 1200,
      }),
    ]);

    await store.patch('race1', { status: 'running', updatedAt: 1300 });
    await store.patch('race1', {});

    const [entry] = await store.list();
    expect(fake.evalCalls).toBe(5);
    expect(fake.hgetCalls).toBe(0);
    expect(entry).toMatchObject({
      id: 'race1',
      status: 'succeeded',
      handledBy: 'pc-node',
      durationMs: 250,
      place: 'Vienna, Austria',
      countryCode: 'AT',
    });
    await store.close();
  });
});
