import { describe, expect, it, vi } from 'vitest';
import { inspectManifest, parseDashManifest, parseHlsManifest } from './manifests.js';

describe('parseHlsManifest', () => {
  const baseUrl = 'https://cdn.example.com/hls/video1/master.m3u8';

  it('parses master HLS playlists with variants, audio tracks, and subtitles and sets isLive false', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-VERSION:4',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=YES,CHANNELS="2",URI="audio/en.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,FORCED=NO,URI="subs/en.m3u8"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=120000,URI="iframes.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,AVERAGE-BANDWIDTH=1200000,RESOLUTION=854x480,FRAME-RATE=30.000,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"',
      '480p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002a,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"',
      '1080p/index.m3u8',
    ].join('\n');

    const result = parseHlsManifest(master, baseUrl);

    expect(result.kind).toBe('hls');
    expect(result.isMaster).toBe(true);
    expect(result.isLive).toBe(false);
    expect(result.drmProtected).toBe(false);
    expect(result.variants).toEqual([
      {
        url: 'https://cdn.example.com/hls/video1/1080p/index.m3u8',
        bandwidth: 5500000,
        width: 1920,
        height: 1080,
        fps: 60,
        codecs: 'avc1.64002a,mp4a.40.2',
        videoCodec: 'avc1.64002a',
        audioCodec: 'mp4a.40.2',
        mimeType: 'application/vnd.apple.mpegurl',
        audioGroup: 'aac',
        subtitleGroup: 'subs',
        isVideoOnly: true,
      },
      {
        url: 'https://cdn.example.com/hls/video1/480p/index.m3u8',
        bandwidth: 1500000,
        averageBandwidth: 1200000,
        width: 854,
        height: 480,
        fps: 30,
        codecs: 'avc1.4d401f,mp4a.40.2',
        videoCodec: 'avc1.4d401f',
        audioCodec: 'mp4a.40.2',
        mimeType: 'application/vnd.apple.mpegurl',
        audioGroup: 'aac',
        subtitleGroup: 'subs',
        isVideoOnly: true,
      },
    ]);
    expect(result.audioTracks).toEqual([
      {
        url: 'https://cdn.example.com/hls/video1/audio/en.m3u8',
        groupId: 'aac',
        name: 'English',
        lang: 'en',
        channels: '2',
        isDefault: true,
      },
    ]);
    expect(result.subtitles).toEqual([
      {
        url: 'https://cdn.example.com/hls/video1/subs/en.m3u8',
        groupId: 'subs',
        lang: 'en',
        label: 'English',
        mimeType: 'text/vtt',
        isDefault: true,
      },
    ]);
  });

  it('distinguishes VOD and live media playlists and sums duration', () => {
    const vod = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.000,',
      'seg0.ts',
      '#EXTINF:4.500,',
      'seg1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const vodResult = parseHlsManifest(vod, baseUrl);
    expect(vodResult.isMaster).toBe(false);
    expect(vodResult.isLive).toBe(false);
    expect(vodResult.duration).toBe(10.5);

    const live = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6.000,', 'seg101.ts'].join('\n');
    const liveResult = parseHlsManifest(live, baseUrl);
    expect(liveResult.isMaster).toBe(false);
    expect(liveResult.isLive).toBe(true);
  });

  it('flags SAMPLE-AES, Widevine, PlayReady, and FairPlay HLS keys as DRM while allowing standard AES-128', () => {
    const standardAes = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin"',
      '#EXTINF:6.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(parseHlsManifest(standardAes, baseUrl).drmProtected).toBe(false);

    const sampleAes = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://cdn.example.com/key.bin"',
      '#EXTINF:6.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(parseHlsManifest(sampleAes, baseUrl)).toMatchObject({
      drmProtected: true,
      drmSystem: 'sample-aes',
    });

    const fairPlay = [
      '#EXTM3U',
      '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay.example.com/asset1",KEYFORMAT="com.apple.streamingkeydelivery"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      '720p.m3u8',
    ].join('\n');
    expect(parseHlsManifest(fairPlay, baseUrl)).toMatchObject({
      drmProtected: true,
      drmSystem: 'fairplay',
    });

    const widevine = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
      '#EXTINF:6.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(parseHlsManifest(widevine, baseUrl)).toMatchObject({
      drmProtected: true,
      drmSystem: 'widevine',
    });
  });
});

describe('parseDashManifest', () => {
  const baseUrl = 'https://cdn.example.com/dash/movie/manifest.mpd';

  it('parses video, audio, subtitles, BaseURL inheritance, rational fps, and ISO duration', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1H2M3.5S">
  <BaseURL>https://media.example.com/assets/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4" frameRate="30000/1001">
      <Representation id="v720" bandwidth="2500000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>video_720.mp4</BaseURL>
      </Representation>
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028">
        <BaseURL>video_1080.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Label>English Stereo</Label>
      <AudioChannelConfiguration value="2" />
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2">
        <BaseURL>audio_en.m4a</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="es">
      <Label>Spanish</Label>
      <Representation id="s_es">
        <BaseURL>subs_es.vtt</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const result = parseDashManifest(xml, baseUrl);
    expect(result.kind).toBe('dash');
    expect(result.drmProtected).toBe(false);
    expect(result.isLive).toBe(false);
    expect(result.isMaster).toBe(true);
    expect(result.duration).toBe(3723.5);
    expect(result.variants).toEqual([
      {
        url: 'https://media.example.com/assets/video_1080.mp4',
        representationId: 'v1080',
        bandwidth: 5000000,
        width: 1920,
        height: 1080,
        fps: 29.97,
        codecs: 'avc1.640028',
        videoCodec: 'avc1.640028',
        mimeType: 'video/mp4',
        isVideoOnly: true,
      },
      {
        url: 'https://media.example.com/assets/video_720.mp4',
        representationId: 'v720',
        bandwidth: 2500000,
        width: 1280,
        height: 720,
        fps: 29.97,
        codecs: 'avc1.4d401f',
        videoCodec: 'avc1.4d401f',
        mimeType: 'video/mp4',
        isVideoOnly: true,
      },
    ]);
    expect(result.audioTracks).toEqual([
      {
        url: 'https://media.example.com/assets/audio_en.m4a',
        representationId: 'a128',
        name: 'English Stereo',
        lang: 'en',
        codecs: 'mp4a.40.2',
        mimeType: 'audio/mp4',
        bandwidth: 128000,
        channels: '2',
      },
    ]);
    expect(result.subtitles).toEqual([
      {
        lang: 'es',
        label: 'Spanish',
        url: 'https://media.example.com/assets/subs_es.vtt',
        mimeType: 'text/vtt',
      },
    ]);
  });

  it('detects Widevine, PlayReady, FairPlay, and cenc:pssh DRM ContentProtection in DASH', () => {
    const drmMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="00112233-4455-6677-8899-aabbccddeeff" />
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
        <cenc:pssh>AAAANHBzc2g=</cenc:pssh>
      </ContentProtection>
      <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" />
      <Representation id="v1" bandwidth="2000000" width="1280" height="720" />
    </AdaptationSet>
  </Period>
</MPD>`;

    const result = parseDashManifest(drmMpd, baseUrl);
    expect(result.drmProtected).toBe(true);
    expect(result.drmSystems).toEqual(['cenc', 'widevine', 'playready']);

    const liveMpd =
      '<MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="1000000" width="640" height="360"/></AdaptationSet></Period></MPD>';
    expect(parseDashManifest(liveMpd, baseUrl).isLive).toBe(true);
  });
});

describe('inspectManifest', () => {
  it('propagates sanitized headers and detects DRM hidden in an HLS variant media playlist', async () => {
    const fetchText = vi.fn(
      async (
        url: URL,
        _maxBytes?: number,
        opts?: { readonly headers?: Readonly<Record<string, string>> },
      ) => {
        expect(opts?.headers?.referer).toBe('https://site.example.com/watch/1');
        expect(opts?.headers?.['user-agent']).toBe('TestAgent/1.0');
        if (url.pathname.endsWith('master.m3u8')) {
          return {
            url: url.toString(),
            body: [
              '#EXTM3U',
              '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
              '720p.m3u8',
            ].join('\n'),
          };
        }
        return {
          url: url.toString(),
          body: [
            '#EXTM3U',
            '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm.example.com/k",KEYFORMAT="com.apple.streamingkeydelivery"',
            '#EXTINF:6.0,',
            'seg0.ts',
            '#EXT-X-ENDLIST',
          ].join('\n'),
        };
      },
    );

    const result = await inspectManifest('https://cdn.example.com/hls/master.m3u8', fetchText, {
      headers: {
        referer: 'https://site.example.com/watch/1',
        userAgent: 'TestAgent/1.0',
      },
    });

    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(result.drmProtected).toBe(true);
    expect(result.drmSystem).toBe('fairplay');
    expect(result.isMaster).toBe(true);
    expect(result.isLive).toBe(false);
    expect(result.duration).toBe(6);
  });

  it('drops CRLF-poisoned and non-allowlisted sensitive headers before calling fetchText', async () => {
    const fetchText = vi.fn(
      async (
        url: URL,
        _maxBytes?: number,
        opts?: { readonly headers?: Readonly<Record<string, string>> },
      ) => {
        expect(opts?.headers).toEqual({ 'user-agent': 'SafeAgent/1.0' });
        return {
          url: url.toString(),
          body: '#EXTM3U\n#EXTINF:5.0,\nseg0.ts\n#EXT-X-ENDLIST',
        };
      },
    );

    const result = await inspectManifest('https://cdn.example.com/hls/vod.m3u8', fetchText, {
      headers: {
        referer: 'https://site.example.com/watch/1\r\nX-Injected: bad',
        origin: 'https://site.example.com\nEvil: true',
        userAgent: 'SafeAgent/1.0',
        cookie: 'session=secret',
        authorization: 'Bearer secret-token',
        'proxy-authorization': 'Basic abc',
        host: 'internal.local',
        'x-custom': 'nope',
      },
    });

    expect(result.drmProtected).toBe(false);
    expect(result.duration).toBe(5);
  });

  it('rejects private IP manifests, filters SSRF variant URLs, and rejects non-manifest HTML', async () => {
    const fetchText = vi.fn();
    await expect(
      inspectManifest('http://127.0.0.1/secret.m3u8', fetchText, {
        allowPrivateAddresses: false,
      }),
    ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
    expect(fetchText).not.toHaveBeenCalled();

    const mixedMasterFetch = vi.fn(async (url: URL) => ({
      url: url.toString(),
      body: [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
        'http://127.0.0.1/private.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480',
        'https://cdn.example.com/public_480p.m3u8',
      ].join('\n'),
    }));

    const filtered = await inspectManifest(
      'https://cdn.example.com/hls/master.m3u8',
      mixedMasterFetch,
      { allowPrivateAddresses: false, checkVariantDrm: false },
    );
    expect(filtered.variants.map((v) => v.url)).toEqual([
      'https://cdn.example.com/public_480p.m3u8',
    ]);

    const htmlFetch = vi.fn(async (url: URL) => ({
      url: url.toString(),
      body: '<html><body>Not a manifest</body></html>',
    }));
    await expect(
      inspectManifest('https://cdn.example.com/stream', htmlFetch),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });
    await expect(
      inspectManifest('https://cdn.example.com/fake.m3u8', htmlFetch),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });
    await expect(
      inspectManifest('https://cdn.example.com/fake.mpd', htmlFetch),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });

    const ssrfRedirectFetch = vi.fn(async () => ({
      url: 'http://127.0.0.1/redirected.m3u8',
      body: '#EXTM3U\n#EXTINF:5.0,\nseg0.ts\n#EXT-X-ENDLIST',
    }));
    await expect(
      inspectManifest('https://cdn.example.com/redirect.m3u8', ssrfRedirectFetch, {
        allowPrivateAddresses: false,
      }),
    ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
  });

  it('propagates isLive from inspected HLS variant playlists on master manifests', async () => {
    const fetchText = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith('master.m3u8')) {
        return {
          url: url.toString(),
          body: [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
            'live_720p.m3u8',
          ].join('\n'),
        };
      }
      return {
        url: url.toString(),
        body: [
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:4',
          '#EXT-X-MEDIA-SEQUENCE:100',
          '#EXTINF:4.0,',
          'seg100.ts',
          '#EXTINF:4.0,',
          'seg101.ts',
        ].join('\n'),
      };
    });

    const result = await inspectManifest('https://cdn.example.com/live/master.m3u8', fetchText);
    expect(result.isMaster).toBe(true);
    expect(result.isLive).toBe(true);
  });
});
