import { describe, expect, it } from 'vitest';
import { ConfigError, envSchema, loadConfig } from './config.js';

const base = { NODE_ENV: 'test', LOG_LEVEL: 'silent' };

describe('per-provider resolve timeouts', () => {
  it('uses each provider its own ceiling by default, and the shared one for the rest', () => {
    const config = loadConfig({ ...base, SERA_RESOLVE_TIMEOUT_SECONDS: '45' });
    expect(config.resolveTimeoutMsFor('youtube')).toBe(60_000);
    expect(config.resolveTimeoutMsFor('reddit')).toBe(25_000);
    expect(config.resolveTimeoutMsFor('vimeo')).toBe(45_000);
  });

  it('takes 0 to mean the shared ceiling', () => {
    const config = loadConfig({
      ...base,
      SERA_RESOLVE_TIMEOUT_SECONDS: '50',
      SERA_RESOLVE_TIMEOUT_YOUTUBE_SECONDS: '0',
    });
    expect(config.resolveTimeoutMsFor('youtube')).toBe(50_000);
    expect(config.resolveTimeoutMsFor('instagram')).toBe(30_000);
  });

  it('still refuses a negative or fractional ceiling, and a shared ceiling of 0', () => {
    expect(() => loadConfig({ ...base, SERA_RESOLVE_TIMEOUT_REDDIT_SECONDS: '-1' })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ ...base, SERA_RESOLVE_TIMEOUT_TWITTER_SECONDS: '2.5' })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ ...base, SERA_RESOLVE_TIMEOUT_SECONDS: '0' })).toThrow(ConfigError);
  });
});

describe('production secret and worker token hardening', () => {
  it('requires SERA_SECRET to be at least 32 characters in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', SERA_SECRET: 'short-secret-123' })).toThrow(
      ConfigError,
    );
    const ok = loadConfig({
      NODE_ENV: 'production',
      SERA_SECRET: 'a'.repeat(32),
    });
    expect(ok.isProduction).toBe(true);
  });

  it('never falls back workerToken to SERA_ADMIN_TOKEN or legacy node token', () => {
    const withLegacy = loadConfig({
      ...base,
      SERA_EXTRACTION_NODE_TOKEN: 'legacy-node-token',
      SERA_ADMIN_TOKEN: 'super-admin-token',
    });
    expect(withLegacy.extractionNodes.workerToken).toBe('');

    const withExplicit = loadConfig({
      ...base,
      SERA_EXTRACTION_NODE_TOKENS: 'node1:tok1',
      SERA_EXTRACTION_WORKER_TOKEN: 'worker-secret-token',
      SERA_ADMIN_TOKEN: 'super-admin-token',
    });
    expect(withExplicit.extractionNodes.workerToken).toBe('worker-secret-token');
  });

  it('defaults extraction node routing to prefer nodes with 5000ms primary grace window', () => {
    const defaults = loadConfig(base);
    expect(defaults.extractionNodes.preferNodes).toBe(true);
    expect(defaults.extractionNodes.primaryGraceMs).toBe(5_000);

    const custom = loadConfig({
      ...base,
      SERA_EXTRACTION_PREFER_NODES: 'false',
      SERA_EXTRACTION_PRIMARY_GRACE_MS: '1500',
    });
    expect(custom.extractionNodes.preferNodes).toBe(false);
    expect(custom.extractionNodes.primaryGraceMs).toBe(1_500);
  });

  it('defaults SERA_TRUSTED_EDGE to none, accepts cloudflare/vercel, rejects unknown values, and fails closed on SERA_TRUST_PROXY=0', () => {
    expect(loadConfig(base).trustedEdge).toBe('none');
    expect(loadConfig({ ...base, SERA_TRUSTED_EDGE: '' }).trustedEdge).toBe('none');
    expect(loadConfig({ ...base, SERA_TRUSTED_EDGE: 'none' }).trustedEdge).toBe('none');
    expect(loadConfig({ ...base, SERA_TRUSTED_EDGE: 'Cloudflare' }).trustedEdge).toBe('cloudflare');
    expect(loadConfig({ ...base, SERA_TRUSTED_EDGE: ' VERCEL ' }).trustedEdge).toBe('vercel');
    expect(() => loadConfig({ ...base, SERA_TRUSTED_EDGE: 'fastly' })).toThrow(ConfigError);

    expect(loadConfig({ ...base, SERA_TRUST_PROXY: '0' }).trustProxy).toBe(false);
    expect(loadConfig({ ...base, SERA_TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(loadConfig({ ...base, SERA_TRUST_PROXY: '1' }).trustProxy).toBe(1);
  });
});

describe('browser sniffer configuration', () => {
  it('defaults disabled across all environments unless explicitly enabled', () => {
    const testCfg = loadConfig(base);
    expect(testCfg.browserSniff.enabled).toBe(false);
    expect(testCfg.browserSniff.executablePath).toBe('');
    expect(testCfg.browserSniff.timeoutSeconds).toBe(15);
    expect(testCfg.browserSniff.timeoutMs).toBe(15_000);
    expect(testCfg.browserSniff.maxConcurrent).toBe(2);
    expect(testCfg.browserSniff.noSandbox).toBe(false);

    const devCfg = loadConfig({ NODE_ENV: 'development', LOG_LEVEL: 'silent' });
    expect(devCfg.browserSniff.enabled).toBe(false);

    const prodCfg = loadConfig({ NODE_ENV: 'production', SERA_SECRET: 'b'.repeat(32) });
    expect(prodCfg.browserSniff.enabled).toBe(false);
  });

  it('honors explicit overrides and validates bounds', () => {
    const enabledInTest = loadConfig({
      ...base,
      SERA_BROWSER_SNIFF: 'true',
      SERA_BROWSER_PATH: '/usr/bin/chromium',
      SERA_BROWSER_TIMEOUT_SECONDS: '20',
      SERA_BROWSER_MAX_CONCURRENT: '4',
      SERA_BROWSER_NO_SANDBOX: '1',
    });
    expect(enabledInTest.browserSniff).toEqual({
      enabled: true,
      executablePath: '/usr/bin/chromium',
      timeoutSeconds: 20,
      timeoutMs: 20_000,
      maxConcurrent: 4,
      noSandbox: true,
    });

    const enabledInProd = loadConfig({
      NODE_ENV: 'production',
      SERA_SECRET: 'b'.repeat(32),
      SERA_BROWSER_SNIFF: 'true',
    });
    expect(enabledInProd.browserSniff.enabled).toBe(true);

    const disabledInDev = loadConfig({
      NODE_ENV: 'development',
      SERA_BROWSER_SNIFF: 'false',
    });
    expect(disabledInDev.browserSniff.enabled).toBe(false);

    expect(() => loadConfig({ ...base, SERA_BROWSER_TIMEOUT_SECONDS: '1' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SERA_BROWSER_TIMEOUT_SECONDS: '120' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SERA_BROWSER_MAX_CONCURRENT: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SERA_BROWSER_MAX_CONCURRENT: '16' })).toThrow(ConfigError);
  });

  it('trims, lowercases, and maps empty strings to undefined for node role and priority env vars', () => {
    const emptyParsed = envSchema.parse({
      ...base,
      SERA_NODE_ROLE: '',
      SERA_EXTRACTION_NODE_ROLE: '   ',
      SERA_NODE_PRIORITY: '  ',
    });
    expect(emptyParsed.SERA_NODE_ROLE).toBeUndefined();
    expect(emptyParsed.SERA_EXTRACTION_NODE_ROLE).toBeUndefined();
    expect(emptyParsed.SERA_NODE_PRIORITY).toBeUndefined();

    const trimmedParsed = envSchema.parse({
      ...base,
      SERA_NODE_ROLE: ' BACKUP ',
      SERA_EXTRACTION_NODE_ROLE: ' Primary ',
      SERA_NODE_PRIORITY: ' -42 ',
    });
    expect(trimmedParsed.SERA_NODE_ROLE).toBe('backup');
    expect(trimmedParsed.SERA_EXTRACTION_NODE_ROLE).toBe('primary');
    expect(trimmedParsed.SERA_NODE_PRIORITY).toBe(-42);

    expect(() => loadConfig({ ...base, SERA_NODE_ROLE: '', SERA_NODE_PRIORITY: '' })).not.toThrow();
    expect(() => loadConfig({ ...base, SERA_NODE_ROLE: 'invalid' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SERA_EXTRACTION_NODE_ROLE: 'worker' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SERA_NODE_PRIORITY: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SERA_NODE_PRIORITY: '1001' })).toThrow(ConfigError);
  });
});
