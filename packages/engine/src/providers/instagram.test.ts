import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { seraError, type SeraError } from '../errors.js';
import { createLogger } from '../logging.js';
import { INSTAGRAM_EMBED_AGENT } from './instagram-media.js';
import { InstagramProvider } from './instagram.js';
import type { ProviderContext } from './types.js';

function baseContext(
  overrides: Partial<ProviderContext> = {},
  env: Record<string, string> = {},
): ProviderContext {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SERA_SECRET: 'test-secret',
    ...env,
  });
  return {
    config,
    logger: createLogger({ level: 'silent' }),
    probe: () => Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'no video in post' })),
    fetchText: () => Promise.reject(seraError('NETWORK_ERROR', { detail: 'unexpected fetch' })),
    head: (url) => Promise.resolve({ status: 200, url: url.toString() }),
    ...overrides,
  };
}

describe('InstagramProvider', () => {
  it('runs web-api before ytdlp for /p/ posts with a session so mixed carousels keep all photos', async () => {
    let probeCalls = 0;
    let capturedHeaders: Record<string, string> | undefined;

    const context = baseContext(
      {
        probe: () => {
          probeCalls += 1;
          return Promise.resolve({
            id: 'vid',
            title: 'Only video',
            formats: [],
          });
        },
        fetchText: (_url, _maxBytes, options) => {
          capturedHeaders = options?.headers;
          return Promise.resolve({
            url: 'https://www.instagram.com/api/v1/media/3967213292204992434/info/',
            body: JSON.stringify({
              items: [
                {
                  id: 'carousel_1',
                  media_type: 8,
                  user: { username: 'nasa', full_name: 'NASA' },
                  caption: { text: 'Mixed post' },
                  carousel_media: [
                    {
                      id: 's1',
                      media_type: 1,
                      image_versions2: {
                        candidates: [
                          {
                            url: 'https://scontent.cdninstagram.com/v/photo.jpg',
                            width: 1280,
                            height: 1129,
                          },
                        ],
                      },
                    },
                    {
                      id: 's2',
                      media_type: 2,
                      video_duration: 6,
                      video_versions: [
                        {
                          url: 'https://scontent.cdninstagram.com/v/video.mp4',
                          width: 1080,
                          height: 1920,
                        },
                      ],
                      image_versions2: {
                        candidates: [
                          {
                            url: 'https://scontent.cdninstagram.com/v/thumb.jpg',
                            width: 720,
                            height: 1280,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            }),
          });
        },
      },
      { SERA_INSTAGRAM_SESSION_ID: 'sessionid=tok123%3Aabc' },
    );

    const provider = new InstagramProvider(context.config);
    const resolved = await provider.resolve(
      provider.normalize(new URL('https://www.instagram.com/p/DcOX3hWFiey/?img_index=2')),
      context,
    );

    expect(probeCalls).toBe(0);
    expect(resolved.type).toBe('collection');
    expect(resolved.items.map((item) => item.kind)).toEqual(['image', 'video']);
    expect(resolved.authorUrl).toBe('https://www.instagram.com/nasa/');
    expect(capturedHeaders?.['sec-fetch-dest']).toBe('empty');
    expect(capturedHeaders?.['sec-fetch-mode']).toBe('cors');
    expect(capturedHeaders?.['sec-fetch-site']).toBe('same-origin');
    expect(capturedHeaders?.cookie).toBe('sessionid=tok123%3Aabc');
  });

  it('expands mobile /share/ redirects including login next redirects before extracting', async () => {
    let fetchedEndpoint = '';
    const context = baseContext(
      {
        open: () =>
          Promise.resolve({
            status: 302,
            headers: {
              location: 'https://www.instagram.com/accounts/login/?next=%2Fp%2FDcOX3hWFiey%2F',
            },
            body: Readable.from([]),
            url: 'https://www.instagram.com/share/p/BAopaqueToken/',
          }),
        fetchText: (url) => {
          fetchedEndpoint = url.toString();
          return Promise.resolve({
            url: fetchedEndpoint,
            body: JSON.stringify({
              items: [
                {
                  id: 'single_1',
                  media_type: 1,
                  user: { username: 'nasa' },
                  image_versions2: {
                    candidates: [
                      {
                        url: 'https://scontent.cdninstagram.com/v/single.jpg',
                        width: 1280,
                        height: 1129,
                      },
                    ],
                  },
                },
              ],
            }),
          });
        },
      },
      { SERA_INSTAGRAM_SESSION_ID: 'tok123' },
    );

    const provider = new InstagramProvider(context.config);
    const resolved = await provider.resolve(
      provider.normalize(new URL('https://www.instagram.com/share/p/BAopaqueToken/')),
      context,
    );

    expect(fetchedEndpoint).toBe(
      'https://www.instagram.com/api/v1/media/3967213292204992434/info/',
    );
    expect(resolved.url).toBe('https://www.instagram.com/p/DcOX3hWFiey/');
    expect(resolved.items).toHaveLength(1);
    expect(resolved.items[0]?.kind).toBe('image');
  });

  it('uses public embed HTML before oembed in degraded mode without re-running ytdlp', async () => {
    let probeCalls = 0;
    const requestedUrls: string[] = [];
    const context = baseContext({
      allowDegraded: true,
      probe: () => {
        probeCalls += 1;
        return Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'no video' }));
      },
      fetchText: (url) => {
        requestedUrls.push(url.toString());
        return Promise.resolve({
          url: url.toString(),
          body: `
            <div class="Embed">
              <span class="UsernameText">nasa</span>
              <img class="EmbeddedMediaImage"
                src="https://scontent-fra3-2.cdninstagram.com/v/t51/full.jpg"
                srcset="https://scontent-fra3-2.cdninstagram.com/v/t51/full.jpg 1280w,https://scontent-fra3-2.cdninstagram.com/v/t51/small.jpg 640w" />
              <div class="Caption"><a class="CaptionUsername">nasa</a>Space photo</div>
            </div>
          `,
        });
      },
    });

    const provider = new InstagramProvider(context.config);
    const resolved = await provider.resolve(
      new URL('https://www.instagram.com/p/DcOX3hWFiey/'),
      context,
    );

    expect(probeCalls).toBe(0);
    expect(requestedUrls).toEqual(['https://www.instagram.com/p/DcOX3hWFiey/embed/captioned/']);
    expect(resolved.metadata?.source).toBe('embed');
    expect(resolved.items[0]?.width).toBe(1280);
    expect(resolved.items[0]?.plans[0]?.fetch).toEqual({
      via: 'direct',
      url: 'https://scontent-fra3-2.cdninstagram.com/v/t51/full.jpg',
    });
  });

  it('classifies expired sessions and rate limits cleanly', async () => {
    const expiredCtx = baseContext(
      {
        fetchText: () =>
          Promise.resolve({
            url: 'https://www.instagram.com/api/v1/media/3967213292204992434/info/',
            body: JSON.stringify({
              status: 'fail',
              message: 'login_required',
              require_login: true,
            }),
          }),
      },
      { SERA_INSTAGRAM_SESSION_ID: 'expired-token' },
    );

    const provider = new InstagramProvider(expiredCtx.config);
    await expect(
      provider.resolve(new URL('https://www.instagram.com/p/DcOX3hWFiey/'), expiredCtx),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH_REQUIRED' } satisfies Partial<SeraError>);

    const rateLimitedCtx = baseContext(
      {
        fetchText: () => Promise.reject(seraError('NETWORK_ERROR', { detail: 'GET 429' })),
      },
      { SERA_INSTAGRAM_SESSION_ID: 'valid-token' },
    );
    await expect(
      provider.resolve(new URL('https://www.instagram.com/p/DcOX3hWFiey/'), rateLimitedCtx),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' } satisfies Partial<SeraError>);
  });

  it('uses non-SPA agents with curl fallback, compressed HTML parsing, and nested login share redirects', async () => {
    const seenAgents: string[] = [];
    let callCount = 0;

    const context = baseContext(
      {
        open: (target, options) => {
          callCount += 1;
          seenAgents.push(options?.headers?.['user-agent'] ?? '');
          if (callCount === 1) {
            return Promise.resolve({
              status: 200,
              headers: { 'content-type': 'text/html' },
              body: Readable.from(['<html><body><div id="mount_0_0"></div></body></html>']),
              url: target.toString(),
            });
          }
          if (callCount === 2) {
            return Promise.resolve({
              status: 302,
              headers: {
                location:
                  'https://www.instagram.com/accounts/login/?next=%2Fshare%2Fp%2FsecondHop%2F',
              },
              body: Readable.from([]),
              url: target.toString(),
            });
          }
          const html =
            '<html><head><link href="https://www.instagram.com/p/DcOX3hWFiey/" rel="canonical"></head></html>';
          return Promise.resolve({
            status: 200,
            headers: { 'content-encoding': 'gzip' },
            body: Readable.from([gzipSync(Buffer.from(html))]),
            url: target.toString(),
          });
        },
        fetchText: (url) =>
          Promise.resolve({
            url: url.toString(),
            body: JSON.stringify({
              items: [
                {
                  id: 'single_2',
                  media_type: 1,
                  user: { username: 'nasa' },
                  image_versions2: {
                    candidates: [
                      {
                        url: 'https://scontent.cdninstagram.com/v/photo.jpg',
                        width: 1080,
                        height: 1080,
                      },
                    ],
                  },
                },
              ],
            }),
          }),
      },
      { SERA_INSTAGRAM_SESSION_ID: 'tok123' },
    );

    const provider = new InstagramProvider(context.config);
    const resolved = await provider.resolve(
      provider.normalize(new URL('https://www.instagram.com/share/reel/firstHop/')),
      context,
    );

    expect(seenAgents).toEqual([INSTAGRAM_EMBED_AGENT, 'curl/8.7.1', INSTAGRAM_EMBED_AGENT]);
    expect(resolved.url).toBe('https://www.instagram.com/p/DcOX3hWFiey/');
    expect(resolved.items).toHaveLength(1);
  });

  it('never leaks TOO_LARGE from oversized Instagram HTML responses in session, embed, or oembed', async () => {
    const tooLargeSessionCtx = baseContext(
      {
        fetchText: () => Promise.reject(seraError('TOO_LARGE', { detail: 'body exceeded 4MB' })),
      },
      { SERA_INSTAGRAM_SESSION_ID: 'tok123' },
    );
    const providerWithSession = new InstagramProvider(tooLargeSessionCtx.config);
    await expect(
      providerWithSession.resolve(
        new URL('https://www.instagram.com/p/DcOX3hWFiey/'),
        tooLargeSessionCtx,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH_REQUIRED' } satisfies Partial<SeraError>);

    const tooLargeDegradedCtx = baseContext({
      allowDegraded: true,
      fetchText: () => Promise.reject(seraError('TOO_LARGE', { detail: 'body exceeded 256KB' })),
    });
    const providerWithoutSession = new InstagramProvider(tooLargeDegradedCtx.config);
    await expect(
      providerWithoutSession.resolve(
        new URL('https://www.instagram.com/p/DcOX3hWFiey/'),
        tooLargeDegradedCtx,
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_UNAVAILABLE' } satisfies Partial<SeraError>);
  });
});
