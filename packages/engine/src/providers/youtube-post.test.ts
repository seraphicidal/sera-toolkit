import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { SeraError, seraError } from '../errors.js';
import { classifyYtdlpFailure } from '../extract/ytdlp.js';
import type { YtdlpInfo } from '../extract/ytdlp-types.js';
import { silentLogger } from '../logging.js';
import { normalizeUrl } from '../security/url.js';
import type { ProviderContext } from './types.js';
import { YouTubeProvider } from './youtube.js';
import {
  extractCommunityPosts,
  extractYtInitialData,
  parseGoogleImageUrl,
  parseYoutubeCommunityUrl,
  YOUTUBE_POST_HEADERS,
} from './youtube-post.js';

const config = loadConfig({
  NODE_ENV: 'test',
  SERA_SECRET: 'test-secret',
  SERA_DATA_DIR: '.data/test',
});

const POST_ID = 'UgkxzYHXN_AZxRuPd_6Rzhco1SIKT3ifYZqj';

function wrapHtml(data: unknown, style: 'var' | 'window' | 'mobile' = 'var'): string {
  const json = JSON.stringify(data);
  if (style === 'window') {
    return `<!doctype html><html><head><script>window["ytInitialData"] = ${json};</script></head></html>`;
  }
  if (style === 'mobile') {
    const escaped = json
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\{/g, '\\x7b')
      .replace(/\}/g, '\\x7d');
    return `<!doctype html><html><head><script>var ytInitialData = '${escaped}';</script></head></html>`;
  }
  return `<!doctype html><html><head><script>var ytInitialData = ${json};</script></head></html>`;
}

function pageWithPost(
  post: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    metadata: {
      channelMetadataRenderer: {
        title: 'Test Creator',
        channelUrl: 'https://www.youtube.com/channel/UC1234567890',
      },
    },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            backstagePostThreadRenderer: {
                              post,
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
    ...extra,
  };
}

function makeVideoInfo(videoId: string, title = 'Attached Video'): YtdlpInfo {
  return {
    id: videoId,
    _type: 'video',
    title,
    uploader: 'Test Creator',
    webpage_url: `https://www.youtube.com/watch?v=${videoId}`,
    duration: 95,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    formats: [
      {
        format_id: '140',
        ext: 'm4a',
        protocol: 'https',
        acodec: 'mp4a.40.2',
        vcodec: 'none',
        abr: 128,
        filesize: 1_500_000,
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
        filesize: 25_000_000,
      },
    ],
  };
}

function makeContext(overrides: Partial<ProviderContext> = {}): ProviderContext {
  return {
    config,
    logger: silentLogger(),
    probe: () => Promise.reject(new Error('unexpected probe')),
    fetchText: () => Promise.reject(new Error('unexpected fetchText')),
    head: () =>
      Promise.resolve({
        status: 200,
        contentType: 'image/png',
        contentLength: 120_000,
        url: 'https://yt3.ggpht.com/x=s0',
      }),
    ...overrides,
  };
}

describe('YouTube community URL parsing and normalization', () => {
  const provider = new YouTubeProvider();
  const canonical = (raw: string): string =>
    normalizeUrl(provider.normalize(new URL(raw))).toString();

  it('normalizes every single-post URL form to /post/<id>', () => {
    const expected = `https://www.youtube.com/post/${POST_ID}`;
    expect(canonical(`https://youtube.com/post/${POST_ID}`)).toBe(expected);
    expect(
      canonical(`https://www.youtube.com/post/${POST_ID}?si=abc&feature=shared&lc=Ugz123`),
    ).toBe(expected);
    expect(canonical(`https://m.youtube.com/post/${POST_ID}`)).toBe(expected);
    expect(canonical(`https://www.youtube.com/Post/${POST_ID}`)).toBe(expected);
    expect(
      canonical(`https://www.youtube.com/channel/UCg8HWoPf9vxCiTgvG7uKuuw/community?lb=${POST_ID}`),
    ).toBe(expected);
    expect(canonical(`https://www.youtube.com/@sonwooang/community?lb=${POST_ID}&si=track`)).toBe(
      expected,
    );
    expect(canonical(`https://www.youtube.com/@sonwooang/posts?lb=${POST_ID}`)).toBe(expected);
    expect(canonical(`https://www.youtube.com/c/SomeCreator/community?lb=${POST_ID}`)).toBe(
      expected,
    );
    expect(canonical(`https://www.youtube.com/user/SomeUser/posts?lb=${POST_ID}`)).toBe(expected);
    expect(canonical(`https://m.youtube.com/channel/UC123/community?lb=${POST_ID}`)).toBe(expected);
    expect(canonical(`https://www.youtube.com/community?lb=${POST_ID}`)).toBe(expected);
    expect(canonical(`https://www.youtube.com/posts?lb=${POST_ID}`)).toBe(expected);
  });

  it('normalizes channel posts and community tabs without lb', () => {
    expect(canonical('https://youtube.com/@sonwooang/Posts?si=abc')).toBe(
      'https://www.youtube.com/@sonwooang/posts',
    );
    expect(canonical('https://m.youtube.com/@sonwooang/community')).toBe(
      'https://www.youtube.com/@sonwooang/community',
    );
    expect(canonical('https://www.youtube.com/channel/UC123/posts')).toBe(
      'https://www.youtube.com/channel/UC123/posts',
    );
    expect(canonical('https://www.youtube.com/c/MyChannel/community')).toBe(
      'https://www.youtube.com/c/MyChannel/community',
    );
    expect(canonical('https://www.youtube.com/user/OldUser/posts')).toBe(
      'https://www.youtube.com/user/OldUser/posts',
    );
  });

  it('marks /post without an id as invalid-post', () => {
    expect(parseYoutubeCommunityUrl(new URL('https://www.youtube.com/post/'))).toEqual({
      kind: 'invalid-post',
    });
    expect(
      parseYoutubeCommunityUrl(new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ')),
    ).toBeUndefined();
  });
});

describe('ytInitialData and Google image URL helpers', () => {
  it('extracts ytInitialData across var, window, mobile escaped strings, and embedded script-like strings', () => {
    const payload = { contents: { note: 'edge };</script> "escaped" text' }, ok: true };
    expect(extractYtInitialData(wrapHtml(payload, 'var'))).toEqual(payload);
    expect(extractYtInitialData(wrapHtml(payload, 'window'))).toEqual(payload);
    expect(extractYtInitialData(wrapHtml(payload, 'mobile'))).toEqual(payload);
  });

  it('upgrades yt3.ggpht.com URLs containing multiple = signs to =s0 and detects -rwa animated hint', () => {
    const staticImg = parseGoogleImageUrl(
      'https://yt3.ggpht.com/dHtZKTXUaTLRNfRZULFdstQpTZpNwb3jmas2fx73ViVRlBaf43253Jnp4GdBP83yg4HCzxL-p4wPpZs=s852-c-fcrop64=1,08d00000f72fffff-rw-nd-v1',
    );
    expect(staticImg).toEqual({
      fullUrl:
        'https://yt3.ggpht.com/dHtZKTXUaTLRNfRZULFdstQpTZpNwb3jmas2fx73ViVRlBaf43253Jnp4GdBP83yg4HCzxL-p4wPpZs=s0',
      fallbackUrl:
        'https://yt3.ggpht.com/dHtZKTXUaTLRNfRZULFdstQpTZpNwb3jmas2fx73ViVRlBaf43253Jnp4GdBP83yg4HCzxL-p4wPpZs=s852-c-fcrop64=1,08d00000f72fffff-rw-nd-v1',
      animatedWebpUrl:
        'https://yt3.ggpht.com/dHtZKTXUaTLRNfRZULFdstQpTZpNwb3jmas2fx73ViVRlBaf43253Jnp4GdBP83yg4HCzxL-p4wPpZs=s0-rwa',
      isAnimatedHint: false,
    });

    const animImg = parseGoogleImageUrl(
      '//yt3.ggpht.com/y0qa5sKI_UFn81psGGWDxfATvNQy44VA1eaoW8YGUNVJYCd1tOJz0XuSeF5xQEbXBP9xT9lrHngu=s480-c-fcrop64=1,00000000ffffffff-nd-v1-rwa',
    );
    expect(animImg?.fullUrl).toBe(
      'https://yt3.ggpht.com/y0qa5sKI_UFn81psGGWDxfATvNQy44VA1eaoW8YGUNVJYCd1tOJz0XuSeF5xQEbXBP9xT9lrHngu=s0',
    );
    expect(animImg?.isAnimatedHint).toBe(true);

    expect(parseGoogleImageUrl('https://evil.example/a=s400')).toBeUndefined();
    expect(parseGoogleImageUrl('http://yt3.ggpht.com/a=s400')).toBeUndefined();
    expect(parseGoogleImageUrl('https://user:pass@yt3.ggpht.com/a=s400')).toBeUndefined();
  });
});

describe('YouTubeProvider community post resolution', () => {
  const provider = new YouTubeProvider();

  it('resolves a single static image post to full-res =s0 with detected container and preview thumbnail', async () => {
    const html = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          authorText: {
            runs: [
              {
                text: 'Artist',
                navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@artist' } },
              },
            ],
          },
          contentText: { runs: [{ text: 'New illustration!' }] },
          backstageAttachment: {
            backstageImageRenderer: {
              image: {
                thumbnails: [
                  {
                    url: 'https://yt3.ggpht.com/imgToken1=s400-c-fcrop64=1,00000000ffffffff-rw-nd-v1',
                    width: 400,
                    height: 400,
                  },
                  {
                    url: 'https://yt3.ggpht.com/imgToken1=s1024-c-fcrop64=1,00000000ffffffff-rw-nd-v1',
                    width: 1024,
                    height: 1024,
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const fetchText = vi.fn().mockResolvedValue({
      body: html,
      url: `https://www.youtube.com/post/${POST_ID}`,
    });
    const head = vi.fn().mockResolvedValue({
      status: 200,
      contentType: 'image/png',
      contentLength: 450_000,
      url: 'https://yt3.ggpht.com/imgToken1=s0',
    });

    const media = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({ fetchText, head }),
    );

    expect(fetchText).toHaveBeenCalledWith(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      4 * 1024 * 1024,
      { headers: YOUTUBE_POST_HEADERS, keepCookies: true },
    );
    expect(media.type).toBe('single');
    expect(media.title).toBe('New illustration!');
    expect(media.author).toBe('Artist');
    expect(media.authorUrl).toBe('https://www.youtube.com/@artist');
    expect(media.items).toHaveLength(1);
    expect(media.items[0]?.kind).toBe('image');
    expect(media.items[0]?.container).toBe('png');
    expect(media.items[0]?.thumbnailUrl).toBe(
      'https://yt3.ggpht.com/imgToken1=s400-c-fcrop64=1,00000000ffffffff-rw-nd-v1',
    );
    expect(media.items[0]?.plans[0]?.fetch).toEqual({
      via: 'direct',
      url: 'https://yt3.ggpht.com/imgToken1=s0',
    });
    expect(media.metadata?.communityPost).toBe(true);
    expect(media.metadata?.postType).toBe('image');
  });

  it('resolves an animated GIF community post with GIF, Animated WebP, MP4, and WebM plans', async () => {
    const html = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          authorText: { runs: [{ text: 'Animator' }] },
          contentText: { runs: [{ text: 'Looping animation' }] },
          backstageAttachment: {
            backstageImageRenderer: {
              image: {
                thumbnails: [
                  {
                    url: 'https://yt3.ggpht.com/gifToken=s480-c-fcrop64=1,00000000ffffffff-nd-v1-rwa',
                    width: 480,
                    height: 480,
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const media = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: html, url: `https://www.youtube.com/post/${POST_ID}` }),
        head: vi.fn().mockResolvedValue({
          status: 200,
          contentType: 'image/gif',
          contentLength: 14_981_633,
          url: 'https://yt3.ggpht.com/gifToken=s0',
        }),
      }),
    );

    expect(media.type).toBe('single');
    expect(media.items[0]?.kind).toBe('gif');
    expect(media.items[0]?.container).toBe('gif');
    expect(media.items[0]?.plans.map((p) => `${p.kind}/${p.container}/${p.label}`)).toEqual([
      'gif/gif/Original',
      'gif/webp/Animated WebP',
      'video/mp4/MP4',
      'video/webm/WebM',
    ]);
    expect(media.items[0]?.plans[0]?.fetch).toEqual({
      via: 'direct',
      url: 'https://yt3.ggpht.com/gifToken=s0',
    });
    expect(media.items[0]?.plans[1]?.fetch).toEqual({
      via: 'direct',
      url: 'https://yt3.ggpht.com/gifToken=s0-rwa',
    });
    expect(media.items[0]?.plans[2]?.convert).toEqual({ kind: 'video', container: 'mp4' });
  });

  it('resolves a multi-image carousel post mixing static images and animated GIFs', async () => {
    const html = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          authorText: { runs: [{ text: 'sonwooang' }] },
          contentText: { runs: [{ text: '즐거운 크리스마스' }] },
          backstageAttachment: {
            postMultiImageRenderer: {
              images: [
                {
                  backstageImageRenderer: {
                    image: {
                      thumbnails: [
                        {
                          url: 'https://yt3.ggpht.com/slide1=s852-c-fcrop64=1,08d00000f72fffff-rw-nd-v1',
                          width: 852,
                          height: 852,
                        },
                      ],
                    },
                  },
                },
                {
                  backstageImageRenderer: {
                    image: {
                      thumbnails: [
                        {
                          url: 'https://yt3.ggpht.com/slide2=s480-c-fcrop64=1,00000000ffffffff-nd-v1-rwa',
                          width: 480,
                          height: 480,
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      }),
    );

    const head = vi.fn().mockImplementation((u: URL) => {
      if (u.toString().includes('slide2')) {
        return Promise.resolve({
          status: 200,
          contentType: 'image/gif',
          contentLength: 2_000_000,
          url: u.toString(),
        });
      }
      return Promise.resolve({
        status: 200,
        contentType: 'image/jpeg',
        contentLength: 300_000,
        url: u.toString(),
      });
    });

    const media = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: html, url: `https://www.youtube.com/post/${POST_ID}` }),
        head,
      }),
    );

    expect(media.type).toBe('collection');
    expect(media.items).toHaveLength(2);
    expect(media.items[0]?.kind).toBe('image');
    expect(media.items[0]?.container).toBe('jpg');
    expect(media.items[1]?.kind).toBe('gif');
    expect(media.items[1]?.container).toBe('gif');
    expect(media.metadata?.postType).toBe('carousel');
  });

  it('resolves image polls and image quizzes with choice labels as item titles', async () => {
    const html = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          authorText: { runs: [{ text: 'Poller' }] },
          contentText: { runs: [{ text: 'Pick your favorite design' }] },
          backstageAttachment: {
            pollRenderer: {
              choices: [
                {
                  text: { runs: [{ text: 'Design A' }] },
                  image: {
                    thumbnails: [
                      { url: 'https://yt3.ggpht.com/optA=s640-rw', width: 640, height: 640 },
                    ],
                  },
                },
                {
                  text: { runs: [{ text: 'Design B' }] },
                  image: {
                    thumbnails: [
                      { url: 'https://yt3.ggpht.com/optB=s640-rw', width: 640, height: 640 },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
    );

    const media = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: html, url: `https://www.youtube.com/post/${POST_ID}` }),
      }),
    );

    expect(media.type).toBe('collection');
    expect(media.items.map((item) => item.title)).toEqual(['Design A', 'Design B']);
    expect(media.metadata?.postType).toBe('image-poll');

    const quizPage = extractCommunityPosts(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          backstageAttachment: {
            quizRenderer: {
              choices: [
                {
                  text: { runs: [{ text: 'Answer 1' }] },
                  image: {
                    thumbnails: [
                      { url: 'https://yt3.ggpht.com/q1=s640-rw', width: 640, height: 640 },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
    );
    expect(quizPage.posts[0]?.attachmentKind).toBe('image-quiz');
    expect(quizPage.posts[0]?.images[0]?.label).toBe('Answer 1');
  });

  it('delegates attached video, short, and playlist posts to yt-dlp with explicit fetch targets', async () => {
    const videoHtml = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          contentText: { runs: [{ text: 'Check out our new episode!' }] },
          backstageAttachment: {
            videoRenderer: {
              videoId: 'as_kxJn4Xwc',
              title: { runs: [{ text: 'Camera Robot' }] },
            },
          },
        },
      }),
    );
    const probe = vi.fn().mockResolvedValue(makeVideoInfo('as_kxJn4Xwc', 'Camera Robot'));

    const videoMedia = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: videoHtml, url: `https://www.youtube.com/post/${POST_ID}` }),
        probe,
      }),
    );

    expect(probe).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=as_kxJn4Xwc',
      expect.objectContaining({ playlist: false }),
    );
    expect(videoMedia.url).toBe(`https://www.youtube.com/post/${POST_ID}`);
    const ytdlpPlans = videoMedia.items
      .flatMap((i) => i.plans)
      .filter((p) => p.fetch.via === 'ytdlp');
    expect(ytdlpPlans.length).toBeGreaterThan(0);
    expect(
      ytdlpPlans.every(
        (p) =>
          p.fetch.via === 'ytdlp' &&
          p.fetch.target === 'https://www.youtube.com/watch?v=as_kxJn4Xwc',
      ),
    ).toBe(true);
    expect(videoMedia.metadata?.postType).toBe('video');

    const shortHtml = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          backstageAttachment: {
            shortsLockupViewModel: {
              onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'ShOrTvId123' } } },
            },
          },
        },
      }),
    );
    const shortProbe = vi.fn().mockResolvedValue(makeVideoInfo('ShOrTvId123', 'A Short'));
    const shortMedia = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: shortHtml, url: `https://www.youtube.com/post/${POST_ID}` }),
        probe: shortProbe,
      }),
    );
    expect(shortProbe).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=ShOrTvId123',
      expect.anything(),
    );
    expect(shortMedia.items[0]?.title).toBe('A Short');

    const playlistHtml = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          backstageAttachment: {
            playlistRenderer: {
              playlistId: 'PLYH8WvNV1YElE78ql2vvcOURM1tve_njn',
              title: { simpleText: 'Livestreams' },
            },
          },
        },
      }),
    );
    const playlistProbe = vi.fn().mockResolvedValue({
      _type: 'playlist',
      title: 'Livestreams',
      webpage_url: 'https://www.youtube.com/playlist?list=PLYH8WvNV1YElE78ql2vvcOURM1tve_njn',
      entries: [makeVideoInfo('vidOne12345', 'Ep 1'), makeVideoInfo('vidTwo12345', 'Ep 2')],
    });
    const playlistMedia = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi.fn().mockResolvedValue({
          body: playlistHtml,
          url: `https://www.youtube.com/post/${POST_ID}`,
        }),
        probe: playlistProbe,
      }),
    );
    expect(playlistProbe).toHaveBeenCalledWith(
      'https://www.youtube.com/playlist?list=PLYH8WvNV1YElE78ql2vvcOURM1tve_njn',
      expect.objectContaining({ playlist: true }),
    );
    expect(playlistMedia.type).toBe('playlist');
    expect(playlistMedia.items).toHaveLength(2);
    expect(playlistMedia.metadata?.postType).toBe('playlist');
  });

  it('unwraps sharedPostRenderer reposts and resolves YouTube links inside text/quiz posts', async () => {
    const sharedHtml = wrapHtml(
      pageWithPost({
        sharedPostRenderer: {
          postId: POST_ID,
          displayName: { runs: [{ text: 'Sharer' }] },
          content: { runs: [{ text: 'Sharing this awesome art' }] },
          originalPost: {
            backstagePostRenderer: {
              postId: 'UgkxOriginalPost123456',
              authorText: { runs: [{ text: 'OriginalAuthor' }] },
              contentText: { runs: [{ text: 'Original caption' }] },
              backstageAttachment: {
                backstageImageRenderer: {
                  image: {
                    thumbnails: [
                      { url: 'https://yt3.ggpht.com/sharedImg=s800-rw', width: 800, height: 800 },
                    ],
                  },
                },
              },
            },
          },
        },
      }),
    );

    const sharedMedia = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: sharedHtml, url: `https://www.youtube.com/post/${POST_ID}` }),
      }),
    );
    expect(sharedMedia.author).toBe('Sharer');
    expect(sharedMedia.items).toHaveLength(1);
    expect(sharedMedia.items[0]?.plans[0]?.fetch).toEqual({
      via: 'direct',
      url: 'https://yt3.ggpht.com/sharedImg=s0',
    });

    const linkedQuizHtml = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          contentText: {
            runs: [
              { text: 'Watch full video: ' },
              {
                text: 'https://youtu.be/dQw4w9WgXcQ',
                navigationEndpoint: {
                  urlEndpoint: {
                    url: 'https://www.youtube.com/redirect?q=https%3A%2F%2Fyoutu.be%2FdQw4w9WgXcQ',
                  },
                },
              },
            ],
          },
          backstageAttachment: {
            quizRenderer: { choices: [{ text: { runs: [{ text: 'Helium' }] } }] },
          },
        },
      }),
    );
    const probe = vi.fn().mockResolvedValue(makeVideoInfo('dQw4w9WgXcQ', 'Helium Video'));
    const linkedMedia = await provider.resolve(
      new URL(`https://www.youtube.com/post/${POST_ID}`),
      makeContext({
        fetchText: vi.fn().mockResolvedValue({
          body: linkedQuizHtml,
          url: `https://www.youtube.com/post/${POST_ID}`,
        }),
        probe,
      }),
    );
    expect(probe).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      expect.anything(),
    );
    expect(linkedMedia.metadata?.postType).toBe('linked-video');
  });

  it('aggregates media across a channel posts tab URL', async () => {
    const tabHtml = wrapHtml({
      metadata: {
        channelMetadataRenderer: {
          title: 'Gallery Channel',
          channelUrl: 'https://www.youtube.com/channel/UC999',
        },
      },
      contents: {
        tabs: [
          {
            backstagePostThreadRenderer: {
              post: {
                backstagePostRenderer: {
                  postId: 'UgkxPostOne123456',
                  contentText: { runs: [{ text: 'First post' }] },
                  backstageAttachment: {
                    backstageImageRenderer: {
                      image: {
                        thumbnails: [
                          { url: 'https://yt3.ggpht.com/ch1=s640-rw', width: 640, height: 640 },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
          {
            backstagePostThreadRenderer: {
              post: {
                backstagePostRenderer: {
                  postId: 'UgkxPostTwo123456',
                  contentText: { runs: [{ text: 'Second post' }] },
                  backstageAttachment: {
                    backstageImageRenderer: {
                      image: {
                        thumbnails: [
                          { url: 'https://yt3.ggpht.com/ch2=s640-rw', width: 640, height: 640 },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    });

    const media = await provider.resolve(
      new URL('https://www.youtube.com/@gallery/posts'),
      makeContext({
        fetchText: vi
          .fn()
          .mockResolvedValue({ body: tabHtml, url: 'https://www.youtube.com/@gallery/posts' }),
      }),
    );

    expect(media.type).toBe('collection');
    expect(media.title).toBe('Gallery Channel — Posts');
    expect(media.items).toHaveLength(2);
    expect(media.metadata?.postType).toBe('channel-posts');
  });

  it('returns definitive error codes for text-only, members-only, unavailable, consent-blocked, and bad tab errors', async () => {
    const textOnlyHtml = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          contentText: { runs: [{ text: 'Just saying hi!' }] },
        },
      }),
    );
    await expect(
      provider.resolve(
        new URL(`https://www.youtube.com/post/${POST_ID}`),
        makeContext({
          fetchText: vi.fn().mockResolvedValue({
            body: textOnlyHtml,
            url: `https://www.youtube.com/post/${POST_ID}`,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_UNAVAILABLE' });

    const membersHtml = wrapHtml(
      pageWithPost({
        backstagePostRenderer: {
          postId: POST_ID,
          sponsorsOnlyBadge: {
            sponsorsOnlyBadgeRenderer: { label: { simpleText: 'Members only' } },
          },
          contentText: { runs: [{ text: 'Exclusive update' }] },
        },
      }),
    );
    await expect(
      provider.resolve(
        new URL(`https://www.youtube.com/post/${POST_ID}`),
        makeContext({
          fetchText: vi.fn().mockResolvedValue({
            body: membersHtml,
            url: `https://www.youtube.com/post/${POST_ID}`,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'PRIVATE_CONTENT' });

    const unavailableHtml = wrapHtml({
      alerts: [{ alertRenderer: { text: { simpleText: 'This post is unavailable.' } } }],
    });
    await expect(
      provider.resolve(
        new URL(`https://www.youtube.com/post/${POST_ID}`),
        makeContext({
          fetchText: vi.fn().mockResolvedValue({
            body: unavailableHtml,
            url: `https://www.youtube.com/post/${POST_ID}`,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_UNAVAILABLE' });

    await expect(
      provider.resolve(
        new URL(`https://www.youtube.com/post/${POST_ID}`),
        makeContext({
          fetchText: vi.fn().mockResolvedValue({
            body: '<html>consent</html>',
            url: 'https://consent.youtube.com/m?continue=...',
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'SOURCE_BLOCKED' });

    await expect(
      provider.resolve(new URL('https://www.youtube.com/post/'), makeContext()),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });

    await expect(
      provider.resolve(
        new URL(`https://www.youtube.com/post/${POST_ID}`),
        makeContext({
          fetchText: vi
            .fn()
            .mockRejectedValue(seraError('MEDIA_UNAVAILABLE', { detail: 'GET 404' })),
        }),
      ),
    ).rejects.toBeInstanceOf(SeraError);

    const tabErr = classifyYtdlpFailure(
      'ERROR: [youtube:tab] post: This channel does not have a UgkxzYHXN_AZxRuPd_6Rzhco1SIKT3ifYZqj tab',
      1,
    );
    expect(tabErr.code).toBe('UNSUPPORTED_SOURCE');
  });
});
