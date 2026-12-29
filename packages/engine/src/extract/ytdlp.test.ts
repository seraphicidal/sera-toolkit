import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { seraError, HINTS, MESSAGES } from '../errors.js';
import { silentLogger } from '../logging.js';
import { GenericProvider } from '../providers/generic.js';
import { VimeoProvider } from '../providers/vimeo.js';
import {
  sanitizeFetchHeaders,
  toRequestHeaders,
  type FetchHeaders,
  type ProviderContext,
  type ResolvedMedia,
} from '../providers/types.js';
import { YtdlpProvider } from '../providers/ytdlp-base.js';
import { MediaResolver } from '../resolver.js';
import { EgressGuard } from '../security/egress.js';
import { createSafeDispatcher } from '../security/http.js';
import { downloadDirect } from './direct-download.js';
import {
  assertNotDrmProtected,
  classifyYtdlpFailure,
  compactInfoJson,
  headerArgs,
  MAX_RAW_INFO_JSON_BYTES,
  ytdlpNoProxy,
} from './ytdlp.js';
import { num, str, type YtdlpInfo } from './ytdlp-types.js';

describe('classifyYtdlpFailure', () => {
  const cases: [string, string][] = [
    [
      'ERROR: [youtube] abc: Private video. Sign in if you have been granted access.',
      'PRIVATE_CONTENT',
    ],
    ['ERROR: [instagram] This post is private', 'PRIVATE_CONTENT'],
    [
      'ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.',
      'AGE_RESTRICTED',
    ],
    ['ERROR: This video is DRM protected', 'DRM_PROTECTED'],
    ['ERROR: Protected by FairPlay DRM', 'DRM_PROTECTED'],
    ['ERROR: Widevine key required', 'DRM_PROTECTED'],
    ['ERROR: PlayReady cenc stream cannot be decrypted', 'DRM_PROTECTED'],
    ['ERROR: SAMPLE-AES encrypted_media detected', 'DRM_PROTECTED'],
    ['ERROR: This content is behind a paywall; subscription required', 'PROVIDER_AUTH_REQUIRED'],
    [
      'ERROR: [generic] Sign in to confirm you are not a bot. Use --cookies-from-browser',
      'SOURCE_BLOCKED',
    ],
    [
      'ERROR: [youtube] Xz3UMZvhgeY: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.',
      'SOURCE_BLOCKED',
    ],
    [
      'ERROR: [vimeo] 22439234: Got HTTP Error 403 when using impersonate target "chrome-152:windows-10"',
      'SOURCE_BLOCKED',
    ],
    ['ERROR: [vimeo] 22439234: HTTP Error 403: Your IP may be blocked', 'SOURCE_BLOCKED'],
    [
      'ERROR: [vimeo] 123: The web client only works when logged-in. Use --cookies',
      'LOGIN_REQUIRED',
    ],
    [
      'ERROR: [youtube] abc: The uploader has not made this video available in your country',
      'GEO_RESTRICTED',
    ],
    ['ERROR: [youtube] abc: This live event will begin in 3 hours.', 'LIVE_IN_PROGRESS'],
    ['ERROR: Unable to download webpage: HTTP Error 429: Too Many Requests', 'RATE_LIMITED'],
    ['ERROR: Unsupported URL: https://example.com/page', 'UNSUPPORTED_SOURCE'],
    [
      'ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader',
      'MEDIA_UNAVAILABLE',
    ],
    ['ERROR: unable to download video data: HTTP Error 404: Not Found', 'MEDIA_UNAVAILABLE'],
    ['ERROR: [twitter] 123: Requested format is not available', 'MEDIA_UNAVAILABLE'],
    ['ERROR: [generic] abc: No video formats found', 'MEDIA_UNAVAILABLE'],
    ['ERROR: File is larger than max-filesize (900MB)', 'TOO_LARGE'],
    [
      'ERROR: Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed>',
      'NETWORK_ERROR',
    ],
    [
      'ERROR: [tiktok] Unable to extract webpage video data; please report this issue',
      'PROVIDER_UNAVAILABLE',
    ],
  ];

  it.each(cases)('maps %s', (stderr, expected) => {
    expect(classifyYtdlpFailure(stderr, 1).code).toBe(expected);
  });

  it('tells a blocked server apart from a login wall', () => {
    const blocked = classifyYtdlpFailure(
      'ERROR: [youtube] abc: Sign in to confirm you’re not a bot.',
      1,
    );
    expect(blocked.code).toBe('SOURCE_BLOCKED');
    expect(blocked.message).toBe('This source is blocking this server, not the link.');
    expect(blocked.hint).toMatch(/datacentre/i);
    expect(blocked.retryable).toBe(false);
  });

  it('degrades an unrecognised failure to a provider problem, not a crash', () => {
    const error = classifyYtdlpFailure('ERROR: something nobody has seen before', 1);
    expect(error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(error.httpStatus).toBe(503);
    expect(error.retryable).toBe(true);
  });

  it('keeps the technical detail off the user-facing message', () => {
    const error = classifyYtdlpFailure('ERROR: [youtube] abc: Private video, sign in', 1);
    expect(error.message).not.toContain('youtube');
    expect(error.message).not.toContain('ERROR');
    expect(error.detail).toContain('Private video');
    expect(error.toJobError()).not.toHaveProperty('detail');
  });

  it('is case-insensitive about the extractor’s capitalisation', () => {
    expect(classifyYtdlpFailure('ERROR: PRIVATE VIDEO', 1).code).toBe('PRIVATE_CONTENT');
  });

  it('provides compliant anti-circumvention explanation for DRM_PROTECTED', () => {
    const drmErr = classifyYtdlpFailure('ERROR: Widevine DRM protected', 1);
    expect(drmErr.code).toBe('DRM_PROTECTED');
    expect(drmErr.message).toBe(MESSAGES.DRM_PROTECTED);
    expect(drmErr.message).toContain('Digital Rights Management (DRM)');
    expect(drmErr.hint).toBe(HINTS.DRM_PROTECTED);
    expect(drmErr.hint).toContain('DMCA § 1201');
    expect(drmErr.hint).toContain('§ 95a UrhG');
  });

  it('rejects info objects marked with DRM protection', () => {
    expect(() => assertNotDrmProtected({ id: '1', drm: 'Widevine' } as never)).toThrowError(
      /Digital Rights Management/,
    );
    expect(() =>
      assertNotDrmProtected({
        id: '2',
        formats: [{ format_id: '1', ext: 'mp4', drm: true } as never],
      }),
    ).toThrowError(/Digital Rights Management/);
    expect(() =>
      assertNotDrmProtected({
        id: '3',
        drm: 'none',
        formats: [{ format_id: '1', ext: 'mp4' }],
      } as never),
    ).not.toThrow();
  });
});

describe('field coercion', () => {
  it('treats the NA placeholder as absent', () => {
    expect(num('NA')).toBeUndefined();
    expect(str('NA')).toBeUndefined();
  });

  it('treats none and null as absent', () => {
    expect(str('none')).toBeUndefined();
    expect(str('null')).toBeUndefined();
    expect(str('')).toBeUndefined();
    expect(str(null)).toBeUndefined();
    expect(str(undefined)).toBeUndefined();
  });

  it('reads real values, including numeric strings', () => {
    expect(num(42)).toBe(42);
    expect(num('42')).toBe(42);
    expect(num('42.5')).toBe(42.5);
    expect(str('  hello  ')).toBe('hello');
  });

  it('rejects values that are not finite numbers', () => {
    expect(num(Number.NaN)).toBeUndefined();
    expect(num(Infinity)).toBeUndefined();
    expect(num('abc')).toBeUndefined();
    expect(num(null)).toBeUndefined();
  });

  it('derives NO_PROXY host bypasses for configured YouTube PO token URLs', () => {
    const noProxy = ytdlpNoProxy({
      extractorArgs: [
        'youtube:player_client=web',
        'youtubepot-bgutilhttp:base_url=http://potoken:4416',
      ],
    });
    expect(noProxy).toBeDefined();
    expect(noProxy!.split(',')).toContain('potoken');
  });
});

describe('HTTP header sanitization and yt-dlp header flags', () => {
  it('propagates valid referer, origin, and userAgent flags cleanly', () => {
    const args = headerArgs({
      referer: 'https://video.example/watch/1#frag',
      origin: 'https://video.example/ignored/path',
      userAgent: 'Mozilla/5.0 Chrome/131.0',
    });
    expect(args).toEqual([
      '--referer',
      'https://video.example/watch/1',
      '--add-header',
      'Origin:https://video.example',
      '--user-agent',
      'Mozilla/5.0 Chrome/131.0',
    ]);
  });

  it('drops CRLF injection, unsafe schemes, private IPs, and disallowed headers', () => {
    const sanitized = sanitizeFetchHeaders(
      {
        referer: 'https://ok.example/page\r\nX-Evil: 1',
        origin: 'http://127.0.0.1:8080',
        userAgent: '-malicious\r\nInjected: yes',
        cookie: 'session=secret',
        authorization: 'Bearer leak',
      },
      { allowPrivateAddresses: false, blockedHosts: ['blocked.example'] },
    );
    expect(sanitized).toBeUndefined();

    const blocked = sanitizeFetchHeaders(
      {
        referer: 'https://blocked.example/watch',
        origin: 'file:///etc/passwd',
        userAgent: 'SafeAgent/1.0',
      },
      { allowPrivateAddresses: false, blockedHosts: ['blocked.example'] },
    );
    expect(blocked).toEqual({ userAgent: 'SafeAgent/1.0' });
    expect(toRequestHeaders(blocked)).toEqual({ 'user-agent': 'SafeAgent/1.0' });
  });

  it('forwards sanitized referer, origin, and user-agent in downloadDirect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sera-direct-hdr-'));
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const server = createServer((req, res) => {
      seenHeaders = req.headers;
      if (req.headers.referer !== `http://127.0.0.1:${String(port)}/watch`) {
        res.writeHead(403).end('missing referer');
        return;
      }
      res.writeHead(200, { 'content-type': 'video/mp4' }).end(Buffer.from('00000018ftypmp42'));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const port = (server.address() as { port: number }).port;
    const dispatcher = createSafeDispatcher({ allowPrivateAddresses: true });

    try {
      const result = await downloadDirect({
        url: `http://127.0.0.1:${String(port)}/video.mp4`,
        destination: join(dir, 'video.mp4'),
        dispatcher,
        maxBytes: 1024 * 1024,
        timeoutMs: 5000,
        allowPrivateAddresses: true,
        headers: {
          referer: `http://127.0.0.1:${String(port)}/watch`,
          origin: `http://127.0.0.1:${String(port)}`,
          userAgent: 'SeraTestAgent/2.0',
        },
      });
      expect(result.bytes).toBeGreaterThan(0);
      expect(seenHeaders.referer).toBe(`http://127.0.0.1:${String(port)}/watch`);
      expect(seenHeaders.origin).toBe(`http://127.0.0.1:${String(port)}`);
      expect(seenHeaders['user-agent']).toBe('SeraTestAgent/2.0');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('remuxes non-standard video containers and builds fallback plans for unusual HLS format ids', async () => {
    const cfg = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    class TestProvider extends YtdlpProvider {
      readonly id = 'test';
      readonly label = 'Test';
      readonly hosts = ['example.com'];
      protected override requestHeaders(): FetchHeaders {
        return { referer: 'https://example.com/page' };
      }
    }

    const flvInfo: YtdlpInfo = {
      id: 'flv1',
      title: 'FLV Clip',
      ext: 'flv',
      formats: [
        {
          format_id: 'flv-480',
          ext: 'flv',
          protocol: 'https',
          vcodec: 'avc1.4d401e',
          acodec: 'mp4a.40.2',
          width: 854,
          height: 480,
          tbr: 900,
        },
      ],
    };

    const weirdHlsInfo: YtdlpInfo = {
      id: 'hls1',
      title: 'Weird HLS',
      ext: 'mp4',
      formats: [
        {
          format_id: 'hls-1080 (en)',
          ext: 'ts',
          protocol: 'm3u8_native',
          url: 'https://cdn.example.com/1080.m3u8',
        },
      ],
    };

    const makeCtx = (info: YtdlpInfo): ProviderContext => ({
      config: cfg,
      logger: silentLogger(),
      probe: () => Promise.resolve(info),
      fetchText: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    });

    const flvMedia = await new TestProvider().resolve(
      new URL('https://example.com/v1'),
      makeCtx(flvInfo),
    );
    const flvPlan = flvMedia.items[0]!.plans.find((p) => p.kind === 'video')!;
    expect(flvPlan.fetch).toMatchObject({
      via: 'ytdlp',
      selector: 'flv-480',
      remux: 'mp4',
      headers: { referer: 'https://example.com/page' },
    });

    const hlsMedia = await new TestProvider().resolve(
      new URL('https://example.com/v2'),
      makeCtx(weirdHlsInfo),
    );
    const hlsPlan = hlsMedia.items[0]!.plans.find((p) => p.kind === 'video')!;
    expect(hlsPlan.fetch).toMatchObject({
      via: 'ytdlp',
      selector: 'bestvideo+bestaudio/best',
      merge: 'mp4',
      headers: { referer: 'https://example.com/page' },
    });
  });

  it('sends https://vimeo.com/ as default Referer on VimeoProvider and preserves custom referers', async () => {
    const cfg = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const vimeo = new VimeoProvider();
    const capturedHeaders: (FetchHeaders | undefined)[] = [];
    const sampleInfo: YtdlpInfo = {
      id: '22439234',
      title: 'The Mountain',
      ext: 'mp4',
      formats: [
        {
          format_id: 'hls-1080',
          ext: 'mp4',
          protocol: 'https',
          vcodec: 'avc1.640028',
          acodec: 'mp4a.40.2',
          width: 1920,
          height: 1080,
          tbr: 4000,
        },
      ],
    };

    const makeCtx = (referer?: string): ProviderContext => ({
      config: cfg,
      logger: silentLogger(),
      ...(referer ? { referer } : {}),
      probe: (_url, options) => {
        capturedHeaders.push(options?.headers);
        return Promise.resolve(sampleInfo);
      },
      fetchText: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    });

    const normalized = vimeo.normalize(new URL('https://vimeo.com/22439234'));
    const defaultMedia = await vimeo.resolve(normalized, makeCtx());
    expect(capturedHeaders[0]).toEqual({ referer: 'https://vimeo.com/' });
    expect(defaultMedia.items[0]?.plans[0]?.fetch).toMatchObject({
      headers: { referer: 'https://vimeo.com/' },
    });

    const customMedia = await vimeo.resolve(normalized, makeCtx('https://embed.example/post'));
    expect(capturedHeaders[1]).toEqual({ referer: 'https://embed.example/post' });
    expect(customMedia.items[0]?.plans[0]?.fetch).toMatchObject({
      headers: { referer: 'https://embed.example/post' },
    });
  });
});

describe('GenericProvider universal extraction waterfall', () => {
  const baseCfg = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
  const provider = new GenericProvider();

  it('never lets og:image short-circuit yt-dlp video resolution', async () => {
    let probed = false;
    const context: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: 'User-agent: *\nAllow: /', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><head><title>Watch</title><meta property="og:image" content="/poster.jpg"></head><body></body></html>',
          url: target.toString(),
        });
      },
      probe: () => {
        probed = true;
        return Promise.resolve({
          id: 'vid1',
          title: 'Real Video',
          ext: 'mp4',
          formats: [
            {
              format_id: '720',
              ext: 'mp4',
              protocol: 'https',
              vcodec: 'avc1.4d401f',
              acodec: 'mp4a.40.2',
              width: 1280,
              height: 720,
            },
          ],
        });
      },
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(new URL('https://site.example/watch/1'), context);
    expect(probed).toBe(true);
    expect(media.items[0]?.kind).toBe('video');
    expect(media.items[0]?.plans.some((p) => p.label === '720p')).toBe(true);
  });

  it('falls back to og:image only when no playable video exists in any tier', async () => {
    const context: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><head><title>Photo</title><meta property="og:image" content="https://site.example/photo.jpg"></head></html>',
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'no video' })),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(new URL('https://site.example/photo'), context);
    expect(media.items[0]?.kind).toBe('image');
    expect(media.items[0]?.plans[0]?.fetch).toMatchObject({
      via: 'direct',
      url: 'https://site.example/photo.jpg',
    });
  });

  it('inspects direct HLS manifests into multi-quality plans and refuses DRM manifests', async () => {
    const hlsMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
      '1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
      '720.m3u8',
    ].join('\n');

    const hlsContext: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        if (target.pathname.endsWith('master.m3u8')) {
          return Promise.resolve({ body: hlsMaster, url: target.toString() });
        }
        return Promise.resolve({
          body: '#EXTM3U\n#EXTINF:10.0,\nseg0.ts\n#EXT-X-ENDLIST\n',
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(
      new URL('https://cdn.example/video/master.m3u8'),
      hlsContext,
    );
    const videoLabels = media.items[0]!.plans.filter((p) => p.kind === 'video').map((p) => p.label);
    expect(videoLabels).toEqual(['1080p', '720p']);
    expect(media.items[0]!.plans.some((p) => p.kind === 'audio' && p.container === 'mp3')).toBe(
      true,
    );
    expect(media.items[0]!.subtitles).toEqual([{ lang: 'en', label: 'English', auto: false }]);

    const drmContext: ProviderContext = {
      ...hlsContext,
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay.key"\n#EXTINF:4.0,\nseg.ts\n',
          url: target.toString(),
        });
      },
    };
    await expect(
      provider.resolve(new URL('https://cdn.example/video/drm.m3u8'), drmContext),
    ).rejects.toMatchObject({ code: 'DRM_PROTECTED' });
  });

  it('delegates embedded built-in provider iframes and rewraps target onto generic', async () => {
    let delegatedUrl: string | undefined;
    const context: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><head><title>Blog</title><meta property="og:image" content="/thumb.jpg"></head><body><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe></body></html>',
          url: target.toString(),
        });
      },
      resolveEmbedded: (target) => {
        delegatedUrl = target.toString();
        const delegated: ResolvedMedia = {
          provider: 'youtube',
          providerLabel: 'YouTube',
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          type: 'single',
          title: 'Embedded YT',
          items: [
            {
              index: 0,
              kind: 'video',
              plans: [
                {
                  kind: 'video',
                  container: 'mp4',
                  label: '1080p',
                  height: 1080,
                  requiresConversion: false,
                  recommended: true,
                  fetch: { via: 'ytdlp', selector: '137+140', merge: 'mp4' },
                },
              ],
            },
          ],
        };
        return Promise.resolve(delegated);
      },
      probe: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(new URL('https://blog.example/post/1'), context);
    expect(delegatedUrl).toContain('youtube.com');
    expect(media.provider).toBe('generic');
    expect(media.url).toBe('https://blog.example/post/1');
    expect(media.items[0]?.plans[0]?.fetch).toMatchObject({
      via: 'ytdlp',
      selector: '137+140',
      target: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
  });

  it('uses browser sniffer tier on JS SPAs and refuses DRM observed in browser', async () => {
    const sniffCfg = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_BROWSER_SNIFF: 'true',
    });
    const makeSpaContext = (
      sniffResult: Awaited<ReturnType<NonNullable<ProviderContext['sniffPage']>>>,
    ): ProviderContext => ({
      config: sniffCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><head><title>SPA</title><meta property="og:image" content="/poster.jpg"></head><body><div id="root"></div></body></html>',
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'spa' })),
      head: () => Promise.reject(new Error('unused')),
      sniffPage: () => Promise.resolve(sniffResult),
    });

    const media = await provider.resolve(
      new URL('https://spa.example/watch'),
      makeSpaContext({
        title: 'Rendered SPA Video',
        drmProtected: false,
        media: [
          {
            url: 'https://cdn.spa.example/stream/clip.mp4',
            kind: 'video',
            format: 'progressive',
            mimeType: 'video/mp4',
            headers: {
              referer: 'https://spa.example/watch',
              origin: 'https://spa.example',
              userAgent: 'Chromium/131',
            },
            source: 'network',
          },
        ],
        embeds: [],
      }),
    );
    expect(media.title).toBe('Rendered SPA Video');
    expect(media.metadata?.discoveredFrom).toBe('browser-sniffer');
    expect(media.items[0]?.plans[0]?.fetch).toEqual({
      via: 'direct',
      url: 'https://cdn.spa.example/stream/clip.mp4',
      headers: {
        referer: 'https://spa.example/watch',
        origin: 'https://spa.example',
        userAgent: 'Chromium/131',
      },
    });

    await expect(
      provider.resolve(
        new URL('https://spa.example/drm'),
        makeSpaContext({
          drmProtected: true,
          media: [],
          embeds: [],
        }),
      ),
    ).rejects.toMatchObject({ code: 'DRM_PROTECTED' });
  });

  it('sanitizes remote node fetch headers in MediaResolver.validateRemoteMedia', async () => {
    const remoteCfg = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_EXTRACTION_PREFER_NODES: 'true',
    });
    const resolver = new MediaResolver({
      config: remoteCfg,
      logger: silentLogger(),
      egress: new EgressGuard({
        resolve: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
      }),
      probe: () => Promise.reject(new Error('force remote')),
      remoteBackends: () => [
        {
          id: 'residential',
          kind: 'remote',
          networkClass: 'residential',
          providers: ['generic'],
          isHealthy: () => true,
          resolve: () =>
            Promise.resolve({
              provider: 'generic',
              providerLabel: 'Web page',
              url: 'https://remote.example/video',
              type: 'single',
              title: 'Remote',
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
                      fetch: {
                        via: 'direct',
                        url: 'https://cdn.remote.example/v.mp4',
                        headers: {
                          referer: 'https://remote.example/video',
                          origin: 'http://127.0.0.1:9999',
                          userAgent: 'Bad\r\nX-Injected: 1',
                        },
                      },
                    },
                  ],
                },
              ],
            }),
        },
      ],
    });

    try {
      const resolved = await resolver.resolveCanonical(
        new URL('https://remote.example/video'),
        'generic',
      );
      expect(resolved.items[0]?.plans[0]?.fetch).toEqual({
        via: 'direct',
        url: 'https://cdn.remote.example/v.mp4',
        headers: {
          referer: 'https://remote.example/video',
        },
      });
    } finally {
      await resolver.close();
    }
  });

  it('falls back past non-fatal yt-dlp errors to HTML, browser sniffer, and static image tiers while rethrowing fatal errors', async () => {
    for (const code of [
      'PROVIDER_UNAVAILABLE',
      'SOURCE_BLOCKED',
      'NETWORK_ERROR',
      'UNSUPPORTED_SOURCE',
      'MEDIA_UNAVAILABLE',
    ] as const) {
      const ytdlpHostContext: ProviderContext = {
        config: baseCfg,
        logger: silentLogger(),
        fetchText: (target) => {
          if (target.pathname === '/robots.txt') {
            return Promise.resolve({ body: '', url: target.toString() });
          }
          return Promise.resolve({
            body: '<html><head><title>Streamable Clip</title></head><body><video src="https://cdn.streamable.example/fallback.mp4"></video></body></html>',
            url: target.toString(),
          });
        },
        probe: () => Promise.reject(seraError(code, { detail: `simulated ${code}` })),
        head: () => Promise.reject(new Error('unused')),
      };
      const resolved = await provider.resolve(
        new URL('https://streamable.com/abc123'),
        ytdlpHostContext,
      );
      expect(resolved.items[0]?.plans[0]?.fetch).toMatchObject({
        via: 'direct',
        url: 'https://cdn.streamable.example/fallback.mp4',
      });
    }

    const sniffCfg = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_BROWSER_SNIFF: 'true',
    });
    const browserFallbackContext: ProviderContext = {
      config: sniffCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><head><title>SPA</title></head><body><div id="app"></div></body></html>',
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(seraError('SOURCE_BLOCKED', { detail: 'bot challenge' })),
      head: () => Promise.reject(new Error('unused')),
      sniffPage: () =>
        Promise.resolve({
          title: 'Sniffed After yt-dlp Block',
          drmProtected: false,
          media: [
            {
              url: 'https://cdn.spa.example/video.mp4',
              kind: 'video',
              format: 'progressive',
              mimeType: 'video/mp4',
              source: 'network',
            },
          ],
          embeds: [],
        }),
    };
    const sniffResolved = await provider.resolve(
      new URL('https://generic-spa.example/watch'),
      browserFallbackContext,
    );
    expect(sniffResolved.metadata?.discoveredFrom).toBe('browser-sniffer');

    for (const fatal of ['CANCELLED', 'BLOCKED_ADDRESS', 'TIMEOUT'] as const) {
      const fatalContext: ProviderContext = {
        config: baseCfg,
        logger: silentLogger(),
        fetchText: (target) => {
          if (target.pathname === '/robots.txt') {
            return Promise.resolve({ body: '', url: target.toString() });
          }
          return Promise.resolve({
            body: '<html><head><meta property="og:image" content="https://site.example/img.jpg"></head></html>',
            url: target.toString(),
          });
        },
        probe: () => Promise.reject(seraError(fatal, { detail: `fatal ${fatal}` })),
        head: () => Promise.reject(new Error('unused')),
      };
      await expect(
        provider.resolve(new URL('https://site.example/fatal'), fatalContext),
      ).rejects.toMatchObject({ code: fatal });
    }

    const drmFallbackContext: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><head><meta property="og:image" content="https://site.example/poster.jpg"></head><body></body></html>',
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(seraError('DRM_PROTECTED', { detail: 'widevine' })),
      head: () => Promise.reject(new Error('unused')),
    };
    await expect(
      provider.resolve(new URL('https://site.example/ytdlp-drm'), drmFallbackContext),
    ).rejects.toMatchObject({ code: 'DRM_PROTECTED' });
  });

  it('marks live HLS master playlists with isLive true so LIVE_IN_PROGRESS is enforced', async () => {
    const context: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        if (target.pathname.endsWith('master.m3u8')) {
          return Promise.resolve({
            body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nlive720.m3u8\n',
            url: target.toString(),
          });
        }
        return Promise.resolve({
          body: '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg1.ts\n',
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(
      new URL('https://live.example/stream/master.m3u8'),
      context,
    );
    expect(media.items[0]?.isLive).toBe(true);
  });

  it('keeps static HTML DRM hint strictly as a final fallback after yt-dlp and browser sniffing', async () => {
    const staticDrmHtml = [
      '<html><head><title>Player Page</title><meta property="og:image" content="https://site.example/poster.jpg"></head>',
      '<body><script>navigator.requestMediaKeySystemAccess("com.widevine.alpha", []);</script></body></html>',
    ].join('');

    let ytdlpCalled = false;
    const ytdlpWinsContext: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({ body: staticDrmHtml, url: target.toString() });
      },
      probe: () => {
        ytdlpCalled = true;
        return Promise.resolve({
          id: 'pub-1',
          title: 'Public Video Despite EME Script',
          ext: 'mp4',
          formats: [
            {
              format_id: '720',
              ext: 'mp4',
              protocol: 'https',
              vcodec: 'avc1.4d401f',
              acodec: 'mp4a.40.2',
              width: 1280,
              height: 720,
            },
          ],
        });
      },
      head: () => Promise.reject(new Error('unused')),
    };

    const ytdlpResolved = await provider.resolve(
      new URL('https://site.example/public-with-eme'),
      ytdlpWinsContext,
    );
    expect(ytdlpCalled).toBe(true);
    expect(ytdlpResolved.items[0]?.kind).toBe('video');

    const sniffCfg = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_BROWSER_SNIFF: 'true',
    });
    let sniffCalled = false;
    const browserWinsContext: ProviderContext = {
      config: sniffCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({ body: staticDrmHtml, url: target.toString() });
      },
      probe: () => Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'no extractor' })),
      head: () => Promise.reject(new Error('unused')),
      sniffPage: () => {
        sniffCalled = true;
        return Promise.resolve({
          title: 'Clear Browser Stream',
          drmProtected: false,
          media: [
            {
              url: 'https://cdn.site.example/clear.mp4',
              kind: 'video',
              format: 'progressive',
              mimeType: 'video/mp4',
              source: 'network',
            },
          ],
          embeds: [],
        });
      },
    };

    const browserResolved = await provider.resolve(
      new URL('https://site.example/spa-with-eme'),
      browserWinsContext,
    );
    expect(sniffCalled).toBe(true);
    expect(browserResolved.metadata?.discoveredFrom).toBe('browser-sniffer');

    const nothingFoundContext: ProviderContext = {
      config: sniffCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({ body: staticDrmHtml, url: target.toString() });
      },
      probe: () => Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'no extractor' })),
      head: () => Promise.reject(new Error('unused')),
      sniffPage: () => Promise.resolve({ drmProtected: false, media: [], embeds: [] }),
    };

    await expect(
      provider.resolve(new URL('https://site.example/true-static-drm'), nothingFoundContext),
    ).rejects.toMatchObject({ code: 'DRM_PROTECTED' });
  });

  it('marks delegated multi-item collections with isCollectionTarget so playlist items stay addressable', async () => {
    const context: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><body><iframe src="https://www.youtube.com/embed/videoseries?list=PL99"></iframe></body></html>',
          url: target.toString(),
        });
      },
      resolveEmbedded: () =>
        Promise.resolve({
          provider: 'youtube',
          providerLabel: 'YouTube',
          url: 'https://www.youtube.com/playlist?list=PL99',
          type: 'collection',
          title: 'Embedded Playlist',
          items: [
            {
              index: 0,
              kind: 'video',
              plans: [
                {
                  kind: 'video',
                  container: 'mp4',
                  label: '720p',
                  height: 720,
                  requiresConversion: false,
                  recommended: true,
                  fetch: { via: 'ytdlp', selector: '22' },
                },
              ],
            },
            {
              index: 1,
              kind: 'video',
              plans: [
                {
                  kind: 'video',
                  container: 'mp4',
                  label: '720p',
                  height: 720,
                  requiresConversion: false,
                  recommended: true,
                  fetch: { via: 'ytdlp', selector: '22' },
                },
              ],
            },
          ],
        }),
      probe: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(new URL('https://blog.example/playlist-embed'), context);
    expect(media.metadata?.isCollectionTarget).toBe(true);
    expect(media.items[1]?.plans[0]?.fetch).toMatchObject({
      via: 'ytdlp',
      target: 'https://www.youtube.com/playlist?list=PL99',
    });
  });

  it('validates candidate URLs with validateProviderUrl when context.allowUrl is omitted', async () => {
    const strictCfg = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_ALLOW_PRIVATE_ADDRESSES: 'false',
      SERA_BLOCKED_HOSTS: 'banned-media.example',
    });

    const context: ProviderContext = {
      config: strictCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({
          body: [
            '<html><head><meta property="og:image" content="http://169.254.169.254/latest.jpg"></head><body>',
            '<video src="http://127.0.0.1/internal.mp4"></video>',
            '<video src="https://banned-media.example/nope.mp4"></video>',
            '<video src="https://public-cdn.example/good.mp4"></video>',
            '</body></html>',
          ].join(''),
          url: target.toString(),
        });
      },
      probe: () => Promise.reject(seraError('UNSUPPORTED_SOURCE', { detail: 'no' })),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(new URL('https://public-site.example/page'), context);
    expect(media.items).toHaveLength(1);
    expect(media.items[0]?.plans[0]?.fetch).toMatchObject({
      via: 'direct',
      url: 'https://public-cdn.example/good.mp4',
    });
    expect(media.thumbnailUrl).toBeUndefined();
  });

  it('selects webm for VP9+Opus and mkv for H.264+Opus DASH manifests', async () => {
    const dashXml = [
      '<?xml version="1.0"?>',
      '<MPD mediaPresentationDuration="PT30S">',
      '<Period>',
      '<AdaptationSet mimeType="video/mp4">',
      '<Representation id="v1" width="1920" height="1080" bandwidth="4000000" codecs="avc1.640028"/>',
      '<Representation id="v2" width="1280" height="720" bandwidth="2000000" codecs="vp09.00.40.08"/>',
      '</AdaptationSet>',
      '<AdaptationSet mimeType="audio/webm">',
      '<Representation id="a1" bandwidth="128000" codecs="opus"/>',
      '</AdaptationSet>',
      '</Period>',
      '</MPD>',
    ].join('');

    const dashContext: ProviderContext = {
      config: baseCfg,
      logger: silentLogger(),
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({ body: '', url: target.toString() });
        }
        return Promise.resolve({ body: dashXml, url: target.toString() });
      },
      probe: () => Promise.reject(new Error('unused')),
      head: () => Promise.reject(new Error('unused')),
    };

    const media = await provider.resolve(
      new URL('https://cdn.example/video/manifest.mpd'),
      dashContext,
    );
    const videoPlans = media.items[0]!.plans.filter((p) => p.kind === 'video');
    expect(videoPlans[0]).toMatchObject({
      label: '1080p',
      container: 'mkv',
      fetch: { merge: 'mkv' },
    });
    expect(videoPlans[1]).toMatchObject({
      label: '720p',
      container: 'webm',
      fetch: { merge: 'webm' },
    });
  });
});

describe('compactInfoJson', () => {
  it('strips bloat fields and storyboard formats without mutating the original object', () => {
    expect(MAX_RAW_INFO_JSON_BYTES).toBe(2 * 1024 * 1024);

    const raw = {
      id: 'vid123',
      title: 'Compact Me',
      webpage_url: 'https://www.youtube.com/watch?v=vid123',
      description: 'x'.repeat(20_000),
      thumbnails: [{ url: 'https://i.ytimg.com/1.jpg' }],
      heatmap: [{ start_time: 0, end_time: 10, value: 0.5 }],
      chapters: [{ start_time: 0, end_time: 60, title: 'Intro' }],
      comments: [{ id: 'c1', text: 'first' }],
      tags: ['tag1', 'tag2'],
      formats: [
        { format_id: 'sb0', ext: 'mhtml', protocol: 'mhtml' },
        { format_id: '137', ext: 'mp4', protocol: 'https', height: 1080 },
      ],
      requested_formats: [{ format_id: '137', ext: 'mp4' }],
      subtitles: { en: [{ ext: 'vtt', url: 'https://example.com/en.vtt' }] },
      automatic_captions: { en: [{ ext: 'vtt', url: 'https://example.com/auto.vtt' }] },
      entries: [
        {
          id: 'e1',
          description: 'nested bloat',
          thumbnails: [{ url: 'https://i.ytimg.com/e1.jpg' }],
          formats: [
            { format_id: 'sb1', ext: 'mhtml', protocol: 'mhtml' },
            { format_id: '140', ext: 'm4a', protocol: 'https' },
          ],
        },
      ],
    };

    const compacted = compactInfoJson(raw);
    expect(compacted).toBeDefined();
    const parsed = JSON.parse(compacted!) as Record<string, unknown>;
    expect(parsed.id).toBe('vid123');
    expect(parsed.description).toBeUndefined();
    expect(parsed.thumbnails).toBeUndefined();
    expect(parsed.heatmap).toBeUndefined();
    expect(parsed.chapters).toBeUndefined();
    expect(parsed.comments).toBeUndefined();
    expect(parsed.tags).toBeUndefined();
    expect(parsed.formats).toEqual([
      { format_id: '137', ext: 'mp4', protocol: 'https', height: 1080 },
    ]);
    expect(parsed.requested_formats).toEqual([{ format_id: '137', ext: 'mp4' }]);
    expect(parsed.subtitles).toEqual(raw.subtitles);
    expect(parsed.automatic_captions).toEqual(raw.automatic_captions);
    const entries = parsed.entries as Record<string, unknown>[];
    expect(entries[0]?.description).toBeUndefined();
    expect(entries[0]?.thumbnails).toBeUndefined();
    expect(entries[0]?.formats).toEqual([{ format_id: '140', ext: 'm4a', protocol: 'https' }]);
    expect(raw.description.length).toBe(20_000);
    expect(raw.formats).toHaveLength(2);
  });

  it('trims automatic_captions when payload exceeds maxBytes and returns undefined if still too large', () => {
    const bigAutoCaptions: Record<string, readonly { ext: string; url: string }[]> = {
      'en-orig': [{ ext: 'vtt', url: 'https://example.com/en-orig.vtt' }],
    };
    for (let i = 0; i < 40; i += 1) {
      bigAutoCaptions[`lang${String(i)}`] = [{ ext: 'vtt', url: 'x'.repeat(200) }];
    }
    const info: YtdlpInfo = {
      id: 'big-auto',
      language: 'en',
      formats: [{ format_id: '137', ext: 'mp4', protocol: 'https' }],
      automatic_captions: bigAutoCaptions,
    };

    const trimmed = compactInfoJson(info, 1024);
    expect(trimmed).toBeDefined();
    const parsed = JSON.parse(trimmed!) as { automatic_captions?: Record<string, unknown> };
    expect(Object.keys(parsed.automatic_captions ?? {})).toEqual(['en-orig']);

    const oversized = {
      id: 'huge',
      formats: [{ format_id: '1', url: 'a'.repeat(5000) }],
    };
    expect(compactInfoJson(oversized, 1024)).toBeUndefined();
  });
});
