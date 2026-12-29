import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaInfo } from '@sera/contracts/types';
import { prefetchMedia, resolveMedia } from './api';

function sampleMedia(url: string): MediaInfo {
  return {
    id: 'info_1',
    provider: 'youtube',
    providerLabel: 'YouTube',
    url,
    type: 'single',
    title: 'Sample',
    items: [
      {
        id: 'youtube:0',
        index: 1,
        kind: 'video',
        options: [
          {
            id: 'opt_1',
            itemId: 'youtube:0',
            kind: 'video',
            container: 'mp4',
            label: '1080p',
            requiresConversion: false,
            recommended: true,
          },
        ],
      },
    ],
    expiresIn: 600,
  };
}

describe('media prefetch coalescing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reuses an in-flight prefetch Promise when resolveMedia is called for the same URL', async () => {
    const targetUrl = `https://example.com/watch?v=coalesce-${Date.now()}`;
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    prefetchMedia(targetUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const pendingResolve = resolveMedia(targetUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(
      new Response(JSON.stringify(sampleMedia(targetUrl)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const media = await pendingResolve;
    expect(media.url).toBe(targetUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('honors caller AbortSignal while awaiting an in-flight prefetch and forces fresh fetch on force: true', async () => {
    const targetUrl = `https://example.com/watch?v=abort-force-${Date.now()}`;
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          if (fetchMock.mock.calls.length === 1) {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
            return;
          }
          resolve(
            new Response(JSON.stringify(sampleMedia(targetUrl)), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    prefetchMedia(targetUrl);
    const controller = new AbortController();
    const awaiting = resolveMedia(targetUrl, controller.signal);
    controller.abort();
    await expect(awaiting).rejects.toThrow();

    const forced = await resolveMedia(targetUrl, undefined, { force: true });
    expect(forced.url).toBe(targetUrl);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
