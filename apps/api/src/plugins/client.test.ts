import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  computeClientKey,
  extractClientGeoHint,
  extractClientIp,
  normalizeClientAddress,
} from './client.js';

describe('computeClientKey', () => {
  it('generates consistent keys for the same address within the same rotation epoch', () => {
    const key1 = computeClientKey('192.0.2.1', 'secret', 1000);
    const key2 = computeClientKey('192.0.2.1', 'secret', 2000);
    expect(key1).toBe(key2);
  });

  it('rotates keys across different rotation epochs', () => {
    const interval = 24 * 60 * 60_000;
    const keyDay1 = computeClientKey('192.0.2.1', 'secret', 1000, interval);
    const keyDay2 = computeClientKey('192.0.2.1', 'secret', 1000 + interval, interval);
    expect(keyDay1).not.toBe(keyDay2);
  });
});

describe('normalizeClientAddress', () => {
  it('preserves native IPv4 addresses', () => {
    expect(normalizeClientAddress('192.0.2.1')).toBe('192.0.2.1');
    expect(normalizeClientAddress('127.0.0.1')).toBe('127.0.0.1');
  });

  it('normalizes IPv4-mapped IPv6 to native IPv4', () => {
    expect(normalizeClientAddress('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(normalizeClientAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeClientAddress('[::ffff:10.0.0.1]')).toBe('10.0.0.1');
  });

  it('normalizes IPv6 addresses to their /64 prefix', () => {
    expect(normalizeClientAddress('2001:0db8:85a3:08d3:1319:8a2e:0370:7334')).toBe(
      '2001:db8:85a3:8d3::/64',
    );
    expect(normalizeClientAddress('2001:db8:85a3:8d3::1')).toBe('2001:db8:85a3:8d3::/64');
    expect(normalizeClientAddress('2001:db8:85a3:8d3:ffff:ffff:ffff:ffff')).toBe(
      '2001:db8:85a3:8d3::/64',
    );
  });

  it('normalizes compressed IPv6 addresses in the same /64 to the same prefix', () => {
    const a = normalizeClientAddress('2001:db8::1');
    const b = normalizeClientAddress('2001:db8::2');
    const c = normalizeClientAddress('2001:db8:0:0:ffff::1');
    expect(a).toBe('2001:db8:0:0::/64');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('strips brackets and zone identifiers', () => {
    expect(normalizeClientAddress('[2001:db8::1]')).toBe('2001:db8:0:0::/64');
    expect(normalizeClientAddress('2001:db8::1%eth0')).toBe('2001:db8:0:0::/64');
  });

  it('parses IPv6 shorthand with embedded dotted-quad IPv4 accurately', () => {
    expect(normalizeClientAddress('0::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(normalizeClientAddress('0:0::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeClientAddress('0:0:0:0:0:ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(normalizeClientAddress('[0::ffff:127.0.0.1%eth0]')).toBe('127.0.0.1');
    expect(normalizeClientAddress('2001:db8::192.0.2.1')).toBe('2001:db8:0:0::/64');
  });
});

function fakeRequest(ip: string, headers: Record<string, string | undefined>): FastifyRequest {
  return { ip, headers } as unknown as FastifyRequest;
}

describe('SERA_TRUSTED_EDGE header extraction', () => {
  const mixedHeaders = {
    'cf-connecting-ip': '203.0.113.55',
    'cf-ipcity': 'Ko%C5%A1ice',
    'cf-region': 'Košice Region',
    'cf-ipcountry': 'SK',
    'x-vercel-ip-city': 'Vienna',
    'x-vercel-ip-country-region': '9',
    'x-vercel-ip-country': 'AT',
  };

  it('ignores Cloudflare and Vercel headers when trustedEdge is none or trustProxy is disabled', () => {
    const req = fakeRequest('198.51.100.10', mixedHeaders);
    expect(extractClientIp(req, true, 'none')).toBe('198.51.100.10');
    expect(extractClientGeoHint(req, true, 'none')).toBeUndefined();
    expect(extractClientIp(req, false, 'cloudflare')).toBe('198.51.100.10');
    expect(extractClientGeoHint(req, false, 'cloudflare')).toBeUndefined();
    expect(extractClientIp(req, false, 'vercel')).toBe('198.51.100.10');
    expect(extractClientGeoHint(req, false, 'vercel')).toBeUndefined();
  });

  it('trusts only Cloudflare headers when trustedEdge is cloudflare and never falls back to Vercel', () => {
    const cfReq = fakeRequest('198.51.100.10', mixedHeaders);
    expect(extractClientIp(cfReq, true, 'cloudflare')).toBe('203.0.113.55');
    expect(extractClientGeoHint(cfReq, true, 'cloudflare')).toEqual({
      city: 'Košice',
      region: 'Košice Region',
      countryCode: 'SK',
      trusted: true,
    });

    const vercelOnlyReq = fakeRequest('198.51.100.10', {
      'x-vercel-ip-city': 'Vienna',
      'x-vercel-ip-country-region': '9',
      'x-vercel-ip-country': 'AT',
    });
    expect(extractClientIp(vercelOnlyReq, true, 'cloudflare')).toBe('198.51.100.10');
    expect(extractClientGeoHint(vercelOnlyReq, true, 'cloudflare')).toBeUndefined();

    const partialCfWithVercel = fakeRequest('198.51.100.10', {
      'cf-ipcity': 'Bratislava',
      'x-vercel-ip-country': 'AT',
      'x-vercel-ip-country-region': '9',
    });
    expect(extractClientGeoHint(partialCfWithVercel, true, 'cloudflare')).toEqual({
      city: 'Bratislava',
      trusted: true,
    });
  });

  it('trusts only Vercel geo headers when trustedEdge is vercel and ignores Cloudflare headers', () => {
    const req = fakeRequest('198.51.100.10', mixedHeaders);
    expect(extractClientIp(req, true, 'vercel')).toBe('198.51.100.10');
    expect(extractClientGeoHint(req, true, 'vercel')).toEqual({
      city: 'Vienna',
      region: '9',
      countryCode: 'AT',
      trusted: true,
    });

    const cfOnlyReq = fakeRequest('198.51.100.10', {
      'cf-connecting-ip': '203.0.113.55',
      'cf-ipcity': 'Bratislava',
      'cf-ipcountry': 'SK',
    });
    expect(extractClientIp(cfOnlyReq, true, 'vercel')).toBe('198.51.100.10');
    expect(extractClientGeoHint(cfOnlyReq, true, 'vercel')).toBeUndefined();
  });
});
