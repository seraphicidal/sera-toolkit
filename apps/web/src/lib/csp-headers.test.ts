import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';
import { config as proxyConfig } from '../proxy';
import { buildCspHeader } from './csp';

interface HeaderRule {
  readonly source: string;
  readonly headers: readonly { readonly key: string; readonly value: string }[];
}

async function rules(): Promise<HeaderRule[]> {
  return nextConfig.headers!();
}

const keys = (rule: HeaderRule) => rule.headers.map((h) => h.key).sort();
const value = (rule: HeaderRule, key: string) => rule.headers.find((h) => h.key === key)?.value;

describe('the site-wide COOP policy', () => {
  it('does not relax COOP for /import or any other route', async () => {
    const importRules = (await rules()).filter((r) => r.source.includes('/import'));
    expect(importRules).toEqual([]);
  });

  it('enforces the site-wide security headers, including same-origin COOP, without overriding API CSP', async () => {
    const site = (await rules()).find((r) => r.source === '/:path*')!;
    expect(site).toBeDefined();
    expect(keys(site)).not.toContain('content-security-policy');
    for (const key of [
      'referrer-policy',
      'x-content-type-options',
      'x-frame-options',
      'permissions-policy',
      'cross-origin-opener-policy',
      'x-permitted-cross-domain-policies',
      'strict-transport-security',
    ]) {
      expect(keys(site), key).toContain(key);
    }
    expect(value(site, 'cross-origin-opener-policy')).toBe('same-origin');
    expect(value(site, 'x-permitted-cross-domain-policies')).toBe('none');
    expect(value(site, 'permissions-policy')).not.toContain('interest-cohort');
  });
});

describe('the installable app under the site-wide policy', () => {
  const PAGE_CSP_SOURCE = '/((?!api/|health$|ready$).*)';
  const directive = (csp: string, name: string) =>
    csp
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name} `));

  it('adds only the site-wide security rule and the page-scoped CSP rule', async () => {
    expect((await rules()).map((r) => r.source)).toEqual(['/:path*', PAGE_CSP_SOURCE]);
  });

  it('excludes /api/*, /health, and /ready from the page CSP rule while covering pages and assets', async () => {
    const pageRule = (await rules()).find((r) => r.source === PAGE_CSP_SOURCE);
    expect(pageRule).toBeDefined();
    expect(keys(pageRule!)).toEqual(['content-security-policy']);

    const matcher = new RegExp(`^${pageRule!.source}$`);
    for (const pagePath of [
      '/',
      '/about',
      '/share',
      '/manifest.webmanifest',
      '/icons/icon-192.png',
    ]) {
      expect(matcher.test(pagePath), pagePath).toBe(true);
    }
    for (const apiPath of [
      '/api/info',
      '/api/jobs/abc123/download',
      '/api/jobs/abc123/files/clip.mp4',
      '/api/thumb/tok_123',
      '/health',
      '/ready',
    ]) {
      expect(matcher.test(apiPath), apiPath).toBe(false);
    }
  });

  it('serves the manifest, icons and /share under the strict policy, with nothing relaxed', async () => {
    const csp = value(
      (await rules()).find((r) => r.source === PAGE_CSP_SOURCE)!,
      'content-security-policy',
    )!;
    expect(directive(csp, 'default-src')).toBe("default-src 'self'");
    expect(directive(csp, 'manifest-src')).toBeUndefined();
    expect(directive(csp, 'img-src')).toBe("img-src 'self' data: blob:");
    expect(directive(csp, 'connect-src')).toBe("connect-src 'self'");
    expect(directive(csp, 'script-src')).not.toContain('unsafe-inline');
    expect(directive(csp, 'script-src')).toContain("'sha256-");
    expect(directive(csp, 'style-src-elem')).toBe("style-src-elem 'self'");
    expect(directive(csp, 'style-src-attr')).toBe("style-src-attr 'unsafe-inline'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/https?:\/\//);

    const nonceCsp = buildCspHeader({ nonce: 'abc123', forceHttps: true });
    expect(directive(nonceCsp, 'script-src')).toBe(
      "script-src 'self' 'nonce-abc123' 'strict-dynamic'",
    );
    expect(nonceCsp).toContain('upgrade-insecure-requests');
    expect(buildCspHeader({ nonce: 'abc123', forceHttps: false })).not.toContain(
      'upgrade-insecure-requests',
    );
  });

  it('does not bypass nonce middleware on prefetch headers and skips /health, /ready, and /livez', () => {
    expect(proxyConfig.matcher).toHaveLength(1);
    const pattern = proxyConfig.matcher[0];
    expect(typeof pattern).toBe('string');
    expect(pattern).toContain('health$');
    expect(pattern).toContain('ready$');
    expect(pattern).toContain('livez$');
  });

  it('names only same-origin paths in the manifest, and shares into /share', async () => {
    const { default: manifest } = await import('../app/manifest');
    const m = manifest();
    const paths = [
      m.start_url,
      m.scope,
      ...(m.icons ?? []).map((icon) => icon.src),
      m.share_target?.action,
    ];
    for (const path of paths) expect(path, String(path)).toMatch(/^\/(?!\/)/);
    expect(m.share_target).toMatchObject({ action: '/share', method: 'GET' });
    expect(m.icons?.map((icon) => `${icon.sizes ?? ''} ${icon.purpose ?? ''}`)).toEqual([
      '192x192 any',
      '512x512 any',
      '512x512 maskable',
    ]);
  });
});

describe('the /api proxy timeout', () => {
  it('waits long enough for a slow resolve, rather than answering 500 after 30 s', async () => {
    const { UPSTREAM_HEADER_TIMEOUT_MS } = await import('./backend-proxy');
    expect(UPSTREAM_HEADER_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });
});
