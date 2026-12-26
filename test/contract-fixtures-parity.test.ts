import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { checkTrim } from '@sera/contracts/types';
import { loadConfig, seraError, SeraEngine, type ResolvedMedia } from '@sera/engine';
import { buildServer } from '../apps/api/src/server.js';
import { subtitleTracks } from '../packages/engine/src/providers/subtitles.js';
import { taskSubtitles } from '../apps/extractor/src/node.js';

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
          readonly fetch: {
            readonly via: 'direct' | 'ytdlp';
            readonly url?: string;
            readonly selector?: string;
            readonly merge?: 'mp4' | 'webm' | 'mkv' | 'mov';
            readonly target?: string;
            readonly useExtractors?: string;
            readonly headers?: Record<string, unknown>;
          };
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
  const url = new URL('../packages/contracts/fixtures/' + filename, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

const TOKEN = 'contract-fixtures-node-token-0123456789';
const AUTH = { authorization: 'Bearer ' + TOKEN };

let app: FastifyInstance;
let engine: SeraEngine;
let dataDir: string;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sera-contract-fixtures-'));
  engine = await SeraEngine.create({
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_SECRET: 'contract-fixtures-secret',
      SERA_DATA_DIR: dataDir,
      SERA_ALLOW_PRIVATE_ADDRESSES: 'false',
      SERA_EXTRACTION_NODE_TOKEN: TOKEN,
      SERA_EXTRACTION_CLAIM_HOLD_SECONDS: '1',
    }),
  });
  app = await buildServer(engine);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await engine?.close();
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
});

async function submitResolved(
  providerId: string,
  taskUrl: string,
  payload: Record<string, unknown>,
): Promise<{
  readonly statusCode: number;
  readonly responseBody: unknown;
  readonly resolvedMedia?: ResolvedMedia;
}> {
  engine.extractionNodes.register('isolated-parity-node', ['*'], 2, 'datacenter', [], {
    lan: false,
  });
  const dispatchPromise = engine.extractionNodes.dispatch({
    kind: 'resolve',
    url: taskUrl,
    providerId,
  });
  dispatchPromise.catch(() => undefined);

  const claimed = await app.inject({
    method: 'POST',
    url: '/internal/extraction/claim',
    headers: AUTH,
    payload: {
      nodeId: 'isolated-parity-node',
      providers: ['*'],
      capacity: 2,
      networkClass: 'datacenter',
      lan: false,
    },
  });
  expect(claimed.statusCode).toBe(200);
  const task = claimed.json<{ id: string }>();

  const res = await app.inject({
    method: 'POST',
    url: '/internal/extraction/' + task.id + '/resolved',
    headers: AUTH,
    payload,
  });

  if (res.statusCode === 200) {
    const media = await dispatchPromise;
    return { statusCode: res.statusCode, responseBody: res.json(), resolvedMedia: media };
  }

  engine.extractionNodes.fail(task.id, seraError('VALIDATION_ERROR'));
  await dispatchPromise.catch(() => undefined);
  return { statusCode: res.statusCode, responseBody: res.json() };
}

describe('cross-runtime contract fixture parity', () => {
  const e4 = readFixture<E4Fixture>('e4-resolved-headers.json');
  const e10 = readFixture<E10Fixture>('e10-subtitle-languages.json');
  const ac7 = readFixture<Ac7Fixture>('ac7-thumbnail-paths.json');
  const ac11 = readFixture<Ac11Fixture>('ac11-trim-fractional.json');
  const an9 = readFixture<An9Fixture>('an9-wire-limits.json');

  describe('E-4 /internal/extraction/:taskId/resolved fetch.headers wire boundary', () => {
    it('preserves fetch.headers on both direct and ytdlp plans across /resolved', async () => {
      for (const entry of e4.withHeaders) {
        const result = await submitResolved(
          entry.body.media.provider,
          entry.body.media.url,
          entry.body,
        );
        expect(result.statusCode, entry.name).toBe(200);
        expect(result.responseBody, entry.name).toEqual({ accepted: true });
        const expectedHeaders = entry.body.media.items[0]?.plans[0]?.fetch.headers;
        const actualHeaders = result.resolvedMedia?.items[0]?.plans[0]?.fetch.headers;
        expect(actualHeaders, entry.name).toEqual(expectedHeaders);
      }
    });

    it('accepts legacy Wave 0-2 payloads that omit fetch.headers completely', async () => {
      for (const entry of e4.withoutHeaders) {
        const result = await submitResolved(
          entry.body.media.provider,
          entry.body.media.url,
          entry.body,
        );
        expect(result.statusCode, entry.name).toBe(200);
        expect(result.responseBody, entry.name).toEqual({ accepted: true });
        expect(result.resolvedMedia?.items[0]?.plans[0]?.fetch.headers, entry.name).toBeUndefined();
      }
    });

    it('strips disallowed header keys while forwarding validated headers on /resolved', async () => {
      const entry = e4.strippedUnknownHeaders;
      const result = await submitResolved(
        entry.body.media.provider,
        entry.body.media.url,
        entry.body,
      );
      expect(result.statusCode).toBe(200);
      expect(result.resolvedMedia?.items[0]?.plans[0]?.fetch.headers).toEqual(
        entry.expectedHeaders,
      );
    });

    it('rejects malformed fetch.headers with 400 VALIDATION_ERROR on /resolved', async () => {
      for (const entry of e4.invalidHeaders) {
        for (const fetch of [
          {
            via: 'direct' as const,
            url: 'https://cdn.example.com/media/v.mp4',
            headers: entry.headers,
          },
          {
            via: 'ytdlp' as const,
            selector: '137+140/best',
            headers: entry.headers,
          },
        ]) {
          const result = await submitResolved('generic', 'https://watch.example.com/v/bad', {
            media: {
              provider: 'generic',
              providerLabel: 'Generic',
              url: 'https://watch.example.com/v/bad',
              type: 'single',
              title: 'Invalid Headers',
              items: [
                {
                  index: 0,
                  kind: 'video',
                  plans: [
                    {
                      kind: 'video',
                      container: 'mp4',
                      label: 'Original',
                      requiresConversion: false,
                      recommended: true,
                      fetch,
                    },
                  ],
                },
              ],
            },
          });
          expect(result.statusCode, fetch.via + ':' + entry.name).toBe(400);
          expect(result.responseBody, fetch.via + ':' + entry.name).toMatchObject({
            error: { code: 'VALIDATION_ERROR' },
          });
        }
      }
    });

    it('rejects unsafe private or single-label referer and origin URLs with 400 BLOCKED_ADDRESS on /resolved', async () => {
      for (const entry of e4.unsafeHeaderUrls) {
        for (const fetch of [
          {
            via: 'direct' as const,
            url: 'https://cdn.example.com/media/v.mp4',
            headers: entry.headers,
          },
          {
            via: 'ytdlp' as const,
            selector: '137+140/best',
            headers: entry.headers,
          },
        ]) {
          const result = await submitResolved('generic', 'https://watch.example.com/v/ssrf', {
            media: {
              provider: 'generic',
              providerLabel: 'Generic',
              url: 'https://watch.example.com/v/ssrf',
              type: 'single',
              title: 'Unsafe Header URLs',
              items: [
                {
                  index: 0,
                  kind: 'video',
                  plans: [
                    {
                      kind: 'video',
                      container: 'mp4',
                      label: 'Original',
                      requiresConversion: false,
                      recommended: true,
                      fetch,
                    },
                  ],
                },
              ],
            },
          });
          expect(result.statusCode, fetch.via + ':' + entry.name).toBe(400);
          expect(result.responseBody, fetch.via + ':' + entry.name).toMatchObject({
            error: { code: 'BLOCKED_ADDRESS' },
          });
        }
      }
    });
  });

  describe('E-10 engine and extractor subtitle language filtering', () => {
    it('keeps valid fixture keys and drops invalid fixture keys in subtitleTracks and taskSubtitles', () => {
      const allEntries = Object.fromEntries(
        [...e10.valid, ...e10.invalid].map((lang) => [lang, [{ ext: 'vtt' }]]),
      );
      const tracks = subtitleTracks({ subtitles: allEntries });
      expect(tracks.map((track) => track.lang).sort()).toEqual([...e10.valid].sort());

      for (const lang of e10.valid) {
        expect(
          taskSubtitles({ subtitles: { lang, auto: false, format: 'srt', only: false } }),
        ).toEqual({ lang, auto: false, format: 'srt', only: false });
      }
      for (const lang of e10.invalid) {
        expect(() =>
          taskSubtitles({ subtitles: { lang, auto: false, format: 'srt', only: false } }),
        ).toThrow();
      }
    });
  });

  describe('AC-7 signed thumbnail path bounds', () => {
    it('generates signed thumbnail paths within AC-7 safe length and without query or fragment', () => {
      const longThumbUrl = 'https://cdn.example.com/img/' + 'a'.repeat(1900) + '.jpg';
      const path = engine.resolver.thumbnailPath(longThumbUrl);
      expect(path.startsWith('/api/thumb/')).toBe(true);
      expect(path.length).toBeLessThanOrEqual(ac7.maxSafePathLength);
      expect(path.includes('?')).toBe(false);
      expect(path.includes('#')).toBe(false);
      expect(path.includes('..')).toBe(false);
      const token = decodeURIComponent(path.slice('/api/thumb/'.length));
      expect(token.length).toBeLessThanOrEqual(ac7.maxTokenLength);
      expect(engine.resolver.verifyThumbnailToken(token)).toBe(longThumbUrl);
    });
  });

  describe('AC-11 fractional trim fixture parity', () => {
    it('matches checkTrim outcomes for every shared fractional duration case', () => {
      for (const entry of ac11.cases) {
        const result = checkTrim(
          {
            ...(entry.start !== null ? { start: entry.start } : {}),
            ...(entry.end !== null ? { end: entry.end } : {}),
          },
          entry.durationSeconds ?? undefined,
        );
        expect(result.ok, entry.name).toBe(entry.ok);
      }
    });
  });

  describe('AN-9 resolved URL length and public-host policy on /resolved', () => {
    it('accepts valid fixture URLs and rejects overlong or single-label/non-public URLs', async () => {
      for (const entry of an9.urls.valid) {
        const result = await submitResolved('generic', 'https://cdn.example.com/post/1', {
          media: {
            provider: 'generic',
            providerLabel: 'Generic',
            url: 'https://cdn.example.com/post/1',
            type: 'single',
            title: 'Valid URL',
            items: [
              {
                index: 0,
                kind: 'video',
                plans: [
                  {
                    kind: 'video',
                    container: 'mp4',
                    label: 'Original',
                    requiresConversion: false,
                    recommended: true,
                    fetch: { via: 'direct', url: entry.url },
                  },
                ],
              },
            ],
          },
        });
        expect(result.statusCode, entry.name).toBe(200);
      }

      for (const entry of an9.urls.invalidLength) {
        const result = await submitResolved('generic', 'https://cdn.example.com/post/1', {
          media: {
            provider: 'generic',
            providerLabel: 'Generic',
            url: 'https://cdn.example.com/post/1',
            type: 'single',
            title: 'Overlong URL',
            items: [
              {
                index: 0,
                kind: 'video',
                plans: [
                  {
                    kind: 'video',
                    container: 'mp4',
                    label: 'Original',
                    requiresConversion: false,
                    recommended: true,
                    fetch: { via: 'direct', url: entry.url },
                  },
                ],
              },
            ],
          },
        });
        expect(result.statusCode, entry.name).toBe(400);
        expect(result.responseBody, entry.name).toMatchObject({
          error: { code: 'VALIDATION_ERROR' },
        });
      }

      for (const entry of an9.urls.rejectedPublicPolicy) {
        const result = await submitResolved('generic', 'https://cdn.example.com/post/1', {
          media: {
            provider: 'generic',
            providerLabel: 'Generic',
            url: 'https://cdn.example.com/post/1',
            type: 'single',
            title: 'Blocked Host',
            items: [
              {
                index: 0,
                kind: 'video',
                plans: [
                  {
                    kind: 'video',
                    container: 'mp4',
                    label: 'Original',
                    requiresConversion: false,
                    recommended: true,
                    fetch: { via: 'direct', url: entry.url },
                  },
                ],
              },
            ],
          },
        });
        expect(result.statusCode, entry.name).toBe(400);
        expect(result.responseBody, entry.name).toMatchObject({
          error: { code: 'BLOCKED_ADDRESS' },
        });
      }
    });
  });
});
