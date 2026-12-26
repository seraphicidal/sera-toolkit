import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { SeraError } from '../errors.js';
import type { YtdlpInfo } from '../extract/ytdlp-types.js';
import { silentLogger } from '../logging.js';
import type { DownloadPlan, ProviderContext, ResolvedMedia } from './types.js';
import { InstagramProvider } from './instagram.js';
import { RedditProvider } from './reddit.js';
import { SoundCloudProvider } from './soundcloud.js';
import { assertRobotsAllows, GenericProvider } from './generic.js';
import { TwitterProvider } from './twitter.js';
import { YouTubeProvider } from './youtube.js';

const config = loadConfig({
  NODE_ENV: 'test',
  SERA_SECRET: 'test-secret',
  SERA_DATA_DIR: '.data/test',
});

function contextFor(info: YtdlpInfo): ProviderContext {
  return {
    config,
    logger: silentLogger(),
    probe: () => Promise.resolve(info),
    fetchText: () => Promise.reject(new Error('not used')),
    head: () => Promise.reject(new Error('not used')),
  };
}

const labelsFor = (media: ResolvedMedia, kind: DownloadPlan['kind']): string[] =>
  (media.items[0]?.plans ?? []).filter((p) => p.kind === kind).map((p) => p.label);

const youtubeInfo: YtdlpInfo = {
  id: 'dQw4w9WgXcQ',
  _type: 'video',
  title: 'A Video Title',
  description: 'Some description',
  uploader: 'Some Channel',
  uploader_url: 'https://www.youtube.com/@some',
  webpage_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  duration: 212,
  timestamp: 1_700_000_000,
  thumbnail: 'https://i.ytimg.com/vi/x/hq.jpg',
  thumbnails: [
    { url: 'https://i.ytimg.com/vi/x/small.jpg', width: 120, preference: 0 },
    { url: 'https://i.ytimg.com/vi/x/medium.jpg', width: 640, preference: 0 },
    { url: 'https://i.ytimg.com/vi/x/max.jpg', width: 1920, preference: 0 },
  ],
  view_count: 1234,
  formats: [
    { format_id: 'sb0', ext: 'mhtml', protocol: 'mhtml', vcodec: 'none', acodec: 'none' },
    {
      format_id: '140',
      ext: 'm4a',
      protocol: 'https',
      acodec: 'mp4a.40.2',
      vcodec: 'none',
      abr: 129,
      filesize: 3_400_000,
    },
    {
      format_id: '140-drc',
      ext: 'm4a',
      protocol: 'https',
      acodec: 'mp4a.40.2',
      vcodec: 'none',
      abr: 129,
    },
    {
      format_id: '251',
      ext: 'webm',
      protocol: 'https',
      acodec: 'opus',
      vcodec: 'none',
      abr: 141,
      filesize: 3_700_000,
    },
    {
      format_id: '137',
      ext: 'mp4',
      protocol: 'https',
      vcodec: 'avc1.640028',
      acodec: 'none',
      width: 1920,
      height: 1080,
      fps: 30,
      tbr: 4000,
      filesize: 106_000_000,
    },
    {
      format_id: '136',
      ext: 'mp4',
      protocol: 'https',
      vcodec: 'avc1.4d401f',
      acodec: 'none',
      width: 1280,
      height: 720,
      fps: 30,
      tbr: 2000,
      filesize: 53_000_000,
    },
    {
      format_id: '135',
      ext: 'mp4',
      protocol: 'https',
      vcodec: 'avc1.4d401e',
      acodec: 'none',
      width: 854,
      height: 480,
      tbr: 1000,
      filesize: 26_000_000,
    },
  ],
};

describe('YouTube video', () => {
  it('produces one video option per available height, best first', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    const labels = labelsFor(media, 'video');
    expect(labels).toEqual(['1080p', '720p', '480p', '1080p (MOV)']);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('merges a video stream with matching audio rather than re-encoding', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    const best = media.items[0]!.plans.find((p) => p.kind === 'video')!;
    expect(best.fetch).toMatchObject({ via: 'ytdlp', selector: '137+140', merge: 'mp4' });
    expect(best.requiresConversion).toBe(false);
    expect(best.container).toBe('mp4');
  });

  it('adds the two stream sizes together for the estimate', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    const best = media.items[0]!.plans.find((p) => p.kind === 'video')!;
    expect(best.filesizeBytes).toBe(106_000_000 + 3_400_000);
  });

  it('offers audio formats and defaults to MP3', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    expect(labelsFor(media, 'audio')).toEqual(['MP3', 'M4A', 'Opus', 'WAV']);
    const recommended = media.items[0]!.plans.find((p) => p.kind === 'audio' && p.recommended);
    expect(recommended?.container).toBe('mp3');
  });

  it('does not claim a bitrate the source cannot supply', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    const mp3 = media.items[0]!.plans.find((p) => p.container === 'mp3')!;
    expect(mp3.audioBitrateKbps).toBeLessThanOrEqual(144);
  });

  it('copies rather than transcodes when the source codec already matches', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    const m4a = media.items[0]!.plans.find((p) => p.container === 'm4a')!;
    expect(m4a.requiresConversion).toBe(false);
    expect(m4a.detail).toContain('Original quality');
  });

  it('offers MOV as a pure remux of the best rendition', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    const mov = media.items[0]!.plans.find((p) => p.container === 'mov');
    expect(mov?.requiresConversion).toBe(false);
    expect(mov?.fetch).toMatchObject({ remux: 'mov' });
  });

  it('offers no MOV when the best rendition is VP9, which MOV cannot hold', async () => {
    const vp9: YtdlpInfo = {
      ...youtubeInfo,
      formats: youtubeInfo
        .formats!.filter((format) => format.acodec !== 'opus')
        .map((format) =>
          format.vcodec?.startsWith('avc1') ? { ...format, vcodec: 'vp09.00.40.08' } : format,
        ),
    };
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(vp9),
    );
    expect(media.items[0]!.plans.find((p) => p.container === 'mp4')).toBeDefined();
    expect(media.items[0]!.plans.find((p) => p.container === 'mov')).toBeUndefined();
  });

  it('marks exactly one default per kind', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    for (const kind of ['video', 'audio'] as const) {
      const defaults = media.items[0]!.plans.filter((p) => p.kind === kind && p.recommended);
      expect(defaults, kind).toHaveLength(1);
    }
  });

  it('carries the metadata the preview card needs', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(youtubeInfo),
    );
    expect(media.title).toBe('A Video Title');
    expect(media.author).toBe('Some Channel');
    expect(media.duration).toBe(212);
    expect(media.type).toBe('single');
    expect(media.createdAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(media.thumbnailUrl).toContain('medium.jpg');
  });

  it('chooses direct https video and original audio over m3u8 untested twins', async () => {
    const visionOsMixed: YtdlpInfo = {
      ...youtubeInfo,
      formats: [
        {
          format_id: '311',
          ext: 'mp4',
          protocol: 'm3u8_native',
          vcodec: 'avc1.640020',
          acodec: 'none',
          width: 1280,
          height: 720,
          fps: 60,
          tbr: 3714,
          format_note: 'Untested',
        },
        {
          format_id: '298',
          ext: 'mp4',
          protocol: 'https',
          vcodec: 'avc1.640020',
          acodec: 'none',
          width: 1280,
          height: 720,
          fps: 60,
          tbr: 2001,
          filesize: 266_661_593,
        },
        {
          format_id: '96',
          ext: 'mp4',
          protocol: 'm3u8_native',
          vcodec: 'avc1.640020',
          acodec: 'mp4a.40.2',
          width: 1280,
          height: 720,
          fps: 60,
          tbr: 4200,
        },
        {
          format_id: '140-0',
          ext: 'm4a',
          protocol: 'https',
          vcodec: 'none',
          acodec: 'mp4a.40.2',
          abr: 131,
          language: 'ar',
          language_preference: -1,
        },
        {
          format_id: '140-13',
          ext: 'm4a',
          protocol: 'https',
          vcodec: 'none',
          acodec: 'mp4a.40.2',
          abr: 129,
          language: 'en-US',
          language_preference: 10,
          filesize: 17_252_535,
        },
      ],
    };

    const media = await new YouTubeProvider().resolve(
      new URL(youtubeInfo.webpage_url!),
      contextFor(visionOsMixed),
    );
    const videoPlan = media.items[0]!.plans.find((p) => p.kind === 'video')!;
    expect(videoPlan.fetch).toMatchObject({ via: 'ytdlp', selector: '298+140-13', merge: 'mp4' });
  });
});

const carouselInfo: YtdlpInfo = {
  _type: 'playlist',
  id: 'ABC123',
  title: 'A carousel post',
  uploader: 'someone',
  webpage_url: 'https://www.instagram.com/p/ABC123',
  entries: [
    {
      id: 'i1',
      ext: 'jpg',
      url: 'https://cdn.example/1.jpg',
      width: 1080,
      height: 1080,
      filesize: 200_000,
    },
    {
      id: 'i2',
      ext: 'jpg',
      url: 'https://cdn.example/2.jpg',
      width: 1080,
      height: 1350,
      filesize: 250_000,
    },
    {
      id: 'v3',
      ext: 'mp4',
      duration: 15,
      formats: [
        {
          format_id: 'dash-v',
          ext: 'mp4',
          protocol: 'https',
          vcodec: 'avc1.4d401f',
          acodec: 'none',
          width: 720,
          height: 1280,
          tbr: 1500,
        },
        {
          format_id: 'dash-a',
          ext: 'm4a',
          protocol: 'https',
          vcodec: 'none',
          acodec: 'mp4a.40.2',
          abr: 128,
        },
      ],
    },
    { id: 'i4', ext: 'jpg', url: 'https://cdn.example/4.jpg', width: 1080, height: 1080 },
  ],
};

describe('Instagram carousel', () => {
  it('resolves every slide, not just the first', async () => {
    const media = await new InstagramProvider().resolve(
      new URL('https://www.instagram.com/p/ABC123'),
      contextFor(carouselInfo),
    );
    expect(media.items).toHaveLength(4);
    expect(media.type).toBe('collection');
  });

  it('keeps the published order and kinds', async () => {
    const media = await new InstagramProvider().resolve(
      new URL('https://www.instagram.com/p/ABC123'),
      contextFor(carouselInfo),
    );
    expect(media.items.map((item) => item.kind)).toEqual(['image', 'image', 'video', 'image']);
    expect(media.items.map((item) => item.index)).toEqual([0, 1, 2, 3]);
  });

  it('gives each slide its own options', async () => {
    const media = await new InstagramProvider().resolve(
      new URL('https://www.instagram.com/p/ABC123'),
      contextFor(carouselInfo),
    );
    const image = media.items[0]!;
    expect(image.plans.map((p) => p.label)).toEqual(['Original']);
    expect(image.plans[0]?.container).toBe('jpg');

    const video = media.items[2]!;
    expect(video.plans.some((p) => p.kind === 'video')).toBe(true);
    expect(video.plans.some((p) => p.kind === 'audio')).toBe(true);
  });

  it('records the provider id for each item so a shifted carousel is detected later', async () => {
    const media = await new InstagramProvider().resolve(
      new URL('https://www.instagram.com/p/ABC123'),
      contextFor(carouselInfo),
    );
    expect(media.items.map((item) => item.sourceId)).toEqual(['i1', 'i2', 'v3', 'i4']);
  });
});

describe('Instagram photo post, with a session', () => {
  const withSession = loadConfig({
    NODE_ENV: 'test',
    SERA_SECRET: 'test-secret',
    SERA_DATA_DIR: '.data/test',
    SERA_INSTAGRAM_SESSION_ID: 'test-session',
  });
  const photo = {
    items: [
      {
        id: '1',
        media_type: 1,
        image_versions2: {
          candidates: [
            { url: 'https://scontent.cdninstagram.com/v/t51/full.jpg', width: 1440, height: 1800 },
            { url: 'https://scontent.cdninstagram.com/v/t51/small.jpg', width: 640, height: 800 },
          ],
        },
        user: { username: 'someone' },
      },
    ],
  };

  it('reads the post with the session when the extractor finds no video formats', async () => {
    const asked: string[] = [];
    const context: ProviderContext = {
      ...contextFor({}),
      config: withSession,
      probe: () =>
        Promise.reject(
          new SeraError('UNSUPPORTED_SOURCE', 'no video', {
            detail: 'no extractable video: ERROR: [Instagram] Dd_a: No video formats found!',
          }),
        ),
      fetchText: (url) => {
        asked.push(url.pathname);
        return Promise.resolve({ body: JSON.stringify(photo), url: url.toString() });
      },
      allowDegraded: true,
    };

    const media = await new InstagramProvider(withSession).resolve(
      new URL('https://www.instagram.com/p/DdybLuqCXSN/'),
      context,
    );
    expect(asked).toEqual([expect.stringMatching(/^\/api\/v1\/media\/\d+\/info\/$/)]);
    expect(media.metadata?.source).toBe('web-api');
    expect(media.items[0]?.width).toBe(1440);
  });
});

describe('X GIF post', () => {
  const gifPost: YtdlpInfo = {
    id: '123',
    title: 'a gif post',
    uploader: 'someone',
    duration: 6,
    webpage_url: 'https://x.com/someone/status/123',
    formats: [
      {
        format_id: 'http-950',
        ext: 'mp4',
        protocol: 'https',
        vcodec: 'avc1.4d401f',
        acodec: 'none',
        width: 480,
        height: 480,
        tbr: 950,
      },
    ],
  };

  it('offers the real video and a GIF conversion, labelled honestly', async () => {
    const media = await new TwitterProvider().resolve(
      new URL(gifPost.webpage_url!),
      contextFor(gifPost),
    );
    const gif = media.items[0]!.plans.find((p) => p.kind === 'gif');
    expect(gif).toBeDefined();
    expect(gif?.requiresConversion).toBe(true);
    expect(gif?.convert).toMatchObject({ kind: 'gif' });
    expect(media.items[0]!.plans.some((p) => p.kind === 'video')).toBe(true);
  });

  it('offers no audio options for a silent post', async () => {
    const media = await new TwitterProvider().resolve(
      new URL(gifPost.webpage_url!),
      contextFor(gifPost),
    );
    expect(media.items[0]!.plans.some((p) => p.kind === 'audio')).toBe(false);
  });

  it('does not offer a GIF of a long video', async () => {
    const long = { ...gifPost, duration: 600 };
    const media = await new TwitterProvider().resolve(
      new URL(gifPost.webpage_url!),
      contextFor(long),
    );
    expect(media.items[0]!.plans.some((p) => p.kind === 'gif')).toBe(false);
  });

  it('expands a t.co link pointing to an X status', async () => {
    let probedUrl: string | undefined;
    const context: ProviderContext = {
      ...contextFor(gifPost),
      probe: (url) => {
        probedUrl = url.toString();
        return Promise.resolve(gifPost);
      },
      open: () =>
        Promise.resolve({
          status: 301,
          headers: { location: 'https://twitter.com/jack/status/20' },
          url: 'https://t.co/status123',
          body: { destroy: () => undefined },
        } as unknown as Awaited<ReturnType<NonNullable<ProviderContext['open']>>>),
    };
    const media = await new TwitterProvider().resolve(new URL('https://t.co/status123'), context);
    expect(media.items.length).toBeGreaterThan(0);
    expect(probedUrl).toBe('https://x.com/jack/status/20');
  });

  it('expands a t.co link returning HTTP 200 with meta-refresh HTML', async () => {
    let probedUrl: string | undefined;
    const html =
      '<noscript><META http-equiv="refresh" content="0;URL=https://twitter.com/jack/status/20"></noscript>';
    const context: ProviderContext = {
      ...contextFor(gifPost),
      probe: (url) => {
        probedUrl = url.toString();
        return Promise.resolve(gifPost);
      },
      open: () =>
        Promise.resolve({
          status: 200,
          headers: {},
          url: 'https://t.co/status123',
          body: [Buffer.from(html)],
        } as unknown as Awaited<ReturnType<NonNullable<ProviderContext['open']>>>),
    };
    const media = await new TwitterProvider().resolve(new URL('https://t.co/status123'), context);
    expect(media.items.length).toBeGreaterThan(0);
    expect(probedUrl).toBe('https://x.com/jack/status/20');
  });

  it('rejects a t.co link pointing to a non-status X URL', async () => {
    const context: ProviderContext = {
      ...contextFor(gifPost),
      open: () =>
        Promise.resolve({
          status: 301,
          headers: { location: 'https://twitter.com/explore' },
          url: 'https://t.co/explore123',
          body: { destroy: () => undefined },
        } as unknown as Awaited<ReturnType<NonNullable<ProviderContext['open']>>>),
    };
    await expect(
      new TwitterProvider().resolve(new URL('https://t.co/explore123'), context),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });
  });

  it('rejects a t.co link pointing to an off-site URL', async () => {
    const context: ProviderContext = {
      ...contextFor(gifPost),
      open: () =>
        Promise.resolve({
          status: 301,
          headers: { location: 'https://example.com/article' },
          url: 'https://t.co/offsite123',
          body: { destroy: () => undefined },
        } as unknown as Awaited<ReturnType<NonNullable<ProviderContext['open']>>>),
    };
    await expect(
      new TwitterProvider().resolve(new URL('https://t.co/offsite123'), context),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });
  });

  it('rejects a t.co link pointing to a non-standard port', async () => {
    let opened = false;
    const context: ProviderContext = {
      ...contextFor(gifPost),
      open: () => {
        opened = true;
        return Promise.resolve({
          status: 301,
          headers: { location: 'https://x.com:8443/someone/status/1' },
          url: 'https://t.co/port123',
          body: { destroy: () => undefined },
        } as unknown as Awaited<ReturnType<NonNullable<ProviderContext['open']>>>);
      },
    };
    await expect(
      new TwitterProvider().resolve(new URL('https://t.co/port123'), context),
    ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
    expect(opened).toBe(true);
  });
});

describe('SoundCloud track', () => {
  const track: YtdlpInfo = {
    id: 't1',
    title: 'A Track',
    uploader: 'An Artist',
    duration: 180,
    webpage_url: 'https://soundcloud.com/artist/track',
    ext: 'mp3',
    formats: [
      {
        format_id: 'http_mp3',
        ext: 'mp3',
        protocol: 'https',
        vcodec: 'none',
        acodec: 'mp3',
        abr: 128,
      },
      {
        format_id: 'hls_opus',
        ext: 'webm',
        protocol: 'm3u8_native',
        vcodec: 'none',
        acodec: 'opus',
        abr: 64,
      },
    ],
  };

  it('offers audio only, with no empty video group', async () => {
    const media = await new SoundCloudProvider().resolve(
      new URL(track.webpage_url!),
      contextFor(track),
    );
    expect(media.items[0]!.kind).toBe('audio');
    expect(media.items[0]!.plans.every((p) => p.kind === 'audio')).toBe(true);
  });
});

describe('renditions yt-dlp names no codecs for', () => {
  const clip: YtdlpInfo = {
    id: 'clip',
    _type: 'video',
    title: 'CUUUT',
    duration: 30,
    ext: 'mp4',
    formats: [360, 480, 720, 1080].map((height) => ({
      format_id: String(height),
      ext: 'mp4',
      protocol: 'https',
      height,
      url: `https://clips.example.net/${height}.mp4`,
    })),
  };

  it('offers a Twitch clip at every height it comes in', async () => {
    const { TwitchProvider } = await import('./twitch.js');
    const media = await new TwitchProvider().resolve(
      new URL('https://clips.twitch.tv/BadCoweringGoshawkHeyGuys'),
      contextFor(clip),
    );
    expect(media.items[0]?.kind).toBe('video');
    expect(labelsFor(media, 'video')).toEqual(['1080p', '720p', '480p', '360p']);
    expect(media.items[0]?.plans.find((p) => p.kind === 'video')?.fetch).toEqual({
      via: 'ytdlp',
      selector: '1080',
    });
  });

  it('offers no audio extraction from a file whose sound it cannot confirm', async () => {
    const { TwitchProvider } = await import('./twitch.js');
    const media = await new TwitchProvider().resolve(
      new URL('https://clips.twitch.tv/BadCoweringGoshawkHeyGuys'),
      contextFor(clip),
    );
    expect(labelsFor(media, 'audio')).toEqual([]);
  });

  it('offers a Snapchat Spotlight that yt-dlp returns as a single rendition', async () => {
    const { SnapchatProvider } = await import('./snapchat.js');
    const spotlight: YtdlpInfo = {
      id: 'spot',
      _type: 'video',
      title: 'Spotlight',
      duration: 15,
      format_id: '0',
      url: 'https://bolt-gcdn.sc-cdn.net/x/abc.27.IRZXSOY',
      ext: 'mp4',
      protocol: 'https',
      width: 540,
      height: 960,
    };
    const media = await new SnapchatProvider().resolve(
      new URL('https://www.snapchat.com/spotlight/W7_EDlXWTBiXAEEniNoMPwAAYYXV'),
      contextFor(spotlight),
    );
    expect(media.items[0]?.kind).toBe('video');
    expect(media.items[0]?.plans.find((p) => p.kind === 'video')?.fetch).toEqual({
      via: 'ytdlp',
      selector: '0',
    });
  });
});

describe('failure handling', () => {
  it('reports a link with nothing downloadable rather than returning an empty result', async () => {
    const empty: YtdlpInfo = { id: 'x', title: 'nothing here', formats: [] };
    await expect(
      new YouTubeProvider().resolve(
        new URL('https://www.youtube.com/watch?v=x'),
        contextFor(empty),
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_UNAVAILABLE' });
  });

  it('never spends a probe on Reddit, which answers 403 to this address', async () => {
    const empty: YtdlpInfo = { id: 'x', title: 'nothing here', formats: [] };
    let probed = false;
    const context: ProviderContext = {
      ...contextFor(empty),
      probe: () => {
        probed = true;
        return Promise.resolve(empty);
      },
    };

    await expect(
      new RedditProvider().resolve(new URL('https://www.reddit.com/r/a/comments/b/c'), context),
    ).rejects.toThrow();
    expect(probed).toBe(false);
  });

  it('surfaces a probe failure unchanged', async () => {
    const context: ProviderContext = {
      ...contextFor({}),
      probe: () => Promise.reject(new SeraError('PRIVATE_CONTENT', 'nope')),
    };
    await expect(
      new InstagramProvider().resolve(new URL('https://www.instagram.com/p/X'), context),
    ).rejects.toMatchObject({ code: 'PRIVATE_CONTENT' });
  });

  it('refuses a Twitch channel URL before making a request', async () => {
    const { TwitchProvider } = await import('./twitch.js');
    let probed = false;
    const context: ProviderContext = {
      ...contextFor({}),
      probe: () => {
        probed = true;
        return Promise.resolve({});
      },
    };
    await expect(
      new TwitchProvider().resolve(new URL('https://www.twitch.tv/somestreamer'), context),
    ).rejects.toMatchObject({ code: 'LIVE_IN_PROGRESS' });
    expect(probed).toBe(false);
  });

  it('reads a Spotlight link copied from the creator page as the Spotlight itself', async () => {
    const { SnapchatProvider } = await import('./snapchat.js');
    const { normalizeForProvider } = await import('./index.js');
    const provider = new SnapchatProvider();
    const canonical = normalizeForProvider(
      provider,
      new URL('https://www.snapchat.com/@kkaymamaz/spotlight/W7_EDlXWTBiXAEEniNoMPwAAYcnR?lang=en'),
    );
    expect(canonical.toString()).toBe(
      'https://www.snapchat.com/spotlight/W7_EDlXWTBiXAEEniNoMPwAAYcnR?lang=en',
    );

    let probed: string | undefined;
    const context: ProviderContext = {
      ...contextFor({}),
      probe: (url) => {
        probed = url;
        return Promise.reject(new SeraError('MEDIA_UNAVAILABLE', 'stop here'));
      },
    };
    await expect(provider.resolve(canonical, context)).rejects.toMatchObject({
      code: 'MEDIA_UNAVAILABLE',
    });
    expect(probed).toBe(canonical.toString());
  });

  it('leaves other Snapchat paths for the public-surface check', async () => {
    const { SnapchatProvider } = await import('./snapchat.js');
    const { normalizeForProvider } = await import('./index.js');
    expect(
      normalizeForProvider(new SnapchatProvider(), new URL('https://www.snapchat.com/@kkaymamaz'))
        .pathname,
    ).toBe('/@kkaymamaz');
  });

  it('refuses a non-public Snapchat path before making a request', async () => {
    const { SnapchatProvider } = await import('./snapchat.js');
    await expect(
      new SnapchatProvider().resolve(new URL('https://www.snapchat.com/u/private'), contextFor({})),
    ).rejects.toMatchObject({ code: 'PRIVATE_CONTENT' });
  });
});

describe('extractor tuning reaches the download', () => {
  it("puts a provider's extractor args on the plans it builds", async () => {
    const tuned: ProviderContext = {
      ...contextFor(youtubeInfo),
      config: { ...config, youtube: { ...config.youtube, playerClients: 'tv,default' } },
    };
    const media = await new YouTubeProvider().resolve(
      new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      tuned,
    );

    const ytdlpPlans = media.items[0]!.plans.filter((plan) => plan.fetch.via === 'ytdlp');
    expect(ytdlpPlans.length).toBeGreaterThan(0);
    for (const plan of ytdlpPlans) {
      const args = plan.fetch.via === 'ytdlp' ? plan.fetch.extractorArgs : undefined;
      expect(args).toContain('youtube:player_client=tv,default');
    }
  });

  it('asks for no player client unless the operator configures one', async () => {
    const media = await new YouTubeProvider().resolve(
      new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      contextFor(youtubeInfo),
    );
    for (const plan of media.items[0]!.plans) {
      if (plan.fetch.via === 'ytdlp') expect(plan.fetch.extractorArgs).toBeUndefined();
    }
  });

  it('leaves plans alone for a provider that declares none', async () => {
    const media = await new TwitterProvider().resolve(
      new URL('https://x.com/someone/status/1'),
      contextFor(youtubeInfo),
    );
    expect(media.items.length).toBeGreaterThan(0);
    for (const plan of media.items[0]!.plans) {
      if (plan.fetch.via === 'ytdlp') expect(plan.fetch.extractorArgs).toBeUndefined();
    }
  });

  it('sets useExtractors default for extraAllowedHosts with GenericProvider', async () => {
    let probeOptions: Parameters<ProviderContext['probe']>[1];
    const genericContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      config: { ...config, extraAllowedHosts: ['example.com'] },
      probe: (_url, opts) => {
        probeOptions = opts;
        return Promise.resolve(youtubeInfo);
      },
    };
    const media = await new GenericProvider().resolve(
      new URL('https://example.com/video.mp4'),
      genericContext,
    );
    expect(probeOptions?.useExtractors).toBe('default');
    const ytdlpPlans = media.items[0]!.plans.filter((plan) => plan.fetch.via === 'ytdlp');
    expect(ytdlpPlans.length).toBeGreaterThan(0);
    for (const plan of ytdlpPlans) {
      if (plan.fetch.via === 'ytdlp') {
        expect(plan.fetch.useExtractors).toBe('default');
      }
    }
  });

  it('falls back to yt-dlp default extractors on generic public pages without HTML media', async () => {
    let probed = false;
    const genericContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      fetchText: (target) =>
        Promise.resolve({
          body: '<html><head><title>Embedded</title></head><body></body></html>',
          url: target.toString(),
        }),
      probe: (_url, opts) => {
        probed = true;
        expect(opts?.useExtractors).toBe('default');
        return Promise.resolve(youtubeInfo);
      },
    };
    const media = await new GenericProvider().resolve(
      new URL('https://public-video-site.example/watch/42'),
      genericContext,
    );
    expect(probed).toBe(true);
    expect(media.items.length).toBeGreaterThan(0);
  });

  it('blocks SSRF redirects to private IP addresses in assertRobotsAllows', async () => {
    const ssrfContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      fetchText: () =>
        Promise.resolve({
          body: 'User-agent: *\nAllow: /\n',
          url: 'http://169.254.169.254/latest/meta-data/',
        }),
    };
    await expect(
      assertRobotsAllows(new URL('https://public-site.example/video'), ssrfContext),
    ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
  });

  it('rethrows CANCELLED in assertRobotsAllows and never caches transient errors or timeouts', async () => {
    const freshConfig = loadConfig({
      NODE_ENV: 'test',
      SERA_SECRET: 'robots-transient-secret',
      SERA_DATA_DIR: '.data/test',
    });

    const cancelledContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      config: freshConfig,
      fetchText: () => Promise.reject(new SeraError('CANCELLED', 'aborted')),
    };
    await expect(
      assertRobotsAllows(new URL('https://cancel-robots.example/watch'), cancelledContext),
    ).rejects.toMatchObject({ code: 'CANCELLED' });

    let attempts = 0;
    const flakyContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      config: freshConfig,
      fetchText: (target) => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new SeraError('TIMEOUT', 'robots timed out'));
        }
        if (attempts === 2) {
          return Promise.reject(
            new SeraError('NETWORK_ERROR', 'upstream down', { detail: 'GET 503' }),
          );
        }
        return Promise.resolve({
          body: 'User-agent: *\nDisallow: /private\n',
          url: target.toString(),
        });
      },
    };
    await assertRobotsAllows(new URL('https://flaky-robots.example/private/1'), flakyContext);
    await assertRobotsAllows(new URL('https://flaky-robots.example/private/1'), flakyContext);
    await expect(
      assertRobotsAllows(new URL('https://flaky-robots.example/private/1'), flakyContext),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });
    expect(attempts).toBe(3);
  });

  it('re-checks robots.txt when GenericProvider page fetch redirects to a disallowed origin or path', async () => {
    const redirectConfig = loadConfig({
      NODE_ENV: 'test',
      SERA_SECRET: 'robots-redirect-secret',
      SERA_DATA_DIR: '.data/test',
    });

    const pathRedirectContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      config: redirectConfig,
      fetchText: (target) => {
        if (target.pathname === '/robots.txt') {
          return Promise.resolve({
            body: 'User-agent: *\nDisallow: /secret\n',
            url: target.toString(),
          });
        }
        return Promise.resolve({
          body: '<html><body><video src="https://cdn.example/clip.mp4"></video></body></html>',
          url: 'https://redirect-host.example/secret/video',
        });
      },
      probe: () => Promise.reject(new SeraError('UNSUPPORTED_SOURCE', 'no')),
    };
    await expect(
      new GenericProvider().resolve(
        new URL('https://redirect-host.example/public'),
        pathRedirectContext,
      ),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_SOURCE',
      detail: 'robots.txt disallows /secret/video',
    });

    const crossOriginContext: ProviderContext = {
      ...contextFor(youtubeInfo),
      config: redirectConfig,
      fetchText: (target) => {
        if (target.hostname === 'origin-a.example' && target.pathname === '/robots.txt') {
          return Promise.resolve({ body: 'User-agent: *\nAllow: /\n', url: target.toString() });
        }
        if (target.hostname === 'origin-b.example' && target.pathname === '/robots.txt') {
          return Promise.resolve({ body: 'User-agent: *\nDisallow: /\n', url: target.toString() });
        }
        return Promise.resolve({
          body: '<html><body><video src="https://cdn.example/clip.mp4"></video></body></html>',
          url: 'https://origin-b.example/watch/1',
        });
      },
      probe: () => Promise.reject(new SeraError('UNSUPPORTED_SOURCE', 'no')),
    };
    await expect(
      new GenericProvider().resolve(new URL('https://origin-a.example/go'), crossOriginContext),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_SOURCE',
      detail: 'robots.txt disallows /watch/1',
    });
  });
});
