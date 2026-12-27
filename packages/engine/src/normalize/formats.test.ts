import { describe, expect, it } from 'vitest';
import type { YtdlpFormat } from '../extract/ytdlp-types.js';
import {
  audioBitrateChoices,
  bestAudio,
  bestVideoPerHeight,
  entryFormats,
  estimateSize,
  fitsInMov,
  fitsInMp4,
  fitsInWebm,
  nativeContainer,
  splitFormats,
  toUsableFormats,
} from './formats.js';
import { buildVideoPlans } from './plans.js';

const youtubeFormats: YtdlpFormat[] = [
  { format_id: 'sb0', ext: 'mhtml', protocol: 'mhtml', vcodec: 'none', acodec: 'none' },
  { format_id: 'sb1', ext: 'mhtml', protocol: 'mhtml', format_note: 'storyboard' },
  {
    format_id: '140',
    ext: 'm4a',
    protocol: 'https',
    acodec: 'mp4a.40.2',
    vcodec: 'none',
    abr: 129,
    filesize: 3_000_000,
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
    filesize: 3_400_000,
  },
  {
    format_id: '251-drc',
    ext: 'webm',
    protocol: 'https',
    acodec: 'opus',
    vcodec: 'none',
    abr: 141,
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
    filesize: 50_000_000,
  },
  {
    format_id: '248',
    ext: 'webm',
    protocol: 'https',
    vcodec: 'vp09.00.40.08',
    acodec: 'none',
    width: 1920,
    height: 1080,
    fps: 30,
    tbr: 3000,
    filesize: 38_000_000,
  },
  {
    format_id: '399',
    ext: 'mp4',
    protocol: 'https',
    vcodec: 'av01.0.08M.08',
    acodec: 'none',
    width: 1920,
    height: 1080,
    fps: 30,
    tbr: 2600,
    filesize: 32_000_000,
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
    filesize: 25_000_000,
  },
  {
    format_id: '135',
    ext: 'mp4',
    protocol: 'https',
    vcodec: 'avc1.4d401e',
    acodec: 'none',
    width: 854,
    height: 480,
    fps: 30,
    tbr: 1000,
    filesize: 12_000_000,
  },
  {
    format_id: '616',
    ext: 'mp4',
    protocol: 'https',
    vcodec: 'vp09.00.40.08',
    acodec: 'none',
    width: 1920,
    height: 1080,
    format_note: 'Premium',
    tbr: 4200,
  },
  {
    format_id: '18',
    ext: 'mp4',
    protocol: 'https',
    vcodec: 'avc1.42001E',
    acodec: 'mp4a.40.2',
    width: 640,
    height: 360,
    fps: 30,
    tbr: 700,
    filesize: 9_000_000,
  },
  {
    format_id: '96',
    ext: 'mp4',
    protocol: 'm3u8_native',
    vcodec: 'avc1.640028',
    acodec: 'mp4a.40.2',
    width: 1920,
    height: 1080,
    tbr: 4500,
  },
];

describe('toUsableFormats', () => {
  const usable = toUsableFormats(youtubeFormats);

  it('drops storyboards', () => {
    expect(usable.some((f) => f.id.startsWith('sb'))).toBe(false);
  });

  it('drops the loudness-normalized audio twins', () => {
    expect(usable.some((f) => f.id.endsWith('-drc'))).toBe(false);
    expect(usable.some((f) => f.id === '140')).toBe(true);
  });

  it('drops the premium duplicate', () => {
    expect(usable.some((f) => f.id === '616')).toBe(false);
  });

  it('keeps every real rendition', () => {
    expect(usable.map((f) => f.id).sort()).toEqual(
      ['135', '136', '137', '140', '18', '248', '251', '399', '96'].sort(),
    );
  });

  it('records whether a size was reported or estimated', () => {
    const exact = usable.find((f) => f.id === '137');
    expect(exact?.filesize).toBe(50_000_000);
    expect(exact?.filesizeIsApproximate).toBe(false);
    const noSize = usable.find((f) => f.id === '96');
    expect(noSize?.filesize).toBeUndefined();
  });

  it('returns nothing for an empty or missing list', () => {
    expect(toUsableFormats(undefined)).toEqual([]);
    expect(toUsableFormats([])).toEqual([]);
    expect(toUsableFormats([{ ext: 'mp4' }])).toEqual([]);
  });

  it('drops entries with neither a video nor an audio codec', () => {
    expect(toUsableFormats([{ format_id: 'x', vcodec: 'none', acodec: 'none' }])).toEqual([]);
  });

  it('treats known video formats when acodec is null as having audio', () => {
    const parsed = toUsableFormats([
      {
        format_id: '0',
        url: 'https://cdn.example.com/v.mp4',
        ext: 'mp4',
        vcodec: 'avc1.640028',
        acodec: null,
        height: 720,
      },
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ id: '0', hasVideo: true, hasAudio: true });
  });

  it('keeps a video rendition yt-dlp names no codecs for, as picture and sound', () => {
    const [format] = toUsableFormats([
      { format_id: '720', ext: 'mp4', protocol: 'https', height: 720 },
    ]);
    expect(format).toMatchObject({ id: '720', hasVideo: true, hasAudio: true, height: 720 });
  });

  it('reads a codec-less audio file as sound only', () => {
    const [format] = toUsableFormats([{ format_id: 'a', ext: 'm4a', protocol: 'https' }]);
    expect(format).toMatchObject({ hasVideo: false, hasAudio: true });
  });

  it('does not mistake a codec-less image for a video', () => {
    expect(toUsableFormats([{ format_id: 'i', ext: 'jpg', protocol: 'https' }])).toEqual([]);
  });

  it('still trusts a codec that says a stream is absent', () => {
    const [format] = toUsableFormats([
      { format_id: 'v', ext: 'mp4', vcodec: 'avc1.64001f', acodec: 'none', height: 720 },
    ]);
    expect(format).toMatchObject({ hasVideo: true, hasAudio: false });
  });

  it('rounds fractional filesize_approx and dimension numbers to safe integers', () => {
    const [format] = toUsableFormats([
      {
        format_id: 'f1',
        ext: 'mp4',
        vcodec: 'avc1.64001f',
        acodec: 'mp4a.40.2',
        width: 1280.4,
        height: 720.6,
        filesize_approx: 1234567.6,
      },
    ]);
    expect(format?.filesize).toBe(1234568);
    expect(Number.isInteger(format?.filesize)).toBe(true);
    expect(format?.width).toBe(1280);
    expect(format?.height).toBe(721);
  });
});

describe('entryFormats', () => {
  it('returns the list yt-dlp gave', () => {
    const formats = [{ format_id: '18', ext: 'mp4' }];
    expect(entryFormats({ formats })).toBe(formats);
  });

  it('reads a single-rendition result as its own format', () => {
    expect(
      entryFormats({
        format_id: '0',
        url: 'https://cdn.example.com/v.mp4',
        ext: 'mp4',
        protocol: 'https',
        width: 540,
        height: 960,
      }),
    ).toEqual([
      {
        format_id: '0',
        url: 'https://cdn.example.com/v.mp4',
        ext: 'mp4',
        protocol: 'https',
        vcodec: null,
        acodec: null,
        width: 540,
        height: 960,
        filesize: null,
        filesize_approx: null,
      },
    ]);
  });

  it('finds nothing when there is neither a list nor a rendition', () => {
    expect(entryFormats({ title: 'x' })).toBeUndefined();
    expect(entryFormats({ url: 'https://example.com/a.mp4' })).toBeUndefined();
  });
});

describe('splitFormats', () => {
  it('separates the three kinds of rendition', () => {
    const { videoOnly, audioOnly, progressive } = splitFormats(toUsableFormats(youtubeFormats));
    expect(videoOnly.map((f) => f.id).sort()).toEqual(['135', '136', '137', '248', '399']);
    expect(audioOnly.map((f) => f.id).sort()).toEqual(['140', '251']);
    expect(progressive.map((f) => f.id).sort()).toEqual(['18', '96']);
  });
});

describe('bestAudio', () => {
  const { audioOnly } = splitFormats(toUsableFormats(youtubeFormats));

  it('prefers a codec that muxes into the requested container without re-encoding', () => {
    expect(bestAudio(audioOnly, 'mp4')?.id).toBe('140');
    expect(bestAudio(audioOnly, 'webm')?.id).toBe('251');
  });

  it('falls back to the highest bitrate when the container does not matter', () => {
    expect(bestAudio(audioOnly, 'any')?.id).toBe('251');
  });

  it('returns nothing when there is no audio', () => {
    expect(bestAudio([])).toBeUndefined();
  });

  it('prefers direct https and original language tracks over m3u8 or dubbed twins', () => {
    const tracks = toUsableFormats([
      {
        format_id: '234-13',
        ext: 'mp4',
        protocol: 'm3u8_native',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        abr: 256,
        language_preference: 10,
        format_note: 'Untested',
      },
      {
        format_id: '140-0',
        ext: 'm4a',
        protocol: 'https',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        abr: 132,
        language: 'ar',
        language_preference: -1,
        format_note: 'Arabic, medium',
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
        format_note: 'English (US) original (default), medium',
      },
    ]);
    expect(bestAudio(tracks, 'mp4')?.id).toBe('140-13');
  });
});

describe('bestVideoPerHeight', () => {
  const { videoOnly } = splitFormats(toUsableFormats(youtubeFormats));
  const best = bestVideoPerHeight(videoOnly);

  it('offers one rendition per height, highest first', () => {
    expect(best.map((f) => f.height)).toEqual([1080, 720, 480]);
  });

  it('prefers H.264 at a given height, because it remuxes into MP4 untouched', () => {
    expect(best[0]?.id).toBe('137');
  });

  it('prefers direct https over m3u8_native even when m3u8 reports a higher bitrate', () => {
    const renditions = toUsableFormats([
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
    ]);
    const picked = bestVideoPerHeight(renditions);
    expect(picked).toHaveLength(1);
    expect(picked[0]?.id).toBe('298');
  });
});

describe('container reasoning', () => {
  it('maps codecs onto the container they belong in', () => {
    expect(nativeContainer('avc1.640028')).toBe('mp4');
    expect(nativeContainer('av01.0.08M.08')).toBe('mp4');
    expect(nativeContainer('vp09.00.40.08')).toBe('webm');
    expect(nativeContainer(undefined)).toBe('mp4');
  });

  it('knows which pairs can share an MP4', () => {
    expect(fitsInMp4('avc1.640028', 'mp4a.40.2')).toBe(true);
    expect(fitsInMp4('av01.0.08M.08', 'mp4a.40.2')).toBe(true);
    expect(fitsInMp4('avc1.640028', 'opus')).toBe(false);

    expect(fitsInMp4('vp09.00.40.08', 'mp4a.40.2')).toBe(true);
    expect(fitsInMp4('vp09.00.40.08', 'opus')).toBe(false);
    expect(fitsInMp4('vp8', 'mp4a.40.2')).toBe(false);
  });
});

describe('fitsInMov', () => {
  it('accepts the codecs a MOV remux can carry', () => {
    expect(fitsInMov('avc1.640028', 'mp4a.40.2')).toBe(true);
    expect(fitsInMov('hvc1.1.6.L120', 'none')).toBe(true);
  });

  it('refuses VP9, AV1 and Opus, which FFmpeg only writes into MP4', () => {
    expect(fitsInMov('vp09.00.40.08', 'mp4a.40.5')).toBe(false);
    expect(fitsInMov('av01.0.08M.08', 'mp4a.40.2')).toBe(false);
    expect(fitsInMov('avc1.640028', 'opus')).toBe(false);
  });

  it('does not promise a remux when the codec is unknown', () => {
    expect(fitsInMov(undefined, undefined)).toBe(false);
  });
});

describe('fitsInWebm', () => {
  it('accepts VP8, VP9, and AV1 paired with Opus, Vorbis, or no audio', () => {
    expect(fitsInWebm('vp09.00.40.08', 'opus')).toBe(true);
    expect(fitsInWebm('vp8', 'vorbis')).toBe(true);
    expect(fitsInWebm('av01.0.08M.08', 'opus')).toBe(true);
    expect(fitsInWebm('vp9', 'none')).toBe(true);
    expect(fitsInWebm('none', 'opus')).toBe(true);
  });

  it('rejects H.264, HEVC, and AAC codecs that cannot mux into WebM', () => {
    expect(fitsInWebm('avc1.640028', 'opus')).toBe(false);
    expect(fitsInWebm('h264', 'vorbis')).toBe(false);
    expect(fitsInWebm('hvc1.1.6.L120', 'opus')).toBe(false);
    expect(fitsInWebm('vp09.00.40.08', 'mp4a.40.2')).toBe(false);
    expect(fitsInWebm(undefined, 'opus')).toBe(false);
  });
});

describe('estimateSize', () => {
  it('uses a reported size when there is one', () => {
    const [format] = toUsableFormats([
      { format_id: 'a', ext: 'mp4', vcodec: 'avc1', filesize: 1234, tbr: 1000 },
    ]);
    expect(estimateSize(format!, 60)).toBe(1234);
  });

  it('derives a size from bitrate and duration when there is not', () => {
    const [format] = toUsableFormats([{ format_id: 'a', ext: 'mp4', vcodec: 'avc1', tbr: 1000 }]);
    expect(estimateSize(format!, 60)).toBe(7_500_000);
  });

  it('gives up rather than guessing without a duration', () => {
    const [format] = toUsableFormats([{ format_id: 'a', ext: 'mp4', vcodec: 'avc1', tbr: 1000 }]);
    expect(estimateSize(format!, undefined)).toBeUndefined();
  });
});

describe('audioBitrateChoices', () => {
  it('never offers a bitrate above what the source carries', () => {
    expect(audioBitrateChoices(64)[0]).toBeLessThanOrEqual(128);
    expect(audioBitrateChoices(96)[0]).toBeLessThanOrEqual(128);
  });

  it('offers the full range for a high-bitrate source', () => {
    expect(audioBitrateChoices(320)[0]).toBe(320);
    expect(audioBitrateChoices(256)[0]).toBe(192);
    expect(audioBitrateChoices(128)[0]).toBe(128);
  });

  it('assumes the best when the source bitrate is unknown', () => {
    expect(audioBitrateChoices(undefined)[0]).toBe(320);
  });
});

describe('buildVideoPlans', () => {
  it('emits a fallback plan when formats omit height', () => {
    const formats = toUsableFormats([
      {
        format_id: '0',
        url: 'https://cdn.example.com/v.mp4',
        ext: 'mp4',
        protocol: 'https',
        vcodec: 'avc1.640028',
        acodec: 'mp4a.40.2',
        tbr: 1200,
      },
    ]);
    const plans = buildVideoPlans(formats, 30, {});
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ kind: 'video', container: 'mp4', recommended: true });
  });

  it('chooses mkv when H.264 video must merge with Opus audio and webm for VP9 with Opus', () => {
    const h264Opus = toUsableFormats([
      {
        format_id: '137',
        ext: 'mp4',
        protocol: 'https',
        vcodec: 'avc1.640028',
        acodec: 'none',
        width: 1920,
        height: 1080,
        tbr: 4000,
      },
      {
        format_id: '251',
        ext: 'webm',
        protocol: 'https',
        vcodec: 'none',
        acodec: 'opus',
        abr: 141,
      },
    ]);
    const mkvPlans = buildVideoPlans(h264Opus, 60, {});
    expect(mkvPlans).toHaveLength(1);
    expect(mkvPlans[0]).toMatchObject({
      kind: 'video',
      container: 'mkv',
      fetch: { via: 'ytdlp', selector: '137+251', merge: 'mkv' },
    });

    const vp9Opus = toUsableFormats([
      {
        format_id: '248',
        ext: 'webm',
        protocol: 'https',
        vcodec: 'vp09.00.40.08',
        acodec: 'none',
        width: 1920,
        height: 1080,
        tbr: 3000,
      },
      {
        format_id: '251',
        ext: 'webm',
        protocol: 'https',
        vcodec: 'none',
        acodec: 'opus',
        abr: 141,
      },
    ]);
    const webmPlans = buildVideoPlans(vp9Opus, 60, {});
    expect(webmPlans).toHaveLength(1);
    expect(webmPlans[0]).toMatchObject({
      kind: 'video',
      container: 'webm',
      fetch: { via: 'ytdlp', selector: '248+251', merge: 'webm' },
    });
  });
});
