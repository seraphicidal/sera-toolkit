import { describe, expect, it, vi } from 'vitest';
import { seraError } from '../errors.js';
import { classifyEmbedUrl, parseOembedJson, resolveEmbeddedMedia } from './embeds.js';
import type { DiscoveredEmbed } from './html.js';

describe('classifyEmbedUrl', () => {
  it('classifies and canonicalizes built-in SERA video providers', () => {
    expect(classifyEmbedUrl('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0')).toEqual({
      kind: 'builtin-provider',
      providerId: 'youtube',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      host: 'youtube-nocookie.com',
    });

    expect(classifyEmbedUrl('https://youtu.be/abc123XYZ?list=PL42')).toEqual({
      kind: 'builtin-provider',
      providerId: 'youtube',
      canonicalUrl: 'https://www.youtube.com/watch?v=abc123XYZ&list=PL42',
      host: 'youtu.be',
    });

    expect(classifyEmbedUrl('https://player.vimeo.com/video/123456789?h=abcdef')).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'vimeo',
      canonicalUrl: 'https://player.vimeo.com/video/123456789?h=abcdef',
    });

    expect(classifyEmbedUrl('https://geo.dailymotion.com/player.html?video=x8abcde')).toMatchObject(
      {
        kind: 'builtin-provider',
        providerId: 'dailymotion',
        canonicalUrl: 'https://www.dailymotion.com/video/x8abcde',
      },
    );

    expect(
      classifyEmbedUrl('https://player.twitch.tv/?video=v987654&parent=example.com'),
    ).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'twitch',
      canonicalUrl: 'https://www.twitch.tv/videos/987654',
    });

    expect(
      classifyEmbedUrl('https://clips.twitch.tv/embed?clip=CoolClipSlug&parent=example.com'),
    ).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'twitch',
      canonicalUrl: 'https://clips.twitch.tv/CoolClipSlug',
    });

    expect(classifyEmbedUrl('https://www.tiktok.com/embed/v2/7123456789012345678')).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'tiktok',
      canonicalUrl: 'https://www.tiktok.com/video/7123456789012345678',
    });

    expect(
      classifyEmbedUrl('https://platform.twitter.com/embed/Tweet.html?id=1234567890'),
    ).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'twitter',
      canonicalUrl: 'https://x.com/i/status/1234567890',
    });

    expect(
      classifyEmbedUrl(
        'https://www.facebook.com/plugins/video.php?href=https%3A%2F%2Fwww.facebook.com%2Fwatch%2F%3Fv%3D12345',
      ),
    ).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'facebook',
      canonicalUrl: 'https://www.facebook.com/watch/?v=12345',
    });

    expect(
      classifyEmbedUrl(
        'https://www.facebook.com/plugins/video.php?href=https%3A%2F%2Fevil.com%2Fx',
      ),
    ).toMatchObject({
      kind: 'builtin-provider',
      providerId: 'facebook',
      canonicalUrl: 'https://www.facebook.com/plugins/video.php?href=https%3A%2F%2Fevil.com%2Fx',
    });
  });

  it('classifies known yt-dlp embed hosts and PeerTube instances', () => {
    expect(classifyEmbedUrl('https://streamable.com/e/abc123')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'streamable',
      canonicalUrl: 'https://streamable.com/abc123',
    });

    expect(classifyEmbedUrl('https://www.loom.com/embed/abcdef123456')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'loom',
      canonicalUrl: 'https://www.loom.com/share/abcdef123456',
    });

    expect(classifyEmbedUrl('https://fast.wistia.net/embed/iframe/xyz123')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'wistia',
    });

    expect(classifyEmbedUrl('https://rumble.com/embed/v4abcd/')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'rumble',
    });

    expect(classifyEmbedUrl('https://iframe.videodelivery.net/9f8e7d6c5b4a')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'cloudflarestream',
    });

    expect(
      classifyEmbedUrl('https://customer-abc123.cloudflarestream.com/video1/iframe'),
    ).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'cloudflarestream',
    });

    expect(classifyEmbedUrl('https://player.mux.com/playback-id-1')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'mux',
    });

    expect(classifyEmbedUrl('https://iframe.mediadelivery.net/embed/12345/uuid-1')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'bunny',
    });

    expect(classifyEmbedUrl('https://content.jwplatform.com/players/abc-def.html')).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'jwplatform',
    });

    expect(
      classifyEmbedUrl('https://players.brightcove.net/12345/default_default/index.html'),
    ).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'brightcove',
    });

    expect(
      classifyEmbedUrl('https://player.bilibili.com/player.html?bvid=BV1xx411c7mD'),
    ).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'bilibili',
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    });

    expect(
      classifyEmbedUrl(
        'https://video.fediverse.example/videos/embed/a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      ),
    ).toMatchObject({
      kind: 'ytdlp-host',
      providerId: 'peertube',
      canonicalUrl:
        'https://video.fediverse.example/videos/watch/a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    });

    expect(classifyEmbedUrl('https://player.customsite.example/embed/42')).toMatchObject({
      kind: 'generic',
      canonicalUrl: 'https://player.customsite.example/embed/42',
    });
  });
});

describe('parseOembedJson', () => {
  const oembedUrl = new URL('https://api.example.com/oembed?format=json');
  const parentUrl = new URL('https://blog.example.com/article/1');

  it('parses iframe html, video_url, and metadata from oEmbed JSON', () => {
    const parsed = parseOembedJson(
      JSON.stringify({
        type: 'video',
        title: 'Demo Video',
        author_name: 'Jane Doe',
        thumbnail_url: 'https://cdn.example.com/thumb.jpg',
        video_url: 'https://cdn.example.com/direct.mp4',
        width: 1280,
        height: 720,
        html: '<iframe src="https://player.example.com/embed/99" width="640" height="360"></iframe>',
      }),
      oembedUrl,
      parentUrl,
    );

    expect(parsed).toMatchObject({
      type: 'video',
      title: 'Demo Video',
      author: 'Jane Doe',
      thumbnail: 'https://cdn.example.com/thumb.jpg',
    });
    expect(parsed?.media).toEqual([
      {
        url: 'https://cdn.example.com/direct.mp4',
        kind: 'video',
        source: 'oembed',
        width: 1280,
        height: 720,
        referer: parentUrl.toString(),
        headers: { referer: parentUrl.toString() },
      },
    ]);
    expect(parsed?.embeds).toEqual([
      {
        url: 'https://player.example.com/embed/99',
        source: 'iframe',
        width: 640,
        height: 360,
        title: 'Demo Video',
        referer: parentUrl.toString(),
      },
    ]);
  });

  it('returns undefined on invalid JSON', () => {
    expect(parseOembedJson('{bad', oembedUrl, parentUrl)).toBeUndefined();
    expect(parseOembedJson('[]', oembedUrl, parentUrl)).toBeUndefined();
  });
});

describe('resolveEmbeddedMedia', () => {
  const pageUrl = new URL('https://blog.example.com/post/42');

  it('delegates known providers without fetching them and fetches generic iframes with parent Referer', async () => {
    const fetchText = vi.fn(
      async (
        url: URL,
        _maxBytes?: number,
        opts?: { readonly headers?: Readonly<Record<string, string>> },
      ) => {
        if (url.toString() === 'https://player.example.com/frame/1') {
          expect(opts?.headers?.referer).toBe(pageUrl.toString());
          return {
            url: url.toString(),
            body: '<html><body><video src="https://cdn.example.com/stream.m3u8"></video></body></html>',
          };
        }
        throw new Error(`unexpected fetch: ${url.toString()}`);
      },
    );

    const embeds: DiscoveredEmbed[] = [
      { url: 'https://www.youtube.com/embed/dQw4w9WgXcQ', source: 'iframe', title: 'YT' },
      { url: 'https://player.example.com/frame/1', source: 'iframe' },
    ];

    const result = await resolveEmbeddedMedia(embeds, pageUrl, { fetchText });

    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(result.delegatedEmbeds).toEqual([
      {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        originalUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
        kind: 'builtin-provider',
        providerId: 'youtube',
        source: 'iframe',
        referer: pageUrl.toString(),
        headers: { referer: pageUrl.toString() },
        title: 'YT',
      },
    ]);
    expect(result.media).toEqual([
      {
        url: 'https://cdn.example.com/stream.m3u8',
        kind: 'video',
        source: 'iframe',
        referer: 'https://player.example.com/frame/1',
        headers: { referer: 'https://player.example.com/frame/1' },
      },
    ]);
    expect(result.drmProtected).toBe(false);
  });

  it('enforces maxDepth, cycle detection, and maxEmbedsPerPage limits', async () => {
    const pages: Record<string, string> = {
      'https://embed.example.com/level1':
        '<iframe src="https://embed.example.com/level2"></iframe><iframe src="https://blog.example.com/post/42"></iframe>',
      'https://embed.example.com/level2':
        '<iframe src="https://embed.example.com/level1"></iframe><iframe src="https://embed.example.com/level3"></iframe><video src="https://cdn.example.com/l2.mp4"></video>',
      'https://embed.example.com/level3':
        '<video src="https://cdn.example.com/should-not-fetch.mp4"></video>',
    };

    const fetchText = vi.fn(async (url: URL) => ({
      url: url.toString(),
      body: pages[url.toString()] ?? '',
    }));

    const result = await resolveEmbeddedMedia(
      [{ url: 'https://embed.example.com/level1', source: 'iframe' }],
      pageUrl,
      { fetchText, maxDepth: 2 },
    );

    expect(result.visitedUrls).toEqual([
      'https://embed.example.com/level1',
      'https://embed.example.com/level2',
    ]);
    expect(result.media.map((m) => m.url)).toEqual(['https://cdn.example.com/l2.mp4']);
    expect(result.media[0]?.referer).toBe('https://embed.example.com/level2');
  });

  it('resolves oEmbed endpoints to both nested generic iframes and known delegated hosts', async () => {
    const fetchText = vi.fn(async (url: URL) => {
      if (url.toString() === 'https://blog.example.com/oembed.json') {
        return {
          url: url.toString(),
          body: JSON.stringify({
            type: 'video',
            title: 'OEmbed Story',
            author_name: 'Studio',
            html: '<iframe src="https://player.example.com/inner"></iframe>',
          }),
        };
      }
      if (url.toString() === 'https://player.example.com/inner') {
        return {
          url: url.toString(),
          body: '<script>const cfg = { hlsUrl: "https://cdn.example.com/oembed-inner.m3u8" };</script>',
        };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });

    const result = await resolveEmbeddedMedia(
      [{ url: 'https://blog.example.com/oembed.json', source: 'oembed', isOembed: true }],
      pageUrl,
      { fetchText, maxDepth: 2 },
    );

    expect(result.title).toBe('OEmbed Story');
    expect(result.author).toBe('Studio');
    expect(result.media).toMatchObject([
      {
        url: 'https://cdn.example.com/oembed-inner.m3u8',
        referer: 'https://player.example.com/inner',
      },
    ]);
  });

  it('blocks private IP SSRF embeds, blocked hosts, robots-disallowed embeds, and reports iframe DRM', async () => {
    const fetchText = vi.fn(async (url: URL) => {
      if (url.toString() === 'https://drm-player.example.com/embed') {
        return {
          url: url.toString(),
          body: '<script>navigator.requestMediaKeySystemAccess("com.widevine.alpha", []);</script>',
        };
      }
      throw new Error(`should not fetch ${url.toString()}`);
    });

    const checkRobots = vi.fn(async (url: URL) => {
      if (url.hostname === 'norobots.example.com') {
        throw seraError('ROBOTS_DISALLOWED');
      }
    });

    const result = await resolveEmbeddedMedia(
      [
        { url: 'http://127.0.0.1/admin', source: 'iframe' },
        { url: 'http://169.254.169.254/latest/meta-data/', source: 'iframe' },
        { url: 'https://blocked.example.com/embed', source: 'iframe' },
        { url: 'https://norobots.example.com/embed', source: 'iframe' },
        { url: 'https://drm-player.example.com/embed', source: 'iframe' },
      ],
      pageUrl,
      {
        fetchText,
        checkRobots,
        allowPrivateAddresses: false,
        blockedHosts: ['blocked.example.com'],
      },
    );

    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(result.visitedUrls).toEqual(['https://drm-player.example.com/embed']);
    expect(result.media).toEqual([]);
    expect(result.drmProtected).toBe(true);
  });

  it('handles direct media URLs in iframes without fetching HTML and honors AbortSignal', async () => {
    const fetchText = vi.fn();
    const directResult = await resolveEmbeddedMedia(
      [{ url: 'https://cdn.example.com/direct-in-iframe.mp4', source: 'iframe' }],
      pageUrl,
      { fetchText },
    );
    expect(fetchText).not.toHaveBeenCalled();
    expect(directResult.media[0]).toMatchObject({
      url: 'https://cdn.example.com/direct-in-iframe.mp4',
      kind: 'video',
      referer: pageUrl.toString(),
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      resolveEmbeddedMedia([{ url: 'https://player.example.com/a', source: 'iframe' }], pageUrl, {
        fetchText,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('delegates known providers inside oEmbed html, enforces maxEmbedsPerPage, and blocks redirect/media SSRF', async () => {
    const fetchText = vi.fn(async (url: URL) => {
      if (url.toString() === 'https://blog.example.com/oembed-yt.json') {
        return {
          url: url.toString(),
          body: JSON.stringify({
            type: 'video',
            title: 'Embedded YT',
            html: '<iframe src="https://www.youtube.com/embed/abc123XYZ"></iframe>',
          }),
        };
      }
      if (url.toString() === 'https://redirect.example.com/hop') {
        return {
          url: 'http://127.0.0.1/internal',
          body: '<video src="https://cdn.example.com/should-ignore.mp4"></video>',
        };
      }
      if (url.toString() === 'https://mixed.example.com/embed') {
        return {
          url: url.toString(),
          body: '<video src="http://127.0.0.1/private.mp4"></video><video src="https://cdn.example.com/ok.mp4"></video>',
        };
      }
      return { url: url.toString(), body: '<p>empty</p>' };
    });

    const oembedYt = await resolveEmbeddedMedia(
      [{ url: 'https://blog.example.com/oembed-yt.json', source: 'oembed', isOembed: true }],
      pageUrl,
      { fetchText, allowPrivateAddresses: false },
    );
    expect(oembedYt.delegatedEmbeds).toMatchObject([
      {
        kind: 'builtin-provider',
        providerId: 'youtube',
        url: 'https://www.youtube.com/watch?v=abc123XYZ',
      },
    ]);

    fetchText.mockClear();
    const ssrfChecked = await resolveEmbeddedMedia(
      [
        { url: 'https://redirect.example.com/hop', source: 'iframe' },
        { url: 'https://mixed.example.com/embed', source: 'iframe' },
        { url: 'https://extra1.example.com/embed', source: 'iframe' },
        { url: 'https://extra2.example.com/embed', source: 'iframe' },
      ],
      pageUrl,
      { fetchText, allowPrivateAddresses: false, maxEmbedsPerPage: 2 },
    );
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(ssrfChecked.media.map((m) => m.url)).toEqual(['https://cdn.example.com/ok.mp4']);
  });

  it('re-checks robots.txt when an embed redirects to another origin or path', async () => {
    const checked: string[] = [];
    const checkRobots = vi.fn(async (url: URL) => {
      checked.push(url.toString());
      if (url.hostname === 'blocked-after-redirect.example' || url.pathname === '/private/frame') {
        throw seraError('ROBOTS_DISALLOWED');
      }
    });

    const fetchText = vi.fn(async (url: URL) => {
      if (url.toString() === 'https://entry.example/go-cross') {
        return {
          url: 'https://blocked-after-redirect.example/player',
          body: '<video src="https://cdn.example/secret-cross.mp4"></video>',
        };
      }
      if (url.toString() === 'https://entry.example/go-path') {
        return {
          url: 'https://entry.example/private/frame',
          body: '<video src="https://cdn.example/secret-path.mp4"></video>',
        };
      }
      return { url: url.toString(), body: '' };
    });

    const result = await resolveEmbeddedMedia(
      [
        { url: 'https://entry.example/go-cross', source: 'iframe' },
        { url: 'https://entry.example/go-path', source: 'iframe' },
      ],
      pageUrl,
      { fetchText, checkRobots },
    );

    expect(result.media).toEqual([]);
    expect(checked).toEqual([
      'https://entry.example/go-cross',
      'https://blocked-after-redirect.example/player',
      'https://entry.example/go-path',
      'https://entry.example/private/frame',
    ]);
  });
});
