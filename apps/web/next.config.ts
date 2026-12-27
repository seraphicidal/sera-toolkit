import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { buildCspHeader } from './src/lib/csp';

const csp = buildCspHeader({ isDev: process.env.NODE_ENV === 'development' });

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  compress: process.env.SERA_WEB_COMPRESS !== 'false',
  output: 'standalone',
  experimental: {
    isrFlushToDisk: false,
    proxyTimeout: 600_000,
  },
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),

  headers() {
    return Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'referrer-policy', value: 'no-referrer' },
          { key: 'x-content-type-options', value: 'nosniff' },
          { key: 'x-frame-options', value: 'DENY' },
          {
            key: 'permissions-policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          { key: 'cross-origin-opener-policy', value: 'same-origin' },
          { key: 'x-permitted-cross-domain-policies', value: 'none' },
          {
            key: 'strict-transport-security',
            value: 'max-age=63072000; includeSubDomains',
          },
        ],
      },
      {
        source: '/((?!api/|health$|ready$).*)',
        headers: [{ key: 'content-security-policy', value: csp }],
      },
    ]);
  },
};

export default nextConfig;
