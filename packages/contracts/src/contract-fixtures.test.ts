import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_TOKEN_LENGTH,
  MAX_URL_LENGTH,
  fetchHeadersSchema,
  httpUrlSchema,
  remoteTaskSubtitlesSchema,
  resolvedBodySchema,
  resolvedItemSchema,
  resolvedMediaSchema,
  resolvedPlanSchema,
  safeUseExtractorsSchema,
  subtitleRequestSchema,
} from './schemas.js';
import { checkTrim } from './types.js';

interface NamedBodyVector {
  readonly name: string;
  readonly body: {
    readonly media: {
      readonly provider: string;
      readonly providerLabel: string;
      readonly url: string;
      readonly type: 'single' | 'collection' | 'playlist';
      readonly title: string;
      readonly items: readonly {
        readonly index: number;
        readonly kind: 'video' | 'audio' | 'image' | 'gif' | 'file' | 'unknown';
        readonly title?: string;
        readonly plans: readonly {
          readonly kind: 'video' | 'audio' | 'image' | 'gif' | 'file';
          readonly container: 'mp4';
          readonly label: string;
          readonly requiresConversion: boolean;
          readonly recommended: boolean;
          readonly fetch: Record<string, unknown>;
        }[];
      }[];
    };
  };
}

interface E4Fixture {
  readonly withHeaders: readonly NamedBodyVector[];
  readonly withoutHeaders: readonly NamedBodyVector[];
  readonly strippedUnknownHeaders: NamedBodyVector & {
    readonly expectedHeaders: Record<string, string>;
  };
  readonly invalidHeaders: readonly {
    readonly name: string;
    readonly headers: Record<string, unknown>;
  }[];
  readonly unsafeHeaderUrls: readonly {
    readonly name: string;
    readonly headers: Record<string, string>;
  }[];
}

interface E10Fixture {
  readonly pattern: string;
  readonly maxLength: number;
  readonly valid: readonly string[];
  readonly invalid: readonly string[];
}

interface Ac7Fixture {
  readonly maxTokenLength: number;
  readonly maxSafePathLength: number;
  readonly valid: readonly { readonly name: string; readonly path: string }[];
  readonly invalid: readonly { readonly name: string; readonly path: string }[];
}

interface Ac11Fixture {
  readonly cases: readonly {
    readonly name: string;
    readonly start: string | null;
    readonly end: string | null;
    readonly durationSeconds: number | null;
    readonly ok: boolean;
    readonly rangeStart: number | null;
    readonly rangeEnd: number | null;
    readonly errorMessage: string | null;
  }[];
}

interface An9Fixture {
  readonly maxUrlLength: number;
  readonly urls: {
    readonly valid: readonly { readonly name: string; readonly url: string }[];
    readonly invalidLength: readonly { readonly name: string; readonly url: string }[];
    readonly rejectedPublicPolicy: readonly { readonly name: string; readonly url: string }[];
  };
  readonly useExtractors: {
    readonly pattern: string;
    readonly maxLength: number;
    readonly valid: readonly string[];
    readonly invalid: readonly string[];
  };
  readonly caps: {
    readonly maxItems: number;
    readonly maxPlansPerItem: number;
    readonly maxSubtitlesPerItem: number;
    readonly maxExtractorArgs: number;
  };
}

function readFixture<T>(filename: string): T {
  const url = new URL(`../fixtures/${filename}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

function isSafeApiPath(path: string, maxLength: number): boolean {
  if (!path || path.length > maxLength) return false;
  if (!path.startsWith('/api/') || path.startsWith('//')) return false;
  if (/[\\@?#\x00-\x1f\x7f]/.test(path)) return false;
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..') return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
  }
  return true;
}

describe('shared golden contract fixtures', () => {
  const e4 = readFixture<E4Fixture>('e4-resolved-headers.json');
  const e10 = readFixture<E10Fixture>('e10-subtitle-languages.json');
  const ac7 = readFixture<Ac7Fixture>('ac7-thumbnail-paths.json');
  const ac11 = readFixture<Ac11Fixture>('ac11-trim-fractional.json');
  const an9 = readFixture<An9Fixture>('an9-wire-limits.json');

  describe('E-4 remote resolved fetch.headers', () => {
    it('preserves validated fetch.headers on direct and ytdlp plans', () => {
      for (const entry of e4.withHeaders) {
        const parsed = resolvedBodySchema.safeParse(entry.body);
        expect(parsed.success, entry.name).toBe(true);
        if (!parsed.success) continue;
        const parsedFetch = parsed.data.media.items[0]?.plans[0]?.fetch;
        const expectedFetch = entry.body.media.items[0]?.plans[0]?.fetch;
        expect(parsedFetch, entry.name).toEqual(expectedFetch);
      }
    });

    it('accepts legacy payloads omitting fetch.headers completely', () => {
      for (const entry of e4.withoutHeaders) {
        const parsed = resolvedBodySchema.safeParse(entry.body);
        expect(parsed.success, entry.name).toBe(true);
        if (!parsed.success) continue;
        const parsedFetch = parsed.data.media.items[0]?.plans[0]?.fetch;
        expect(parsedFetch, entry.name).toEqual(entry.body.media.items[0]?.plans[0]?.fetch);
        expect('headers' in (parsedFetch ?? {}), entry.name).toBe(false);
      }
    });

    it('strips disallowed unknown header keys while keeping valid headers', () => {
      const parsed = resolvedBodySchema.safeParse(e4.strippedUnknownHeaders.body);
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;
      const parsedFetch = parsed.data.media.items[0]?.plans[0]?.fetch;
      expect(parsedFetch).toMatchObject({
        headers: e4.strippedUnknownHeaders.expectedHeaders,
      });
      const parsedHeaders = (parsedFetch as { headers?: Record<string, unknown> }).headers;
      expect(parsedHeaders?.cookie).toBeUndefined();
      expect(parsedHeaders?.authorization).toBeUndefined();
    });

    it('rejects malformed or injection-prone fetch.headers on both direct and ytdlp plans', () => {
      for (const entry of e4.invalidHeaders) {
        const directPlan = {
          kind: 'video',
          container: 'mp4',
          label: 'Original',
          requiresConversion: false,
          recommended: true,
          fetch: {
            via: 'direct',
            url: 'https://cdn.example.com/clip.mp4',
            headers: entry.headers,
          },
        };
        const ytdlpPlan = {
          kind: 'video',
          container: 'mp4',
          label: '1080p',
          requiresConversion: false,
          recommended: true,
          fetch: {
            via: 'ytdlp',
            selector: '137+140/best',
            headers: entry.headers,
          },
        };
        expect(fetchHeadersSchema.safeParse(entry.headers).success, `schema:${entry.name}`).toBe(
          false,
        );
        expect(resolvedPlanSchema.safeParse(directPlan).success, `direct:${entry.name}`).toBe(
          false,
        );
        expect(resolvedPlanSchema.safeParse(ytdlpPlan).success, `ytdlp:${entry.name}`).toBe(false);
      }
    });
  });

  describe('E-10 subtitle language keys', () => {
    it('enforces the shared subtitle language regex across all contract schemas', () => {
      const pattern = new RegExp(e10.pattern);
      for (const lang of e10.valid) {
        expect(pattern.test(lang), lang).toBe(true);
        expect(lang.length <= e10.maxLength, lang).toBe(true);
        expect(subtitleRequestSchema.safeParse({ lang, format: 'srt' }).success, lang).toBe(true);
        expect(
          remoteTaskSubtitlesSchema.safeParse({
            lang,
            auto: false,
            format: 'srt',
            only: false,
          }).success,
          lang,
        ).toBe(true);
        expect(
          resolvedItemSchema.safeParse({
            index: 0,
            kind: 'video',
            subtitles: [{ lang, label: lang, auto: false }],
            plans: [
              {
                kind: 'video',
                container: 'mp4',
                label: 'Best',
                requiresConversion: false,
                recommended: true,
                fetch: { via: 'direct', url: 'https://cdn.example.com/v.mp4' },
              },
            ],
          }).success,
          lang,
        ).toBe(true);
      }

      for (const lang of e10.invalid) {
        expect(pattern.test(lang), lang).toBe(false);
        expect(subtitleRequestSchema.safeParse({ lang, format: 'srt' }).success, lang).toBe(false);
        expect(
          remoteTaskSubtitlesSchema.safeParse({
            lang,
            auto: false,
            format: 'srt',
            only: false,
          }).success,
          lang,
        ).toBe(false);
        expect(
          resolvedItemSchema.safeParse({
            index: 0,
            kind: 'video',
            subtitles: [{ lang, label: 'Bad', auto: false }],
            plans: [
              {
                kind: 'video',
                container: 'mp4',
                label: 'Best',
                requiresConversion: false,
                recommended: true,
                fetch: { via: 'direct', url: 'https://cdn.example.com/v.mp4' },
              },
            ],
          }).success,
          lang,
        ).toBe(false);
      }
    });
  });

  describe('AC-7 signed thumbnail paths', () => {
    it('matches contract token length bounds and safe API path rules', () => {
      expect(ac7.maxTokenLength).toBe(MAX_TOKEN_LENGTH);
      const exact4096 = ac7.valid.find((entry) => entry.name === 'signed-thumb-path-4096-chars');
      expect(exact4096?.path.length).toBe(4096);
      const token4096 = ac7.valid.find((entry) => entry.name === 'signed-thumb-token-4096-chars');
      expect(token4096?.path.slice('/api/thumb/'.length).length).toBe(MAX_TOKEN_LENGTH);

      for (const entry of ac7.valid) {
        expect(isSafeApiPath(entry.path, ac7.maxSafePathLength), entry.name).toBe(true);
      }
      for (const entry of ac7.invalid) {
        expect(isSafeApiPath(entry.path, ac7.maxSafePathLength), entry.name).toBe(false);
      }
    });
  });

  describe('AC-11 fractional-duration trim inputs', () => {
    it('produces exact accept/reject parity with checkTrim', () => {
      for (const entry of ac11.cases) {
        const result = checkTrim(
          {
            ...(entry.start !== null ? { start: entry.start } : {}),
            ...(entry.end !== null ? { end: entry.end } : {}),
          },
          entry.durationSeconds ?? undefined,
        );
        expect(result.ok, entry.name).toBe(entry.ok);
        if (entry.ok) {
          if (!result.ok) continue;
          expect(result.range.start, entry.name).toBe(entry.rangeStart);
          expect(result.range.end ?? null, entry.name).toBe(entry.rangeEnd);
        } else {
          if (result.ok) continue;
          expect(result.message, entry.name).toBe(entry.errorMessage);
        }
      }
    });
  });

  describe('AN-9 wire URL length, useExtractors, and collection caps', () => {
    it('enforces URL length, useExtractors regex, and items/plans/subtitles/extractorArgs caps', () => {
      expect(an9.maxUrlLength).toBe(MAX_URL_LENGTH);

      for (const entry of an9.urls.valid) {
        expect(entry.url.length <= an9.maxUrlLength, entry.name).toBe(true);
        expect(httpUrlSchema.safeParse(entry.url).success, entry.name).toBe(true);
      }
      for (const entry of an9.urls.invalidLength) {
        expect(entry.url.length > an9.maxUrlLength, entry.name).toBe(true);
        expect(httpUrlSchema.safeParse(entry.url).success, entry.name).toBe(false);
      }

      const useExtractorsPattern = new RegExp(an9.useExtractors.pattern);
      for (const value of an9.useExtractors.valid) {
        expect(useExtractorsPattern.test(value), value).toBe(true);
        expect(value.length <= an9.useExtractors.maxLength, value).toBe(true);
        expect(safeUseExtractorsSchema.safeParse(value).success, value).toBe(true);
      }
      for (const value of an9.useExtractors.invalid) {
        expect(useExtractorsPattern.test(value), value).toBe(false);
        expect(safeUseExtractorsSchema.safeParse(value).success, value).toBe(false);
      }

      const basePlan = {
        kind: 'video' as const,
        container: 'mp4' as const,
        label: 'Best',
        requiresConversion: false,
        recommended: true,
        fetch: { via: 'ytdlp' as const, selector: 'best' },
      };

      const makeItem = (
        index: number,
        planCount = 1,
        subtitleCount = 0,
        extractorArgCount = 0,
      ) => ({
        index,
        kind: 'video' as const,
        ...(subtitleCount > 0
          ? {
              subtitles: Array.from({ length: subtitleCount }, (_, s) => ({
                lang: `en-${String(s + 1)}`,
                label: `English ${String(s + 1)}`,
                auto: false,
              })),
            }
          : {}),
        plans: Array.from({ length: planCount }, (_, p) => ({
          ...basePlan,
          label: `P${String(p + 1)}`,
          fetch: {
            via: 'ytdlp' as const,
            selector: 'best',
            ...(extractorArgCount > 0
              ? {
                  extractorArgs: Array.from(
                    { length: extractorArgCount },
                    (_, a) => `youtube:player_client=web_${String(a + 1)}`,
                  ),
                }
              : {}),
          },
        })),
      });

      const makeMedia = (items: ReturnType<typeof makeItem>[]) => ({
        provider: 'generic',
        providerLabel: 'Generic',
        url: 'https://cdn.example.com/watch',
        type: 'collection' as const,
        title: 'Caps Check',
        items,
      });

      expect(
        resolvedMediaSchema.safeParse(
          makeMedia(Array.from({ length: an9.caps.maxItems }, (_, i) => makeItem(i))),
        ).success,
      ).toBe(true);
      expect(
        resolvedMediaSchema.safeParse(
          makeMedia(Array.from({ length: an9.caps.maxItems + 1 }, (_, i) => makeItem(i))),
        ).success,
      ).toBe(false);

      expect(resolvedItemSchema.safeParse(makeItem(0, an9.caps.maxPlansPerItem)).success).toBe(
        true,
      );
      expect(resolvedItemSchema.safeParse(makeItem(0, an9.caps.maxPlansPerItem + 1)).success).toBe(
        false,
      );

      expect(
        resolvedItemSchema.safeParse(makeItem(0, 1, an9.caps.maxSubtitlesPerItem)).success,
      ).toBe(true);
      expect(
        resolvedItemSchema.safeParse(makeItem(0, 1, an9.caps.maxSubtitlesPerItem + 1)).success,
      ).toBe(false);

      expect(
        resolvedPlanSchema.safeParse(makeItem(0, 1, 0, an9.caps.maxExtractorArgs).plans[0]).success,
      ).toBe(true);
      expect(
        resolvedPlanSchema.safeParse(makeItem(0, 1, 0, an9.caps.maxExtractorArgs + 1).plans[0])
          .success,
      ).toBe(false);
    });
  });
});
