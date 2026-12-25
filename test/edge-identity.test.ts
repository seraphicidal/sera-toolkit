import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { TaskActivityResponse } from '@sera/contracts/types';
import { GeoIpResolver, loadConfig, SeraEngine, silentLogger } from '@sera/engine';
import { buildServer } from '../apps/api/src/server.js';

const repoFile = (relativePath: string) =>
  readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), 'utf8');

describe('edge trust deployment defaults', () => {
  it('defaults SERA_TRUST_PROXY off in docker-compose files with directly published web ports', () => {
    for (const file of ['docker-compose.yml', 'docker-compose.standalone.yml']) {
      const content = repoFile(file);
      expect(content, file).not.toMatch(/SERA_TRUST_PROXY:\s*\$\{SERA_TRUST_PROXY:-(1|true)\}/);
      expect(content, file).toMatch(/SERA_TRUST_PROXY:\s*\$\{SERA_TRUST_PROXY:-(0|false)\}/);
      expect(content, file).toMatch(/SERA_TRUSTED_EDGE:\s*\$\{SERA_TRUSTED_EDGE:-none\}/);
      expect(content, file).toMatch(/SERA_WEB_TRUST_PROXY:\s*\$\{SERA_WEB_TRUST_PROXY:-false\}/);
      expect(content, file).toMatch(/SERA_WEB_TRUST_CF:\s*\$\{SERA_WEB_TRUST_CF:-false\}/);
      expect(content, file).toMatch(/SERA_WEB_TRUST_VERCEL:\s*\$\{SERA_WEB_TRUST_VERCEL:-false\}/);
    }
  });

  it('strips untrusted incoming Cloudflare and Vercel headers in Caddy @api reverse_proxy', () => {
    const caddyfile = repoFile('deploy/Caddyfile');
    const apiHandleStart = caddyfile.indexOf('handle @api {');
    const webHandleStart = caddyfile.indexOf('handle {', apiHandleStart + 1);
    expect(apiHandleStart).toBeGreaterThan(-1);
    expect(webHandleStart).toBeGreaterThan(apiHandleStart);
    const apiBlock = caddyfile.slice(apiHandleStart, webHandleStart);

    for (const headerName of [
      'CF-Connecting-IP',
      'CF-IPCountry',
      'CF-IPCity',
      'CF-Region',
      'CF-Region-Code',
      'X-Vercel-IP-City',
      'X-Vercel-IP-Country',
      'X-Vercel-IP-Country-Region',
    ]) {
      expect(apiBlock, headerName).toContain(`header_up -${headerName}`);
    }
  });
});

async function createTestApp(
  envOverrides: Record<string, string>,
  geoLookup?: (ip: string) => Promise<{ place: string; countryCode?: string } | undefined>,
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'sera-edge-identity-'));
  const geoIp = new GeoIpResolver({
    enabled: true,
    lookup: geoLookup ?? (async () => undefined),
  });
  const engine = await SeraEngine.create({
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_SECRET: 'edge-identity-secret-key-1234567890',
      SERA_DATA_DIR: dataDir,
      SERA_EXTRACTION_NODE_TOKENS: 'android-node:node-secret-token-1234',
      SERA_ADMIN_TOKEN: 'admin-secret-token-5678',
      ...envOverrides,
    }),
    logger: silentLogger(),
    geoIp,
  });
  const app = await buildServer(engine);
  return {
    app,
    engine,
    geoIp,
    async close() {
      await app.close();
      await engine.close();
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

describe('edge identity isolation and unified clientIp/clientKey', () => {
  it('ignores spoofed CF and Vercel headers when SERA_TRUSTED_EDGE defaults to none and prevents GeoIP cache poisoning', async () => {
    const lookup = vi.fn(async (ip: string) =>
      ip === '8.8.8.8' ? { place: 'Prague, Czechia', countryCode: 'CZ' } : undefined,
    );
    const ctx = await createTestApp({ SERA_TRUST_PROXY: '1' }, lookup);
    try {
      const spoofedRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/jobs',
        headers: {
          'x-forwarded-for': '8.8.8.8',
          'cf-connecting-ip': '9.9.9.9',
          'cf-ipcity': 'EvilCity',
          'cf-ipcountry': 'AQ',
          'x-vercel-ip-city': 'SpoofTown',
          'x-vercel-ip-country': 'AQ',
        },
        payload: { infoId: 'invalid-token', optionIds: ['bad'] },
      });
      expect(spoofedRes.statusCode).toBe(410);

      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(ctx.geoIp.peek('9.9.9.9')).toBeUndefined();
      expect(ctx.geoIp.peek('8.8.8.8')).toEqual({ place: 'Prague, Czechia', countryCode: 'CZ' });

      const activityRes = await ctx.app.inject({
        method: 'GET',
        url: '/internal/extraction/activity',
        headers: { authorization: 'Bearer node-secret-token-1234' },
      });
      expect(activityRes.statusCode).toBe(200);
      const { entries } = activityRes.json() as TaskActivityResponse;
      expect(entries[0]).toMatchObject({
        ip: '8.8.8.8',
        place: 'Prague, Czechia',
        countryCode: 'CZ',
      });
    } finally {
      await ctx.close();
    }
  });

  it('derives both clientIp and clientKey from cf-connecting-ip under SERA_TRUSTED_EDGE=cloudflare', async () => {
    const ctx = await createTestApp({
      SERA_TRUST_PROXY: 'true',
      SERA_TRUSTED_EDGE: 'cloudflare',
    });
    const observed: { ip: string; key: string }[] = [];
    ctx.app.get('/__test/identity', async (request) => {
      observed.push({ ip: request.clientIp, key: request.clientKey });
      return { ip: request.clientIp, key: request.clientKey, hint: request.clientGeoHint ?? null };
    });

    try {
      const r1 = await ctx.app.inject({
        method: 'GET',
        url: '/__test/identity',
        headers: {
          'x-forwarded-for': '172.68.1.10',
          'cf-connecting-ip': '198.51.100.42',
          'cf-ipcity': 'Bratislava',
          'cf-ipcountry': 'SK',
          'x-vercel-ip-country': 'DE',
        },
      });
      const r2 = await ctx.app.inject({
        method: 'GET',
        url: '/__test/identity',
        headers: {
          'x-forwarded-for': '172.68.99.200',
          'cf-connecting-ip': '198.51.100.42',
        },
      });
      const r3 = await ctx.app.inject({
        method: 'GET',
        url: '/__test/identity',
        headers: {
          'x-forwarded-for': '172.68.1.10',
          'cf-connecting-ip': '198.51.100.99',
        },
      });

      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(r3.statusCode).toBe(200);

      expect(observed[0]!.ip).toBe('198.51.100.42');
      expect(observed[1]!.ip).toBe('198.51.100.42');
      expect(observed[2]!.ip).toBe('198.51.100.99');
      expect(observed[0]!.key).toBe(observed[1]!.key);
      expect(observed[0]!.key).not.toBe(observed[2]!.key);
      expect(r1.json().hint).toEqual({
        city: 'Bratislava',
        countryCode: 'SK',
        trusted: true,
      });
    } finally {
      await ctx.close();
    }
  });

  it('trusts only Vercel geo headers under SERA_TRUSTED_EDGE=vercel and never trusts cf-connecting-ip', async () => {
    const ctx = await createTestApp({
      SERA_TRUST_PROXY: 'true',
      SERA_TRUSTED_EDGE: 'vercel',
    });
    ctx.app.get('/__test/identity', async (request) => ({
      ip: request.clientIp,
      key: request.clientKey,
      hint: request.clientGeoHint ?? null,
    }));

    try {
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/__test/identity',
        headers: {
          'x-forwarded-for': '198.51.100.70',
          'cf-connecting-ip': '203.0.113.1',
          'cf-ipcity': 'SpoofedCF',
          'cf-ipcountry': 'AQ',
          'x-vercel-ip-city': 'Vienna',
          'x-vercel-ip-country-region': '9',
          'x-vercel-ip-country': 'AT',
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ip: '198.51.100.70',
        hint: {
          city: 'Vienna',
          region: '9',
          countryCode: 'AT',
          trusted: true,
        },
      });
    } finally {
      await ctx.close();
    }
  });

  it('keeps legacy APK endpoints (/health, /api/info, /internal/extraction/activity) working without new client headers', async () => {
    const ctx = await createTestApp({});
    try {
      const healthRes = await ctx.app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);

      const infoRes = await ctx.app.inject({ method: 'GET', url: '/api/info' });
      expect(infoRes.statusCode).toBe(200);

      const activityRes = await ctx.app.inject({
        method: 'GET',
        url: '/internal/extraction/activity',
        headers: { authorization: 'Bearer node-secret-token-1234' },
      });
      expect(activityRes.statusCode).toBe(200);
      expect((activityRes.json() as TaskActivityResponse).entries).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
