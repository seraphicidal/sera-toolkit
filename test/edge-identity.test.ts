import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
