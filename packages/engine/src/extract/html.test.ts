import { describe, expect, it } from 'vitest';
import { discoverMedia } from './html.js';

const base = new URL('https://example.com/story/1');

function page(head: string, body = ''): ReturnType<typeof discoverMedia> {
  return discoverMedia(`<html><head>${head}</head><body>${body}</body></html>`, base);
}

describe('discoverMedia', () => {
  it('reads OpenGraph video and its dimensions', () => {
    const result = page(
      [
        '<meta property="og:title" content="A Story">',
        '<meta property="og:video" content="https://cdn.example.com/v.mp4">',
        '<meta property="og:video:width" content="1280">',
        '<meta property="og:video:height" content="720">',
        '<meta property="og:site_name" content="Example News">',
      ].join(''),
    );

    expect(result.title).toBe('A Story');
    expect(result.siteName).toBe('Example News');
    expect(result.media[0]).toMatchObject({
      url: 'https://cdn.example.com/v.mp4',
      kind: 'video',
      source: 'og:video',
      width: 1280,
      height: 720,
      referer: base.toString(),
      headers: { referer: base.toString() },
    });
  });

  it('resolves relative URLs against the page', () => {
    const result = page('<meta property="og:video" content="/media/clip.mp4">');
    expect(result.media[0]?.url).toBe('https://example.com/media/clip.mp4');
  });

  it('reads video and source elements', () => {
    const result = page(
      '',
      '<video src="/a.mp4"></video><video><source src="/b.webm" type="video/webm"></video>',
    );
    expect(result.media.map((m) => m.url)).toEqual([
      'https://example.com/a.mp4',
      'https://example.com/b.webm',
    ]);
    expect(result.media[1]?.mimeType).toBe('video/webm');
  });

  it('reads audio elements', () => {
    const result = page('', '<audio src="/track.mp3"></audio>');
    expect(result.media[0]).toMatchObject({ kind: 'audio', source: 'audio' });
  });

  it('reads a schema.org VideoObject', () => {
    const result = page(
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'VideoObject',
        name: 'Structured',
        contentUrl: 'https://cdn.example.com/ld.mp4',
      })}</script>`,
    );
    expect(result.media[0]).toMatchObject({
      url: 'https://cdn.example.com/ld.mp4',
      source: 'json-ld',
    });
  });

  it('survives malformed JSON-LD rather than failing the whole resolve', () => {
    const result = page(
      '<script type="application/ld+json">{ not json </script><meta property="og:video" content="/v.mp4">',
    );
    expect(result.media).toHaveLength(1);
  });

  it('ranks a declared video above a preview image', () => {
    const result = page(
      '<meta property="og:image" content="/thumb.jpg"><meta property="og:video" content="/v.mp4">',
    );
    expect(result.media[0]?.source).toBe('og:video');
    expect(result.media.at(-1)?.source).toBe('og:image');
  });

  it('classifies by the extension when one is present', () => {
    const result = page('', '<video src="/a.mp3"></video>');
    expect(result.media[0]?.kind).toBe('audio');
  });

  it('recognises a GIF as its own kind', () => {
    const result = page('<meta property="og:image" content="/anim.gif">');
    expect(result.media[0]?.kind).toBe('gif');
  });

  it('refuses data and blob URLs', () => {
    const result = page(
      '',
      '<video src="data:video/mp4;base64,AAAA"></video><video src="blob:https://example.com/x"></video>',
    );
    expect(result.media).toHaveLength(0);
  });

  it('refuses non-http schemes', () => {
    const result = page(
      '',
      '<video src="javascript:alert(1)"></video><audio src="file:///etc/passwd"></audio>',
    );
    expect(result.media).toHaveLength(0);
  });

  it('deduplicates the same URL found twice', () => {
    const result = page(
      '<meta property="og:video" content="/v.mp4"><meta property="og:video:url" content="/v.mp4">',
      '<video src="/v.mp4"></video>',
    );
    expect(result.media).toHaveLength(1);
  });

  it('finds nothing on a page that declares nothing', () => {
    const result = page('<title>Just a page</title>', '<p>Some text.</p>');
    expect(result.media).toHaveLength(0);
    expect(result.embeds).toHaveLength(0);
    expect(result.title).toBe('Just a page');
  });

  it('falls back to the hostname when the page names no author', () => {
    expect(page('<title>x</title>').author).toBe('example.com');
  });

  it('extracts lazy data-* media attributes and Video.js data-setup configs', () => {
    const setup = JSON.stringify({
      width: 1920,
      height: 1080,
      poster: '/poster.jpg',
      sources: [
        { src: 'https://cdn.example.com/setup.m3u8', type: 'application/vnd.apple.mpegurl' },
      ],
    }).replace(/"/g, '&quot;');

    const result = page(
      '',
      [
        '<video data-src="/lazy.mp4" data-video-url="https://cdn.example.com/alt.mp4"></video>',
        `<video-js data-setup="${setup}"></video-js>`,
        '<div data-hls="/streams/master.m3u8" data-dash="https://cdn.example.com/live.mpd"></div>',
        '<div data-mp4="/clip.mp4" data-webm="/clip.webm" data-m3u8="/other.m3u8" data-mpd="/other.mpd"></div>',
        '<div data-video="true" data-stream="main" data-file="guide.pdf"></div>',
      ].join(''),
    );

    const urls = result.media.map((m) => m.url);
    expect(urls).toContain('https://example.com/lazy.mp4');
    expect(urls).toContain('https://cdn.example.com/alt.mp4');
    expect(urls).toContain('https://cdn.example.com/setup.m3u8');
    expect(urls).toContain('https://example.com/streams/master.m3u8');
    expect(urls).toContain('https://cdn.example.com/live.mpd');
    expect(urls).toContain('https://example.com/clip.mp4');
    expect(urls).toContain('https://example.com/clip.webm');
    expect(urls).toContain('https://example.com/other.m3u8');
    expect(urls).toContain('https://example.com/other.mpd');
    expect(urls).not.toContain('https://example.com/story/true');
    expect(urls).not.toContain('https://example.com/story/main');
    expect(urls).not.toContain('https://example.com/story/guide.pdf');
    expect(result.thumbnail).toBe('https://example.com/poster.jpg');
    expect(result.media.find((m) => m.url === 'https://cdn.example.com/setup.m3u8')).toMatchObject({
      width: 1920,
      height: 1080,
      mimeType: 'application/vnd.apple.mpegurl',
    });
  });

  it('extracts multiple og:video blocks, twitter:player embeds, and microdata', () => {
    const result = page(
      [
        '<meta property="og:video" content="https://player.example.com/embed/1">',
        '<meta property="og:video:type" content="text/html">',
        '<meta property="og:video" content="https://cdn.example.com/direct.mp4">',
        '<meta property="og:video:type" content="video/mp4">',
        '<meta name="twitter:player" content="https://player.example.com/tw/1">',
        '<meta name="twitter:player:stream" content="https://cdn.example.com/tw.mp4">',
        '<meta name="twitter:player:width" content="640">',
        '<meta name="twitter:player:height" content="360">',
      ].join(''),
      [
        '<div itemscope itemtype="https://schema.org/VideoObject">',
        '<meta itemprop="contentUrl" content="https://cdn.example.com/micro.mp4">',
        '<meta itemprop="embedUrl" content="https://player.example.com/micro-embed">',
        '</div>',
        '<div itemscope itemtype="https://schema.org/ImageObject">',
        '<meta itemprop="contentUrl" content="https://cdn.example.com/not-a-video.jpg">',
        '</div>',
      ].join(''),
    );

    expect(result.media.map((m) => m.url)).toEqual([
      'https://cdn.example.com/direct.mp4',
      'https://cdn.example.com/tw.mp4',
      'https://cdn.example.com/micro.mp4',
    ]);
    expect(result.embeds.map((e) => e.url)).toEqual([
      'https://player.example.com/micro-embed',
      'https://player.example.com/tw/1',
      'https://player.example.com/embed/1',
    ]);
  });

  it('extracts nested JSON-LD itemListElement, associatedMedia, mainEntity, and embedUrl', () => {
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      mainEntity: {
        '@type': 'https://schema.org/VideoObject',
        name: 'Main Clip',
        contentUrl: 'https://cdn.example.com/main.mp4',
        embedUrl: 'https://player.example.com/main',
      },
      associatedMedia: [
        {
          '@type': 'AudioObject',
          contentUrl: 'https://cdn.example.com/podcast.m4a',
        },
        {
          '@type': 'ImageObject',
          contentUrl: 'https://cdn.example.com/photo.jpg',
        },
      ],
      itemListElement: [
        {
          '@type': 'ListItem',
          item: {
            '@type': 'MediaObject',
            contentUrl: 'https://cdn.example.com/list-item.m3u8',
            embedUrl: 'https://player.example.com/list-embed',
          },
        },
      ],
    };

    const result = page(`<script type="application/ld+json">${JSON.stringify(ld)}</script>`);

    expect(result.media.map((m) => ({ url: m.url, kind: m.kind }))).toEqual([
      { url: 'https://cdn.example.com/main.mp4', kind: 'video' },
      { url: 'https://cdn.example.com/podcast.m4a', kind: 'audio' },
      { url: 'https://cdn.example.com/list-item.m3u8', kind: 'video' },
    ]);
    expect(result.embeds.map((e) => e.url)).toEqual([
      'https://player.example.com/main',
      'https://player.example.com/list-embed',
    ]);
  });

  it('extracts media URLs from inline scripts including escaped URLs and __NEXT_DATA__ while filtering junk', () => {
    const nextData = {
      props: {
        pageProps: {
          video: {
            hlsUrl: 'https://stream.example.com/video/123/master.m3u8?token=abc',
            embedUrl: 'https://player.vimeo.com/video/987654321',
            trackingPixel: 'https://www.google-analytics.com/collect/video.mp4',
          },
        },
      },
    };

    const inlineJs = [
      'jwplayer("p").setup({',
      '  file: "https:\\/\\/cdn.example.com\\/jw\\/playlist.m3u8?exp=999",',
      '  fallback: "https:\\u002F\\u002Fcdn.example.com\\u002Fjw\\u002Fclip.mp4",',
      '  adTag: "https://doubleclick.net/ads/preroll.mp4",',
      '  beacon: "https://cdn.example.com/analytics/beacon.mp4",',
      '  thumb: "https://cdn.example.com/thumbnails/thumb.mp4",',
      '  schema: "https://schema.org/VideoObject.mp4",',
      '  tpl: "https://cdn.example.com/${id}.mp4"',
      '});',
    ].join('\n');

    const result = page(
      `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`,
      `<script>${inlineJs}</script>`,
    );

    const urls = result.media.map((m) => m.url);
    expect(urls).toEqual([
      'https://stream.example.com/video/123/master.m3u8?token=abc',
      'https://cdn.example.com/jw/playlist.m3u8?exp=999',
      'https://cdn.example.com/jw/clip.mp4',
    ]);
    expect(result.embeds.map((e) => e.url)).toEqual(['https://player.vimeo.com/video/987654321']);
  });

  it('handles huge inline scripts in bounded linear time without ReDoS', () => {
    const huge = `"${'a'.repeat(150_000)}" + "https://cdn.example.com/fast.mp4" + "${'https:\\/\\/'.repeat(20_000)}"`;
    const started = Date.now();
    const result = page('', `<script>${huge}</script>`);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.media.map((m) => m.url)).toContain('https://cdn.example.com/fast.mp4');
  });

  it('extracts iframe, embed, object, and oEmbed link candidates while filtering junk iframes', () => {
    const result = page(
      '<link rel="alternate" type="application/json+oembed" href="/oembed?url=https://example.com/story/1" title="Story oEmbed">',
      [
        '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="640" height="360" title="YT"></iframe>',
        '<iframe data-lazy-src="https://player.example.com/frame/42"></iframe>',
        '<iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>',
        '<iframe src="https://doubleclick.net/ad" width="300" height="250"></iframe>',
        '<iframe src="https://tracker.example.com/pixel" width="0" height="0"></iframe>',
        '<embed src="https://player.example.com/embed-player" type="text/html">',
        '<embed src="https://legacy.example.com/old.swf" type="application/x-shockwave-flash">',
        '<object data="https://player.example.com/object-player"></object>',
      ].join(''),
    );

    expect(result.embeds).toEqual([
      {
        url: 'https://example.com/oembed?url=https://example.com/story/1',
        source: 'oembed',
        isOembed: true,
        title: 'Story oEmbed',
        referer: base.toString(),
      },
      {
        url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
        source: 'iframe',
        width: 640,
        height: 360,
        title: 'YT',
        referer: base.toString(),
      },
      {
        url: 'https://player.example.com/frame/42',
        source: 'iframe',
        referer: base.toString(),
      },
      {
        url: 'https://player.example.com/embed-player',
        source: 'embed',
        referer: base.toString(),
      },
      {
        url: 'https://player.example.com/object-player',
        source: 'object',
        referer: base.toString(),
      },
    ]);
  });

  it('detects DRM markers accurately even with og:image present and avoids false positives on public video pages', () => {
    const drmWithPoster = page(
      '<meta property="og:image" content="https://cdn.example.com/poster.jpg">',
      '<script>navigator.requestMediaKeySystemAccess("com.widevine.alpha", []);</script>',
    );
    expect(drmWithPoster.drmProtected).toBe(true);

    const drmLicense = page(
      '',
      '<script>const cfg = { licenseUrl: "https://drm.example.com/license" };</script>',
    );
    expect(drmLicense.drmProtected).toBe(true);

    const publicVideoWithBundledPlayer = page(
      '<meta property="og:video" content="https://cdn.example.com/public.mp4">',
      '<script>const KEY_SYSTEMS = ["com.widevine.alpha", "com.apple.fps"];</script>',
    );
    expect(publicVideoWithBundledPlayer.drmProtected).toBeUndefined();

    const proseArticle = page(
      '<title>Understanding Widevine and PlayReady</title>',
      '<p>This article explains how Widevine, PlayReady, and FairPlay work in modern browsers.</p>',
    );
    expect(proseArticle.drmProtected).toBeUndefined();
  });

  it('resolves protocol-relative URLs and relative keyed script URLs', () => {
    const result = page(
      '',
      [
        '<iframe src="//player.vimeo.com/video/555666"></iframe>',
        '<script>const player = { hlsUrl: "/streams/relative.m3u8", audioUrl: "/audio/pod.mp3" };</script>',
      ].join(''),
    );

    expect(result.embeds[0]?.url).toBe('https://player.vimeo.com/video/555666');
    expect(result.media.map((m) => ({ url: m.url, kind: m.kind }))).toEqual([
      { url: 'https://example.com/streams/relative.m3u8', kind: 'video' },
      { url: 'https://example.com/audio/pod.mp3', kind: 'audio' },
    ]);
  });

  it('routes og:video URLs lacking both media MIME and media/manifest extension to embeds', () => {
    const extensionlessNoType = page(
      '<meta property="og:video" content="https://player.example.com/embed/999" />',
    );
    expect(extensionlessNoType.media).toEqual([]);
    expect(extensionlessNoType.embeds).toMatchObject([
      { url: 'https://player.example.com/embed/999', source: 'og:video' },
    ]);

    const htmlExtNoType = page(
      '<meta property="og:video" content="https://player.example.com/watch/frame.html" />',
    );
    expect(htmlExtNoType.media).toEqual([]);
    expect(htmlExtNoType.embeds).toMatchObject([
      { url: 'https://player.example.com/watch/frame.html', source: 'og:video' },
    ]);

    const extensionlessWithMediaMime = page(
      [
        '<meta property="og:video" content="https://cdn.example.com/stream/12345" />',
        '<meta property="og:video:type" content="video/mp4" />',
      ].join(''),
    );
    expect(extensionlessWithMediaMime.media).toMatchObject([
      { url: 'https://cdn.example.com/stream/12345', source: 'og:video', mimeType: 'video/mp4' },
    ]);
    expect(extensionlessWithMediaMime.embeds).toEqual([]);

    const extensionlessWithManifestMime = page(
      [
        '<meta property="og:video" content="https://cdn.example.com/hls/playlist" />',
        '<meta property="og:video:type" content="application/vnd.apple.mpegurl" />',
      ].join(''),
    );
    expect(extensionlessWithManifestMime.media).toMatchObject([
      { url: 'https://cdn.example.com/hls/playlist', source: 'og:video' },
    ]);
    expect(extensionlessWithManifestMime.embeds).toEqual([]);

    const manifestExtNoType = page(
      '<meta property="og:video" content="https://cdn.example.com/hls/master.m3u8" />',
    );
    expect(manifestExtNoType.media).toMatchObject([
      { url: 'https://cdn.example.com/hls/master.m3u8', source: 'og:video' },
    ]);
    expect(manifestExtNoType.embeds).toEqual([]);
  });

  it('narrows static DRM detection away from HTML prose, feature checks, and content licenses', () => {
    const codeDocs = page(
      '<title>EME Docs</title>',
      '<article><pre><code>navigator.requestMediaKeySystemAccess("com.widevine.alpha", []);</code></pre><p>skd://example</p></article>',
    );
    expect(codeDocs.drmProtected).toBeUndefined();

    const capabilityCheck = page(
      '',
      '<script>const hasEme = typeof navigator.requestMediaKeySystemAccess === "function"; const KEY_SYSTEMS = ["com.widevine.alpha", "com.apple.fps"];</script>',
    );
    expect(capabilityCheck.drmProtected).toBeUndefined();

    const contentLicense = page(
      '',
      '<script>const pageMeta = { licenseUrl: "https://creativecommons.org/licenses/by/4.0/" };</script>',
    );
    expect(contentLicense.drmProtected).toBeUndefined();

    const shakaServerMap = page(
      '',
      '<script>player.configure({ drm: { servers: { "com.widevine.alpha": "https://drm.example.com/wv" } } });</script>',
    );
    expect(shakaServerMap.drmProtected).toBe(true);
  });
});
