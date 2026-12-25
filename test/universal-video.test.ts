import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DownloadOption, Job, MediaInfo } from '@sera/contracts/types';
import {
  findBrowserExecutable,
  loadConfig,
  SeraEngine,
  seraError,
  silentLogger,
  type BrowserLauncher,
  type CdpClient,
  type ProviderContext,
} from '@sera/engine';
import { GenericProvider } from '../packages/engine/src/providers/generic.js';
import { buildServer } from '../apps/api/src/server.js';
import {
  ensureFixtures,
  ffmpegPath,
  ffprobePath,
  probeFile,
  ytdlpPath,
  type Fixtures,
} from './helpers/fixtures.js';

interface RecordedRequest {
  readonly path: string;
  readonly method: string;
  readonly referer?: string;
  readonly origin?: string;
  readonly cookie?: string;
  readonly authorization?: string;
}

interface MockCdpHarness {
  readonly cdp: CdpClient;
  emit(event: string, params: Record<string, unknown>): void;
}

function createMockCdp(
  handler: (
    method: string,
    params: Record<string, unknown> | undefined,
    harness: MockCdpHarness,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
): MockCdpHarness {
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  const harness: MockCdpHarness = {
    emit(event, params) {
      const set = listeners.get(event);
      if (!set) return;
      for (const listener of [...set]) listener(params);
    },
    cdp: {
      async send(method, params) {
        return await handler(method, params, harness);
      },
      on(event, listener) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
      off(event, listener) {
        listeners.get(event)?.delete(listener);
      },
      async close() {
        return undefined;
      },
    },
  };
  return harness;
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(ffmpegPath, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', rejectPromise);
    child.on('close', (code) =>
      code === 0
        ? resolvePromise()
        : rejectPromise(new Error(`ffmpeg exited ${String(code)}: ${stderr.slice(-500)}`)),
    );
  });
}

async function generateHlsFixtures(
  videoPath: string,
  hlsDir: string,
): Promise<{
  readonly playlist360: string;
  readonly playlist240: string;
  readonly files: ReadonlyMap<string, string>;
}> {
  const playlist360 = join(hlsDir, '360p.m3u8');
  const seg360 = join(hlsDir, '360p_%03d.ts');
  await runFfmpeg([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    videoPath,
    '-c:v',
    'copy',
    '-c:a',
    'copy',
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_filename',
    seg360,
    playlist360,
  ]);

  const playlist240 = join(hlsDir, '240p.m3u8');
  const seg240 = join(hlsDir, '240p_%03d.ts');
  await runFfmpeg([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    videoPath,
    '-vf',
    'scale=426:240',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_filename',
    seg240,
    playlist240,
  ]);

  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(hlsDir);
  const files = new Map<string, string>();
  for (const name of entries) {
    files.set(name, join(hlsDir, name));
  }
  return {
    playlist360: await readFile(playlist360, 'utf8'),
    playlist240: await readFile(playlist240, 'utf8'),
    files,
  };
}

function sendText(
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  contentType = 'text/html; charset=utf-8',
  status = 200,
): void {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': buf.length,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  contentType: string,
): void {
  void (async () => {
    try {
      const info = await stat(filePath);
      res.writeHead(200, {
        'content-type': contentType,
        'content-length': info.size,
        'accept-ranges': 'bytes',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(404).end('not found');
    }
  })();
}

function pickOption(info: MediaInfo, kind: string, label?: string): DownloadOption {
  for (const item of info.items) {
    for (const option of item.options) {
      if (option.kind === kind && (!label || option.label === label)) {
        return option;
      }
    }
  }
  throw new Error(
    `missing option ${kind}/${label ?? '*'} in ${JSON.stringify(
      info.items.map((item) => item.options.map((opt) => `${opt.kind}/${opt.label}`)),
    )}`,
  );
}

let fixtures: Fixtures;
let workDir: string;
let dataDir: string;
let hlsDir: string;
let mediaServer: Server;
let origin = '';
let engine: SeraEngine;
let app: FastifyInstance;
const requests: RecordedRequest[] = [];
let hlsFiles: ReadonlyMap<string, string> = new Map();
let hls360Body = '';
let hls240Body = '';

function originUrl(path: string): string {
  return `${origin}${path}`;
}

async function resolveOk(targetUrl: string, targetApp: FastifyInstance = app): Promise<MediaInfo> {
  const response = await targetApp.inject({
    method: 'POST',
    url: '/api/media/info',
    payload: { url: targetUrl },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<MediaInfo>();
}

async function runJob(
  payload: Record<string, unknown>,
  targetApp: FastifyInstance = app,
  targetEngine: SeraEngine = engine,
): Promise<Job> {
  const created = await targetApp.inject({
    method: 'POST',
    url: '/api/jobs',
    payload,
  });
  expect(created.statusCode, created.body).toBe(202);
  const { id } = created.json<Job>();

  const timeout = AbortSignal.timeout(90_000);
  for await (const event of targetEngine.jobs.events(id, timeout)) {
    if (event.type === 'done' || event.type === 'error') break;
  }

  const polled = await targetApp.inject({ method: 'GET', url: `/api/jobs/${id}` });
  expect(polled.statusCode).toBe(200);
  return polled.json<Job>();
}

async function downloadJobOutput(
  job: Job,
  name: string,
  targetApp: FastifyInstance = app,
): Promise<string> {
  expect(job.state, JSON.stringify(job.error)).toBe('ready');
  const response = await targetApp.inject({ method: 'GET', url: job.result!.downloadPath });
  expect(response.statusCode, response.body.slice(0, 200)).toBe(200);
  const outputPath = join(workDir, `verified-${name}`);
  await writeFile(outputPath, response.rawPayload);
  return outputPath;
}

const masterPlaylistText = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs.vtt"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",SUBTITLES="subs"',
  '360p.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=426x240,CODECS="avc1.42e01e,mp4a.40.2",SUBTITLES="subs"',
  '240p.m3u8',
].join('\n');

const dashClearXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet mimeType="video/mp4" frameRate="24">
      <Representation id="v1080" bandwidth="4800000" width="1920" height="1080" codecs="avc1.640028">
        <BaseURL>/clip.mp4</BaseURL>
      </Representation>
      <Representation id="v720" bandwidth="2400000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>/clip.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Label>English</Label>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2">
        <BaseURL>/song.mp3</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <Label>English</Label>
      <Representation id="s_en">
        <BaseURL>/hls/subs.vtt</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const dashDrmXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static" mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="00112233-4455-6677-8899-aabbccddeeff" />
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
        <cenc:pssh>AAAANHBzc2g=</cenc:pssh>
      </ContentProtection>
      <Representation id="v720" bandwidth="2400000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>/clip.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const hlsSessionDrmMaster = [
  '#EXTM3U',
  '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://drm.example.com/key",KEYFORMAT="com.apple.streamingkeydelivery"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360',
  '360p.m3u8',
].join('\n');

const hlsVariantHiddenDrmMaster = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360',
  'drm-variant.m3u8',
].join('\n');

const hlsVariantDrmPlaylist = [
  '#EXTM3U',
  '#EXT-X-VERSION:5',
  '#EXT-X-TARGETDURATION:3',
  '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
  '#EXTINF:3.0,',
  '360p_000.ts',
  '#EXT-X-ENDLIST',
].join('\n');

beforeAll(async () => {
  fixtures = await ensureFixtures();
  workDir = await mkdtemp(join(tmpdir(), 'sera-universal-e2e-'));
  dataDir = join(workDir, 'data');
  hlsDir = join(workDir, 'hls');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(hlsDir, { recursive: true });

  const generated = await generateHlsFixtures(fixtures.video, hlsDir);
  hlsFiles = generated.files;
  hls360Body = generated.playlist360;
  hls240Body = generated.playlist240;

  mediaServer = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    requests.push({
      path,
      method: req.method ?? 'GET',
      ...(typeof req.headers.referer === 'string' ? { referer: req.headers.referer } : {}),
      ...(typeof req.headers.origin === 'string' ? { origin: req.headers.origin } : {}),
      ...(typeof req.headers.cookie === 'string' ? { cookie: req.headers.cookie } : {}),
      ...(typeof req.headers.authorization === 'string'
        ? { authorization: req.headers.authorization }
        : {}),
    });

    if (path === '/robots.txt') {
      sendText(req, res, 'User-agent: *\nDisallow: /disallowed\n', 'text/plain');
      return;
    }

    if (path === '/clip.mp4') {
      sendFile(req, res, fixtures.video, 'video/mp4');
      return;
    }
    if (path === '/song.mp3') {
      sendFile(req, res, fixtures.audio, 'audio/mpeg');
      return;
    }
    if (path === '/photo.jpg') {
      sendFile(req, res, fixtures.image, 'image/jpeg');
      return;
    }

    if (path === '/hls/master.m3u8') {
      sendText(req, res, masterPlaylistText, 'application/vnd.apple.mpegurl');
      return;
    }
    if (path === '/hls/360p.m3u8') {
      sendText(req, res, hls360Body, 'application/vnd.apple.mpegurl');
      return;
    }
    if (path === '/hls/240p.m3u8') {
      sendText(req, res, hls240Body, 'application/vnd.apple.mpegurl');
      return;
    }
    if (path === '/hls/subs.vtt') {
      sendText(req, res, 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello world\n', 'text/vtt');
      return;
    }
    if (path === '/hls/drm-master.m3u8') {
      sendText(req, res, hlsSessionDrmMaster, 'application/vnd.apple.mpegurl');
      return;
    }
    if (path === '/hls/drm-hidden-master.m3u8') {
      sendText(req, res, hlsVariantHiddenDrmMaster, 'application/vnd.apple.mpegurl');
      return;
    }
    if (path === '/hls/drm-variant.m3u8') {
      sendText(req, res, hlsVariantDrmPlaylist, 'application/vnd.apple.mpegurl');
      return;
    }
    if (path.startsWith('/hls/')) {
      const fileName = path.slice('/hls/'.length);
      const localFile = hlsFiles.get(fileName);
      if (localFile) {
        sendFile(req, res, localFile, 'video/mp2t');
        return;
      }
    }

    if (path === '/dash/manifest.mpd') {
      sendText(req, res, dashClearXml, 'application/dash+xml');
      return;
    }
    if (path === '/dash/drm.mpd') {
      sendText(req, res, dashDrmXml, 'application/dash+xml');
      return;
    }

    if (path === '/page/og-image-plus-iframe') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Article With OG Image And Iframe Video</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body>',
          '<iframe src="/embed/player-leaf" width="640" height="360"></iframe>',
          '</body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/og-image-only') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Photo Post</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body><p>No video on this page.</p></body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/next-data-mp4') {
      const nextPayload = JSON.stringify({
        props: {
          pageProps: {
            article: {
              title: 'Next Data Video',
              media: { videoUrl: originUrl('/clip.mp4') },
            },
          },
        },
      });
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Next.js Video Page</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body>',
          `<script id="__NEXT_DATA__" type="application/json">${nextPayload}</script>`,
          '</body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/jwplayer-escaped-hls') {
      const escapedHls = originUrl('/hls/master.m3u8').replace(/\//g, '\\/');
      const unicodeMp4 = originUrl('/clip.mp4').replace(/\//g, '\\u002F');
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>JWPlayer Escaped Config</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body><script>',
          `window.jwConfig = { playlist: [{ sources: [{ file: "${escapedHls}" }, { mp4Url: "${unicodeMp4}" }] }] };`,
          '</script></body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/videojs-data-setup') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Video.js Setup Player</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body>',
          '<video class="video-js" data-setup=\'{"width":640,"height":360,"sources":[{"src":"/clip.mp4","type":"video/mp4"}]}\'></video>',
          '</body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/data-hls-attr') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Data HLS Player</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body>',
          '<div class="custom-player" data-hls="/hls/master.m3u8"></div>',
          '</body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/nested-iframe') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head><title>Nested Embed Page</title></head><body>',
          '<iframe src="/embed/level-1"></iframe>',
          '</body></html>',
        ].join(''),
      );
      return;
    }
    if (path === '/embed/level-1') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/player-leaf"></iframe></body></html>',
      );
      return;
    }
    if (path === '/embed/player-leaf') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><video src="/clip.mp4"></video></body></html>',
      );
      return;
    }

    if (path === '/page/cyclic-iframe') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/cycle-a"></iframe></body></html>',
      );
      return;
    }
    if (path === '/embed/cycle-a') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/cycle-b"></iframe></body></html>',
      );
      return;
    }
    if (path === '/embed/cycle-b') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/cycle-a"></iframe></body></html>',
      );
      return;
    }

    if (path === '/page/deep-iframe') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/deep-1"></iframe></body></html>',
      );
      return;
    }
    if (path === '/embed/deep-1') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/deep-2"></iframe></body></html>',
      );
      return;
    }
    if (path === '/embed/deep-2') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><iframe src="/embed/deep-3"></iframe></body></html>',
      );
      return;
    }
    if (path === '/embed/deep-3') {
      sendText(
        req,
        res,
        '<!doctype html><html><body><video src="/clip.mp4"></video></body></html>',
      );
      return;
    }

    if (path === '/page/oembed-video') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Article With oEmbed</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '<link rel="alternate" type="application/json+oembed" href="/api/oembed.json" title="Embedded Video">',
          '</head><body><p>Watch below</p></body></html>',
        ].join(''),
      );
      return;
    }
    if (path === '/api/oembed.json') {
      sendText(
        req,
        res,
        JSON.stringify({
          type: 'video',
          version: '1.0',
          title: 'oEmbed Feature Clip',
          author_name: 'Studio Archive',
          thumbnail_url: originUrl('/photo.jpg'),
          html: `<iframe src="${originUrl('/embed/player-leaf')}" width="640" height="360"></iframe>`,
        }),
        'application/json',
      );
      return;
    }

    if (path === '/page/dash-drm-page') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>Protected DASH Page</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body><div data-dash="/dash/drm.mpd"></div></body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/referer-mp4') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head><title>Referer Gated MP4</title></head><body>',
          '<video src="/gated/clip.mp4"></video>',
          '</body></html>',
        ].join(''),
      );
      return;
    }
    if (path === '/gated/clip.mp4') {
      if (req.headers.referer !== originUrl('/page/referer-mp4')) {
        sendText(req, res, 'forbidden without page referer', 'text/plain', 403);
        return;
      }
      sendFile(req, res, fixtures.video, 'video/mp4');
      return;
    }

    if (path === '/page/referer-iframe') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head><title>Referer Gated Iframe</title></head><body>',
          '<iframe src="/gated/iframe-player"></iframe>',
          '</body></html>',
        ].join(''),
      );
      return;
    }
    if (path === '/gated/iframe-player') {
      if (req.headers.referer !== originUrl('/page/referer-iframe')) {
        sendText(req, res, 'forbidden without parent referer', 'text/plain', 403);
        return;
      }
      sendText(
        req,
        res,
        '<!doctype html><html><body><video src="/gated/iframe-clip.mp4"></video></body></html>',
      );
      return;
    }
    if (path === '/gated/iframe-clip.mp4') {
      if (req.headers.referer !== originUrl('/gated/iframe-player')) {
        sendText(req, res, 'forbidden without iframe referer', 'text/plain', 403);
        return;
      }
      sendFile(req, res, fixtures.video, 'video/mp4');
      return;
    }

    if (path === '/page/referer-hls') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head><title>Referer Gated HLS</title></head><body>',
          '<div data-hls="/gated-hls/master.m3u8"></div>',
          '</body></html>',
        ].join(''),
      );
      return;
    }
    if (path.startsWith('/gated-hls/')) {
      const expectedRef = originUrl('/page/referer-hls');
      const expectedSpaRef = originUrl('/page/spa-video');
      if (req.headers.referer !== expectedRef && req.headers.referer !== expectedSpaRef) {
        sendText(req, res, 'forbidden without hls referer', 'text/plain', 403);
        return;
      }
      const sub = path.slice('/gated-hls/'.length);
      if (sub === 'master.m3u8') {
        sendText(req, res, masterPlaylistText, 'application/vnd.apple.mpegurl');
        return;
      }
      if (sub === '360p.m3u8') {
        sendText(req, res, hls360Body, 'application/vnd.apple.mpegurl');
        return;
      }
      if (sub === '240p.m3u8') {
        sendText(req, res, hls240Body, 'application/vnd.apple.mpegurl');
        return;
      }
      if (sub === 'subs.vtt') {
        sendText(req, res, 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nGated sub\n', 'text/vtt');
        return;
      }
      const localFile = hlsFiles.get(sub);
      if (localFile) {
        sendFile(req, res, localFile, 'video/mp2t');
        return;
      }
    }

    if (path === '/page/spa-video') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>SPA Dynamic Video</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body>',
          '<div id="root"></div>',
          '<script>',
          'setTimeout(() => { fetch("/gated-hls/master.m3u8").then((r) => r.text()).catch(() => {}); }, 50);',
          '</script>',
          '</body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/page/spa-drm') {
      sendText(
        req,
        res,
        [
          '<!doctype html><html><head>',
          '<title>SPA DRM Video</title>',
          '<meta property="og:image" content="/photo.jpg">',
          '</head><body><div id="root"></div></body></html>',
        ].join(''),
      );
      return;
    }

    if (path === '/disallowed/video-page') {
      sendText(
        req,
        res,
        '<!doctype html><html><head><title>Blocked By Robots</title></head><body><video src="/clip.mp4"></video></body></html>',
      );
      return;
    }

    sendText(req, res, 'not found', 'text/plain', 404);
  });

  await new Promise<void>((resolve) => mediaServer.listen(0, '127.0.0.1', resolve));
  const port = (mediaServer.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${String(port)}`;

  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SERA_SECRET: 'universal-video-e2e-secret-key-01',
    SERA_DATA_DIR: dataDir,
    SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
    SERA_BLOCKED_HOSTS: 'denied-video.example',
    SERA_FFMPEG_PATH: ffmpegPath,
    SERA_FFPROBE_PATH: ffprobePath,
    SERA_YTDLP_PATH: ytdlpPath,
    SERA_WORKER_CONCURRENCY: '2',
    SERA_JOB_TIMEOUT_SECONDS: '120',
    SERA_RATE_LIMIT_RESOLVE_PER_MINUTE: '1000',
    SERA_RATE_LIMIT_JOBS_PER_MINUTE: '1000',
    SERA_MAX_CONCURRENT_JOBS_PER_CLIENT: '10',
  });

  engine = await SeraEngine.create({ config, logger: silentLogger() });
  app = await buildServer(engine);
  engine.startWorker(2);
});

afterAll(async () => {
  await app?.close();
  await engine?.close();
  if (mediaServer) {
    await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
  }
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

describe('universal static HTML, script, attribute, embed, and oEmbed discovery', () => {
  it('resolves video behind an iframe even when og:image is present, and preserves image-only fallback', async () => {
    const videoInfo = await resolveOk(originUrl('/page/og-image-plus-iframe'));
    expect(videoInfo.provider).toBe('generic');
    expect(videoInfo.items[0]!.kind).toBe('video');
    expect(videoInfo.thumbnail).toMatch(/^\/api\/thumb\//);

    const job = await runJob({
      infoId: videoInfo.id,
      optionIds: [pickOption(videoInfo, 'video', 'Original').id],
    });
    const outPath = await downloadJobOutput(job, 'og-image-iframe.mp4');
    const probed = await probeFile(outPath);
    expect(probed.hasVideo).toBe(true);
    expect(probed.hasAudio).toBe(true);

    const imageInfo = await resolveOk(originUrl('/page/og-image-only'));
    expect(imageInfo.provider).toBe('generic');
    expect(imageInfo.items[0]!.kind).toBe('image');
  });

  it('extracts and downloads MP4 from __NEXT_DATA__ and multi-variant HLS from escaped JWPlayer script', async () => {
    const nextInfo = await resolveOk(originUrl('/page/next-data-mp4'));
    expect(nextInfo.provider).toBe('generic');
    expect(nextInfo.items[0]!.kind).toBe('video');
    const job = await runJob({
      infoId: nextInfo.id,
      optionIds: [pickOption(nextInfo, 'video', 'Original').id],
    });
    const outPath = await downloadJobOutput(job, 'next-data.mp4');
    const probed = await probeFile(outPath);
    expect(probed.hasVideo).toBe(true);

    const jwInfo = await resolveOk(originUrl('/page/jwplayer-escaped-hls'));
    expect(jwInfo.provider).toBe('generic');
    expect(jwInfo.items[0]!.kind).toBe('video');
    const videoLabels = jwInfo.items[0]!.options.filter((opt) => opt.kind === 'video').map(
      (opt) => opt.label,
    );
    expect(videoLabels).toContain('360p');
    expect(videoLabels).toContain('240p');
  });

  it('discovers Video.js data-setup and data-hls attributes and downloads cleanly', async () => {
    const vjsInfo = await resolveOk(originUrl('/page/videojs-data-setup'));
    expect(vjsInfo.items[0]!.kind).toBe('video');
    const job = await runJob({
      infoId: vjsInfo.id,
      optionIds: [pickOption(vjsInfo, 'video', 'Original').id],
    });
    const outPath = await downloadJobOutput(job, 'vjs.mp4');
    expect((await probeFile(outPath)).hasVideo).toBe(true);

    const hlsAttrInfo = await resolveOk(originUrl('/page/data-hls-attr'));
    expect(hlsAttrInfo.items[0]!.kind).toBe('video');
    const labels = hlsAttrInfo.items[0]!.options.filter((opt) => opt.kind === 'video').map(
      (opt) => opt.label,
    );
    expect(labels).toEqual(expect.arrayContaining(['360p', '240p']));
  });

  it('follows nested iframes and terminates safely on cyclic or over-deep iframe graphs', async () => {
    const nestedInfo = await resolveOk(originUrl('/page/nested-iframe'));
    expect(nestedInfo.items[0]!.kind).toBe('video');
    const job = await runJob({
      infoId: nestedInfo.id,
      optionIds: [pickOption(nestedInfo, 'video', 'Original').id],
    });
    expect((await probeFile(await downloadJobOutput(job, 'nested.mp4'))).hasVideo).toBe(true);

    const beforeCycle = requests.length;
    const cycleRes = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/page/cyclic-iframe') },
    });
    expect(cycleRes.statusCode).toBe(422);
    expect(cycleRes.json().error.code).toBe('UNSUPPORTED_SOURCE');
    const cycleFetches = requests
      .slice(beforeCycle)
      .filter((r) => r.path.startsWith('/embed/cycle-'));
    expect(cycleFetches.length).toBeLessThanOrEqual(4);

    const beforeDeep = requests.length;
    const deepRes = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/page/deep-iframe') },
    });
    expect(deepRes.statusCode).toBe(422);
    const deep3Fetches = requests.slice(beforeDeep).filter((r) => r.path === '/embed/deep-3');
    expect(deep3Fetches).toHaveLength(0);
  });

  it('discovers and downloads video referenced by an oEmbed JSON link', async () => {
    const info = await resolveOk(originUrl('/page/oembed-video'));
    expect(info.provider).toBe('generic');
    expect(info.title).toBe('oEmbed Feature Clip');
    expect(info.items[0]!.kind).toBe('video');

    const job = await runJob({
      infoId: info.id,
      optionIds: [pickOption(info, 'video', 'Original').id],
    });
    const outPath = await downloadJobOutput(job, 'oembed.mp4');
    expect((await probeFile(outPath)).hasVideo).toBe(true);
  });

  it('does not let og:image block yt-dlp resolution when static HTML has no video', async () => {
    const probeDir = join(workDir, 'probe-data');
    const customEngine = await SeraEngine.create({
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'probe-og-image-test-secret-0001',
        SERA_DATA_DIR: probeDir,
        SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
      }),
      logger: silentLogger(),
      probe: async () => ({
        id: 'ytdlp-1',
        title: 'Dedicated Extractor Video',
        webpage_url: originUrl('/page/og-image-only'),
        formats: [
          {
            format_id: '720',
            ext: 'mp4',
            protocol: 'https',
            vcodec: 'avc1.4d401f',
            acodec: 'mp4a.40.2',
            width: 1280,
            height: 720,
            url: originUrl('/clip.mp4'),
          },
        ],
      }),
    });
    try {
      const info = await customEngine.resolver.resolve(originUrl('/page/og-image-only'));
      expect(info.items[0]!.kind).toBe('video');
      expect(info.items[0]!.options.some((o) => o.kind === 'video' && o.label === '720p')).toBe(
        true,
      );
    } finally {
      await customEngine.close();
    }
  });
});

describe('multi-variant HLS and DASH manifest resolution, download, and DRM refusal', () => {
  it('resolves multi-variant HLS master into quality plans, audio extraction, and downloads both MP4 and MP3', async () => {
    const info = await resolveOk(originUrl('/hls/master.m3u8'));
    expect(info.items).toHaveLength(1);
    const item = info.items[0]!;
    expect(item.kind).toBe('video');

    const videoLabels = item.options
      .filter((option) => option.kind === 'video')
      .map((option) => option.label);
    expect(videoLabels).toEqual(['360p', '240p']);

    const audioLabels = item.options
      .filter((option) => option.kind === 'audio')
      .map((option) => option.label);
    expect(audioLabels).toEqual(expect.arrayContaining(['MP3', 'M4A', 'WAV']));
    expect(item.subtitles?.some((sub) => sub.lang === 'en')).toBe(true);

    const videoJob = await runJob({
      infoId: info.id,
      optionIds: [pickOption(info, 'video', '360p').id],
    });
    const videoPath = await downloadJobOutput(videoJob, 'hls-360p.mp4');
    const probedVideo = await probeFile(videoPath);
    expect(probedVideo.hasVideo).toBe(true);
    expect(probedVideo.hasAudio).toBe(true);
    expect(probedVideo.height).toBe(360);

    const audioJob = await runJob({
      infoId: info.id,
      optionIds: [pickOption(info, 'audio', 'MP3').id],
    });
    const audioPath = await downloadJobOutput(audioJob, 'hls-audio.mp3');
    const probedAudio = await probeFile(audioPath);
    expect(probedAudio.hasAudio).toBe(true);
    expect(probedAudio.hasVideo).toBe(false);
    expect(probedAudio.audioCodec).toBe('mp3');
  });

  it('resolves multi-variant DASH manifest and refuses DRM ContentProtection with DRM_PROTECTED 403', async () => {
    const clearInfo = await resolveOk(originUrl('/dash/manifest.mpd'));
    expect(clearInfo.items[0]!.kind).toBe('video');
    expect(clearInfo.duration).toBe(3);
    const labels = clearInfo.items[0]!.options.filter((opt) => opt.kind === 'video').map(
      (opt) => opt.label,
    );
    expect(labels).toEqual(['1080p', '720p']);
    expect(clearInfo.items[0]!.subtitles?.some((sub) => sub.lang === 'en')).toBe(true);

    const directDrm = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/dash/drm.mpd') },
    });
    expect(directDrm.statusCode).toBe(403);
    expect(directDrm.json().error.code).toBe('DRM_PROTECTED');

    const pageDrm = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/page/dash-drm-page') },
    });
    expect(pageDrm.statusCode).toBe(403);
    expect(pageDrm.json().error.code).toBe('DRM_PROTECTED');
  });

  it('refuses DRM-protected HLS master and variant playlists with DRM_PROTECTED 403', async () => {
    const sessionDrm = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/hls/drm-master.m3u8') },
    });
    expect(sessionDrm.statusCode).toBe(403);
    expect(sessionDrm.json().error.code).toBe('DRM_PROTECTED');

    const variantDrm = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/hls/drm-hidden-master.m3u8') },
    });
    expect(variantDrm.statusCode).toBe(403);
    expect(variantDrm.json().error.code).toBe('DRM_PROTECTED');
  });
});

describe('Referer-gated video and manifest propagation end-to-end', () => {
  it('resolves and downloads Referer-gated direct MP4, nested iframe MP4, and HLS manifest cleanly', async () => {
    const directRes = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/gated/clip.mp4') },
    });
    expect(directRes.statusCode).toBeGreaterThanOrEqual(400);

    const mp4Info = await resolveOk(originUrl('/page/referer-mp4'));
    const mp4Job = await runJob({
      infoId: mp4Info.id,
      optionIds: [pickOption(mp4Info, 'video', 'Original').id],
    });
    const mp4Out = await downloadJobOutput(mp4Job, 'referer-direct.mp4');
    expect((await probeFile(mp4Out)).hasVideo).toBe(true);

    const iframeInfo = await resolveOk(originUrl('/page/referer-iframe'));
    const iframeJob = await runJob({
      infoId: iframeInfo.id,
      optionIds: [pickOption(iframeInfo, 'video', 'Original').id],
    });
    const iframeOut = await downloadJobOutput(iframeJob, 'referer-iframe.mp4');
    expect((await probeFile(iframeOut)).hasVideo).toBe(true);

    const hlsInfo = await resolveOk(originUrl('/page/referer-hls'));
    expect(
      hlsInfo.items[0]!.options.filter((opt) => opt.kind === 'video').map((opt) => opt.label),
    ).toEqual(['360p', '240p']);
    const hlsJob = await runJob({
      infoId: hlsInfo.id,
      optionIds: [pickOption(hlsInfo, 'video', '360p').id],
    });
    const hlsOut = await downloadJobOutput(hlsJob, 'referer-hls.mp4');
    const hlsProbed = await probeFile(hlsOut);
    expect(hlsProbed.hasVideo).toBe(true);
    expect(hlsProbed.hasAudio).toBe(true);
  });
});

describe('JS-rendered SPA browser sniffer end-to-end', () => {
  it('resolves and downloads dynamically fetched HLS with Referer via mocked CDP and rejects EME DRM', async () => {
    const mockDataDir = join(workDir, 'mock-sniff-data');
    const launcher: BrowserLauncher = async () => {
      const harness = createMockCdp((method, params, h) => {
        if (method === 'Page.navigate') {
          const target = typeof params?.url === 'string' ? params.url : '';
          queueMicrotask(() => {
            if (target.includes('/page/spa-drm')) {
              h.emit('Runtime.bindingCalled', {
                name: '__seraReportDrm',
                payload: 'com.widevine.alpha',
              });
            } else {
              h.emit('Network.requestWillBeSent', {
                requestId: 'spa-hls-1',
                type: 'Fetch',
                request: {
                  url: originUrl('/gated-hls/master.m3u8'),
                  method: 'GET',
                  headers: {
                    Referer: originUrl('/page/spa-video'),
                    Origin: origin,
                    'User-Agent': 'SeraE2E/1.0',
                    Cookie: 'should-never-leak=1',
                    Authorization: 'Bearer should-never-leak',
                  },
                },
              });
              h.emit('Network.responseReceived', {
                requestId: 'spa-hls-1',
                type: 'Fetch',
                response: {
                  url: originUrl('/gated-hls/master.m3u8'),
                  status: 200,
                  mimeType: 'application/vnd.apple.mpegurl',
                },
              });
            }
            h.emit('Page.loadEventFired', {});
          });
          return { frameId: 'main' };
        }
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: {
                pageUrl: originUrl('/page/spa-video'),
                title: 'Mocked SPA Stream',
                drmObserved: false,
                media: [],
                embeds: [],
              },
            },
          };
        }
        return {};
      });
      return { cdp: harness.cdp, close: () => harness.cdp.close() };
    };

    const sniffEngine = await SeraEngine.create({
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'mock-cdp-sniff-e2e-secret-0001',
        SERA_DATA_DIR: mockDataDir,
        SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
        SERA_BROWSER_SNIFF: 'true',
        SERA_FFMPEG_PATH: ffmpegPath,
        SERA_FFPROBE_PATH: ffprobePath,
        SERA_YTDLP_PATH: ytdlpPath,
        SERA_RATE_LIMIT_RESOLVE_PER_MINUTE: '1000',
        SERA_RATE_LIMIT_JOBS_PER_MINUTE: '1000',
      }),
      logger: silentLogger(),
      browserLauncher: launcher,
    });
    const sniffApp = await buildServer(sniffEngine);
    sniffEngine.startWorker(1);

    try {
      const beforeReq = requests.length;
      const spaInfo = await resolveOk(originUrl('/page/spa-video'), sniffApp);
      expect(spaInfo.items[0]!.kind).toBe('video');
      expect(
        spaInfo.items[0]!.options.filter((opt) => opt.kind === 'video').map((opt) => opt.label),
      ).toEqual(['360p', '240p']);

      const spaJob = await runJob(
        {
          infoId: spaInfo.id,
          optionIds: [pickOption(spaInfo, 'video', '360p').id],
        },
        sniffApp,
        sniffEngine,
      );
      const spaOut = await downloadJobOutput(spaJob, 'mock-spa.mp4', sniffApp);
      expect((await probeFile(spaOut)).hasVideo).toBe(true);

      const gatedRequests = requests
        .slice(beforeReq)
        .filter((r) => r.path.startsWith('/gated-hls/'));
      expect(gatedRequests.length).toBeGreaterThan(0);
      for (const req of gatedRequests) {
        expect(req.cookie).toBeUndefined();
        expect(req.authorization).toBeUndefined();
      }

      const drmRes = await sniffApp.inject({
        method: 'POST',
        url: '/api/media/info',
        payload: { url: originUrl('/page/spa-drm') },
      });
      expect(drmRes.statusCode).toBe(403);
      expect(drmRes.json().error.code).toBe('DRM_PROTECTED');
    } finally {
      await sniffApp.close();
      await sniffEngine.close();
    }
  });

  const realBrowserPath = findBrowserExecutable();

  it.skipIf(!realBrowserPath)(
    'resolves and downloads a real JS-rendered SPA page through real headless Chromium + EgressGuard',
    async () => {
      const realDataDir = join(workDir, 'real-sniff-data');
      const realEngine = await SeraEngine.create({
        config: loadConfig({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          SERA_SECRET: 'real-chromium-e2e-secret-0001',
          SERA_DATA_DIR: realDataDir,
          SERA_ALLOW_PRIVATE_ADDRESSES: 'true',
          SERA_BROWSER_SNIFF: 'true',
          SERA_BROWSER_PATH: realBrowserPath,
          SERA_BROWSER_TIMEOUT_SECONDS: '20',
          SERA_FFMPEG_PATH: ffmpegPath,
          SERA_FFPROBE_PATH: ffprobePath,
          SERA_YTDLP_PATH: ytdlpPath,
          SERA_RATE_LIMIT_RESOLVE_PER_MINUTE: '1000',
          SERA_RATE_LIMIT_JOBS_PER_MINUTE: '1000',
        }),
        logger: silentLogger(),
      });
      const realApp = await buildServer(realEngine);
      realEngine.startWorker(1);

      try {
        const info = await resolveOk(originUrl('/page/spa-video'), realApp);
        expect(info.provider).toBe('generic');
        expect(info.items[0]!.kind).toBe('video');
        expect(
          info.items[0]!.options.filter((opt) => opt.kind === 'video').map((opt) => opt.label),
        ).toEqual(['360p', '240p']);

        const job = await runJob(
          {
            infoId: info.id,
            optionIds: [pickOption(info, 'video', '240p').id],
          },
          realApp,
          realEngine,
        );
        const outPath = await downloadJobOutput(job, 'real-chromium-spa.mp4', realApp);
        const probed = await probeFile(outPath);
        expect(probed.hasVideo).toBe(true);
        expect(probed.hasAudio).toBe(true);
      } finally {
        await realApp.close();
        await realEngine.close();
      }
    },
  );
});

describe('security and compliance invariants across universal extraction', () => {
  it('respects robots.txt Disallow before reading or sniffing the page', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: originUrl('/disallowed/video-page') },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('asks not to be read');
  });

  it('rejects denylisted and blocked hosts on direct resolution and inside embeds', async () => {
    const directBlocked = await app.inject({
      method: 'POST',
      url: '/api/media/info',
      payload: { url: 'https://denied-video.example/watch/1' },
    });
    expect(directBlocked.statusCode).toBe(422);
    expect(directBlocked.json().error.code).toBe('UNSUPPORTED_SOURCE');

    const strictConfig = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SERA_SECRET: 'strict-ssrf-invariants-secret-01',
      SERA_DATA_DIR: join(workDir, 'strict-data'),
      SERA_ALLOW_PRIVATE_ADDRESSES: 'false',
      SERA_BLOCKED_HOSTS: 'denied-video.example',
    });

    const fetchedUrls: string[] = [];
    const strictContext: ProviderContext = {
      config: strictConfig,
      logger: silentLogger(),
      allowUrl: (candidate) => {
        const parsed = typeof candidate === 'string' ? new URL(candidate) : candidate;
        if (
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname === '169.254.169.254' ||
          parsed.hostname === '10.0.0.5' ||
          parsed.hostname === 'denied-video.example'
        ) {
          throw new Error('blocked');
        }
        return parsed;
      },
      fetchText: async (target) => {
        fetchedUrls.push(target.toString());
        if (target.pathname === '/robots.txt') {
          return { body: 'User-agent: *\nAllow: /\n', url: target.toString() };
        }
        return {
          url: target.toString(),
          body: [
            '<html><head><title>SSRF Hostile Page</title></head><body>',
            '<video src="http://127.0.0.1/internal.mp4"></video>',
            '<video src="http://169.254.169.254/latest/meta-data/v.mp4"></video>',
            '<video src="https://denied-video.example/banned.mp4"></video>',
            '<iframe src="http://127.0.0.1/admin-frame"></iframe>',
            '<iframe src="http://10.0.0.5/private-frame"></iframe>',
            '<iframe src="https://denied-video.example/embed"></iframe>',
            '</body></html>',
          ].join(''),
        };
      },
      head: async () => {
        throw new Error('not used');
      },
      probe: async () => {
        throw seraError('UNSUPPORTED_SOURCE', { detail: 'no extractor' });
      },
    };

    const provider = new GenericProvider();
    await expect(
      provider.resolve(new URL('https://public-host.example/article'), strictContext),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });

    expect(fetchedUrls).toEqual([
      'https://public-host.example/robots.txt',
      'https://public-host.example/article',
    ]);
  });

  it('blocks private IP targets when allowPrivateAddresses is false at the API boundary', async () => {
    const strictEngine = await SeraEngine.create({
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SERA_SECRET: 'strict-api-ssrf-secret-key-0001',
        SERA_DATA_DIR: join(workDir, 'strict-api-data'),
        SERA_ALLOW_PRIVATE_ADDRESSES: 'false',
      }),
      logger: silentLogger(),
    });
    const strictApp = await buildServer(strictEngine);
    try {
      for (const target of [originUrl('/page/next-data-mp4'), 'http://169.254.169.254/latest']) {
        const res = await strictApp.inject({
          method: 'POST',
          url: '/api/media/info',
          payload: { url: target },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe('BLOCKED_ADDRESS');
      }
    } finally {
      await strictApp.close();
      await strictEngine.close();
    }
  });
});
