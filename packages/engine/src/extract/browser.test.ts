import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SeraError } from '../errors.js';
import { EgressGuard } from '../security/egress.js';
import { isPublicAddress } from '../security/ip.js';
import {
  buildChromiumArgs,
  findBrowserExecutable,
  launchChromiumSession,
  raceWithTimeout,
  sniffPageMedia,
  waitForDevToolsWsUrl,
  type BrowserLauncher,
  type BrowserLaunchRequest,
  type CdpClient,
} from './browser.js';

interface MockCdpHarness {
  readonly cdp: CdpClient;
  readonly commands: { readonly method: string; readonly params?: Record<string, unknown> }[];
  emit(event: string, params: Record<string, unknown>, sessionId?: string): void;
  closed: boolean;
}

function createMockCdp(
  handler: (
    method: string,
    params: Record<string, unknown> | undefined,
    harness: MockCdpHarness,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options: { readonly pageSessionId?: string } = {},
): MockCdpHarness {
  const listeners = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >();
  const commands: { readonly method: string; readonly params?: Record<string, unknown> }[] = [];

  const harness: MockCdpHarness = {
    commands,
    closed: false,
    emit(event, params, sessionId) {
      const set = listeners.get(event);
      if (!set) return;
      for (const listener of [...set]) listener(params, sessionId);
    },
    cdp: {
      ...(options.pageSessionId ? { pageSessionId: options.pageSessionId } : {}),
      async send(method, params) {
        commands.push({ method, ...(params ? { params } : {}) });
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
        harness.closed = true;
      },
    },
  };

  return harness;
}

function paramString(params: Record<string, unknown> | undefined, key: string): string {
  const value = params?.[key];
  return typeof value === 'string' ? value : '';
}

async function errorCodeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return SeraError.from(error).code;
  }
}

describe('findBrowserExecutable', () => {
  it('returns an explicit configured path when present and undefined when missing', () => {
    const existing = new Set(['/custom/bin/chromium']);
    expect(
      findBrowserExecutable('/custom/bin/chromium', {
        platform: 'linux',
        exists: (p) => existing.has(p),
      }),
    ).toBe('/custom/bin/chromium');

    expect(
      findBrowserExecutable('/custom/bin/missing-chrome', {
        platform: 'linux',
        exists: (p) => existing.has(p),
      }),
    ).toBeUndefined();
  });

  it('resolves bare command names on PATH', () => {
    const existing = new Set(['/opt/tools/chromium-custom']);
    expect(
      findBrowserExecutable('chromium-custom', {
        platform: 'linux',
        env: { PATH: '/usr/local/bin:/opt/tools' },
        exists: (p) => existing.has(p.replace(/\\/g, '/')),
      }),
    ).toMatch(/chromium-custom$/);
  });

  it('discovers system Chrome/Edge and Playwright Chromium fallback on Windows', () => {
    const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    expect(
      findBrowserExecutable(undefined, {
        platform: 'win32',
        env: {
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
          LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
          PATH: '',
        },
        exists: (p) => p === edgePath,
      }),
    ).toBe(edgePath);

    const pwRoot = 'C:\\Users\\tester\\AppData\\Local\\ms-playwright';
    const pwNew = `${pwRoot}\\chromium-1300\\chrome-win64\\chrome.exe`;
    const pwOld = `${pwRoot}\\chromium-1200\\chrome-win64\\chrome.exe`;
    const existing = new Set([pwRoot, pwNew, pwOld]);
    expect(
      findBrowserExecutable(undefined, {
        platform: 'win32',
        env: {
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
          LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
          PATH: '',
        },
        exists: (p) => existing.has(p),
        readdir: () => ['chromium_headless_shell-1300', 'chromium-1200', 'chromium-1300'],
      }),
    ).toBe(pwNew);
  });

  it('discovers Linux and macOS browsers including Playwright caches', () => {
    const linuxPwRoot = '/home/tester/.cache/ms-playwright';
    const linuxChrome = `${linuxPwRoot}/chromium-1254/chrome-linux/chrome`;
    const linuxExisting = new Set([linuxPwRoot, linuxChrome]);
    expect(
      findBrowserExecutable(undefined, {
        platform: 'linux',
        home: '/home/tester',
        env: { PATH: '' },
        exists: (p) => linuxExisting.has(p.replace(/\\/g, '/')),
        readdir: () => ['chromium-1254'],
      })?.replace(/\\/g, '/'),
    ).toBe(linuxChrome);

    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    expect(
      findBrowserExecutable(undefined, {
        platform: 'darwin',
        home: '/Users/tester',
        env: { PATH: '' },
        exists: (p) => p === macChrome,
      }),
    ).toBe(macChrome);

    expect(
      findBrowserExecutable(undefined, {
        platform: 'linux',
        home: '/home/tester',
        env: { PATH: '' },
        exists: () => false,
      }),
    ).toBeUndefined();
  });
});

describe('buildChromiumArgs', () => {
  it('enforces egress proxy, loopback non-bypass, host resolver isolation, and hardened flags', () => {
    const args = buildChromiumArgs({
      proxyUrl: 'http://127.0.0.1:54321',
      userDataDir: '/tmp/sera-test-profile',
      platform: 'linux',
      isRoot: false,
    });

    expect(args).toContain('--headless=new');
    expect(args).toContain('--proxy-server=http://127.0.0.1:54321');
    expect(args).toContain('--proxy-bypass-list=<-loopback>');
    expect(args).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(args).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(args).toContain('--user-data-dir=/tmp/sera-test-profile');
    expect(args).toContain('--remote-debugging-port=0');
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(args).toContain('--mute-audio');
    expect(args).toContain('--autoplay-policy=no-user-gesture-required');
    expect(args).not.toContain('--no-sandbox');
    expect(args.some((flag) => flag.includes('AutomationControlled'))).toBe(false);
  });

  it('adds --no-sandbox only when explicitly enabled or running as root on Linux', () => {
    const explicit = buildChromiumArgs({
      proxyUrl: 'http://127.0.0.1:54321',
      userDataDir: '/tmp/p',
      platform: 'win32',
      isRoot: false,
      noSandbox: true,
    });
    expect(explicit).toContain('--no-sandbox');

    const linuxRoot = buildChromiumArgs({
      proxyUrl: 'http://127.0.0.1:54321',
      userDataDir: '/tmp/p',
      platform: 'linux',
      isRoot: true,
    });
    expect(linuxRoot).toContain('--no-sandbox');

    const linuxRootDisabled = buildChromiumArgs({
      proxyUrl: 'http://127.0.0.1:54321',
      userDataDir: '/tmp/p',
      platform: 'linux',
      isRoot: true,
      noSandbox: false,
    });
    expect(linuxRootDisabled).not.toContain('--no-sandbox');
  });

  it.each([
    '',
    'not-a-url',
    'socks5://127.0.0.1:1080',
    'http://user:pass@127.0.0.1:8080',
    'http://127.0.0.1:8080/path',
    'http://127.0.0.1:8080;direct://',
    'http://127.0.0.1:8080,direct://',
  ])('rejects invalid proxyUrl %s', (badProxy) => {
    expect(() => buildChromiumArgs({ proxyUrl: badProxy, userDataDir: '/tmp/p' })).toThrow(
      SeraError,
    );
  });
});

describe('sniffPageMedia pre-flight and unavailable fallback', () => {
  it('refuses non-http protocols, private target URLs, blocked URLs, and missing proxies without launching', async () => {
    let launched = false;
    const launcher: BrowserLauncher = async () => {
      launched = true;
      throw new Error('should not launch');
    };

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('file:///etc/passwd'), {
          proxyUrl: 'http://127.0.0.1:40000',
          launcher,
        }),
      ),
    ).toBe('BLOCKED_ADDRESS');

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('http://127.0.0.1/private'), {
          proxyUrl: 'http://127.0.0.1:40000',
          allowPrivateAddresses: false,
          launcher,
        }),
      ),
    ).toBe('BLOCKED_ADDRESS');

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://blocked.example/watch'), {
          proxyUrl: 'http://127.0.0.1:40000',
          allowUrl: () => {
            throw new Error('denied');
          },
          launcher,
        }),
      ),
    ).toBe('BLOCKED_ADDRESS');

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://example.com/watch'), {
          proxyUrl: '',
          launcher,
        }),
      ),
    ).toBe('BLOCKED_ADDRESS');

    expect(launched).toBe(false);
  });

  it('returns empty graceful fallback when disabled or browser binary is unavailable', async () => {
    let launched = false;
    const disabled = await sniffPageMedia(new URL('https://example.com/watch'), {
      proxyUrl: 'http://127.0.0.1:40000',
      enabled: false,
      launcher: async () => {
        launched = true;
        throw new Error('should not launch');
      },
    });
    expect(disabled).toEqual({
      drmProtected: false,
      media: [],
      embeds: [],
      unavailableReason: 'disabled',
    });
    expect(launched).toBe(false);

    const noBinary = await sniffPageMedia(new URL('https://example.com/watch'), {
      proxyUrl: 'http://127.0.0.1:40000',
      executablePath: '/definitely/missing/chromium-binary-99999',
    });
    expect(noBinary).toEqual({
      drmProtected: false,
      media: [],
      embeds: [],
      unavailableReason: 'no-binary',
    });
  });
});

describe('sniffPageMedia CDP capture, ranking, dedup, headers, and filtering', () => {
  it('captures, ranks, deduplicates, filters ads/segments, sanitizes headers, and validates URLs', async () => {
    let capturedLaunch: BrowserLaunchRequest | undefined;
    let sessionClosed = false;

    const launcher: BrowserLauncher = async (request) => {
      capturedLaunch = request;
      const harness = createMockCdp((method, params, h) => {
        if (method === 'Page.navigate') {
          queueMicrotask(() => {
            h.emit('Network.requestWillBeSent', {
              requestId: 'r-audio',
              type: 'Media',
              request: {
                url: 'https://cdn.example.com/audio/track.m4a',
                method: 'GET',
                headers: {
                  Referer: 'https://example.com/watch/42',
                  'User-Agent': 'SeraBrowser/1.0',
                  Cookie: 'session=secret',
                  Authorization: 'Bearer topsecret',
                },
              },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-audio',
              type: 'Media',
              response: {
                url: 'https://cdn.example.com/audio/track.m4a',
                status: 200,
                mimeType: 'audio/mp4',
                headers: { 'content-length': '250000' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-ad',
              type: 'Media',
              request: { url: 'https://pubads.g.doubleclick.net/preroll.mp4', method: 'GET' },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-ad',
              type: 'Media',
              response: {
                url: 'https://pubads.g.doubleclick.net/preroll.mp4',
                status: 200,
                mimeType: 'video/mp4',
                headers: { 'content-length': '9999999' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-seg',
              type: 'XHR',
              request: { url: 'https://cdn.example.com/hls/seg_001.ts', method: 'GET' },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-seg',
              type: 'XHR',
              response: {
                url: 'https://cdn.example.com/hls/seg_001.ts',
                status: 200,
                mimeType: 'video/mp2t',
                headers: { 'content-length': '500000' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-init',
              type: 'XHR',
              request: { url: 'https://cdn.example.com/dash/init.mp4', method: 'GET' },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-init',
              type: 'XHR',
              response: {
                url: 'https://cdn.example.com/dash/init.mp4',
                status: 200,
                mimeType: 'video/mp4',
                headers: { 'content-length': '4096' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-tiny',
              type: 'Media',
              request: { url: 'https://cdn.example.com/tiny-clip.mp4', method: 'GET' },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-tiny',
              type: 'Media',
              response: {
                url: 'https://cdn.example.com/tiny-clip.mp4',
                status: 200,
                mimeType: 'video/mp4',
                headers: { 'content-length': '256' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-mp4',
              type: 'Media',
              request: {
                url: 'https://cdn.example.com/video/movie.mp4',
                method: 'GET',
                headers: {
                  Referer: 'https://example.com/watch/42',
                  Origin: 'https://example.com',
                  'User-Agent': 'SeraBrowser/1.0',
                },
              },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-mp4',
              type: 'Media',
              response: {
                url: 'https://cdn.example.com/video/movie.mp4',
                status: 206,
                mimeType: 'video/mp4',
                headers: { 'content-range': 'bytes 0-65535/12500000' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-sub',
              type: 'XHR',
              request: { url: 'https://cdn.example.com/hls/chunklist_720.m3u8', method: 'GET' },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-sub',
              type: 'XHR',
              response: {
                url: 'https://cdn.example.com/hls/chunklist_720.m3u8',
                status: 200,
                mimeType: 'application/vnd.apple.mpegurl',
                headers: { 'content-length': '800' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-master',
              type: 'Fetch',
              request: {
                url: 'https://cdn.example.com/hls/master.m3u8',
                method: 'GET',
                headers: {
                  Referer: 'https://example.com/watch/42',
                  'User-Agent': 'SeraBrowser/1.0',
                },
              },
            });
            h.emit('Network.requestWillBeSentExtraInfo', {
              requestId: 'r-master',
              headers: {
                Origin: 'https://example.com',
                'X-Bad-Header': 'foo\r\nbar',
              },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-master',
              type: 'Fetch',
              response: {
                url: 'https://cdn.example.com/hls/master.m3u8',
                status: 200,
                mimeType: 'application/vnd.apple.mpegurl',
                headers: { 'content-length': '512' },
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-private',
              type: 'Fetch',
              request: { url: 'http://169.254.169.254/latest/master.m3u8', method: 'GET' },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-private',
              type: 'Fetch',
              response: {
                url: 'http://169.254.169.254/latest/master.m3u8',
                status: 200,
                mimeType: 'application/vnd.apple.mpegurl',
              },
            });

            h.emit('Network.requestWillBeSent', {
              requestId: 'r-crlf',
              type: 'Fetch',
              request: {
                url: 'https://cdn.example.com/dash/manifest.mpd',
                method: 'GET',
                headers: {
                  Referer: 'https://example.com/watch\r\nX-Injected: 1',
                  'User-Agent': 'CleanUA/2.0',
                },
              },
            });
            h.emit('Network.responseReceived', {
              requestId: 'r-crlf',
              type: 'Fetch',
              response: {
                url: 'https://cdn.example.com/dash/manifest.mpd',
                status: 200,
                mimeType: 'application/dash+xml',
              },
            });

            h.emit('Page.loadEventFired', {});
          });
          return { frameId: 'f1' };
        }

        if (method === 'Runtime.evaluate' && paramString(params, 'expression').includes('embeds')) {
          return {
            result: {
              value: {
                pageUrl: 'https://example.com/watch/42',
                title: 'Dynamic SPA Video',
                thumbnail: 'https://cdn.example.com/poster.jpg',
                userAgent: 'DomUA/1.0',
                drmObserved: false,
                media: [
                  {
                    url: 'https://cdn.example.com/video/movie.mp4',
                    kind: 'video',
                    width: 1920,
                    height: 1080,
                  },
                  {
                    url: 'https://cdn.example.com/fallback/dom-only.webm',
                    kind: 'video',
                    mimeType: 'video/webm',
                    width: 1280,
                    height: 720,
                  },
                ],
                embeds: [
                  'https://player.vimeo.com/video/12345',
                  'https://www.recaptcha.net/recaptcha/api2/anchor',
                  'https://challenges.cloudflare.com/cdn-cgi/challenge',
                  'http://127.0.0.1/internal-embed',
                  'https://blocked-embed.example/frame',
                ],
              },
            },
          };
        }
        return {};
      });

      return {
        cdp: harness.cdp,
        close: async () => {
          sessionClosed = true;
          await harness.cdp.close();
        },
      };
    };

    const result = await sniffPageMedia(new URL('https://example.com/watch/42'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 50,
      timeoutMs: 3_000,
      allowPrivateAddresses: false,
      allowUrl: (candidate) => {
        const parsed = typeof candidate === 'string' ? new URL(candidate) : candidate;
        if (parsed.hostname === 'blocked-embed.example') {
          throw new Error('blocked embed');
        }
        return parsed;
      },
      launcher,
    });

    expect(sessionClosed).toBe(true);
    expect(capturedLaunch?.args).toContain('--proxy-server=http://127.0.0.1:43210');
    expect(capturedLaunch?.args).toContain('--proxy-bypass-list=<-loopback>');
    expect(existsSync(capturedLaunch!.userDataDir)).toBe(false);

    expect(result.drmProtected).toBe(false);
    expect(result.title).toBe('Dynamic SPA Video');
    expect(result.thumbnail).toBe('https://cdn.example.com/poster.jpg');
    expect(result.embeds).toEqual([
      { url: 'https://player.vimeo.com/video/12345', source: 'iframe' },
    ]);

    expect(result.media.map((m) => m.url)).toEqual([
      'https://cdn.example.com/hls/master.m3u8',
      'https://cdn.example.com/dash/manifest.mpd',
      'https://cdn.example.com/hls/chunklist_720.m3u8',
      'https://cdn.example.com/video/movie.mp4',
      'https://cdn.example.com/fallback/dom-only.webm',
      'https://cdn.example.com/audio/track.m4a',
    ]);

    const master = result.media[0]!;
    expect(master.format).toBe('hls');
    expect(master.headers).toEqual({
      referer: 'https://example.com/watch/42',
      origin: 'https://example.com',
      userAgent: 'SeraBrowser/1.0',
    });

    const dash = result.media[1]!;
    expect(dash.format).toBe('dash');
    expect(dash.headers).toEqual({ userAgent: 'CleanUA/2.0' });

    const movie = result.media[3]!;
    expect(movie.source).toBe('network');
    expect(movie.contentLength).toBe(12_500_000);
    expect(movie.width).toBe(1920);
    expect(movie.height).toBe(1080);
    expect(movie.headers).toEqual({
      referer: 'https://example.com/watch/42',
      origin: 'https://example.com',
      userAgent: 'SeraBrowser/1.0',
    });

    const audio = result.media[5]!;
    expect(audio.kind).toBe('audio');
    expect(audio.format).toBe('audio');
    expect(audio.headers).toEqual({
      referer: 'https://example.com/watch/42',
      userAgent: 'SeraBrowser/1.0',
    });
    expect(Object.keys(audio.headers ?? {})).not.toContain('cookie');
    expect(Object.keys(audio.headers ?? {})).not.toContain('authorization');
  });

  it('triggers safe play interaction when no media loaded initially and captures resulting stream', async () => {
    let playTriggered = false;
    const launcher: BrowserLauncher = async () => {
      const harness = createMockCdp((method, params, h) => {
        if (method === 'Page.navigate') {
          queueMicrotask(() => h.emit('Page.loadEventFired', {}));
          return { frameId: 'f1' };
        }
        if (method === 'Runtime.evaluate') {
          const expr = paramString(params, 'expression');
          if (expr.includes('vjs-big-play-button')) {
            playTriggered = true;
            queueMicrotask(() => {
              h.emit('Network.requestWillBeSent', {
                requestId: 'r-lazy',
                type: 'Fetch',
                request: {
                  url: 'https://cdn.example.com/lazy/stream.m3u8',
                  method: 'GET',
                  headers: { Referer: 'https://example.com/lazy' },
                },
              });
              h.emit('Network.responseReceived', {
                requestId: 'r-lazy',
                type: 'Fetch',
                response: {
                  url: 'https://cdn.example.com/lazy/stream.m3u8',
                  status: 200,
                  mimeType: 'application/vnd.apple.mpegurl',
                },
              });
            });
            return { result: { value: 'button-click' } };
          }
          return {
            result: {
              value: {
                pageUrl: 'https://example.com/lazy',
                title: 'Lazy Player',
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

    const result = await sniffPageMedia(new URL('https://example.com/lazy'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 120,
      timeoutMs: 3_000,
      launcher,
    });

    expect(playTriggered).toBe(true);
    expect(result.media).toHaveLength(1);
    expect(result.media[0]?.url).toBe('https://cdn.example.com/lazy/stream.m3u8');
  });
});

describe('sniffPageMedia DRM detection', () => {
  it('flags drmProtected when read-only DOM observer records requestMediaKeySystemAccess', async () => {
    let initScriptInjected = false;
    const launcher: BrowserLauncher = async () => {
      const harness = createMockCdp((method, params, h) => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          const source = paramString(params, 'source');
          initScriptInjected = source.includes('requestMediaKeySystemAccess');
          return { identifier: '1' };
        }
        if (method === 'Page.navigate') {
          queueMicrotask(() => h.emit('Page.loadEventFired', {}));
          return { frameId: 'f1' };
        }
        if (
          method === 'Runtime.evaluate' &&
          paramString(params, 'expression').includes('drmObserved')
        ) {
          return {
            result: {
              value: {
                pageUrl: 'https://drm.example/watch',
                title: 'Protected Stream',
                drmObserved: true,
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

    const result = await sniffPageMedia(new URL('https://drm.example/watch'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 40,
      timeoutMs: 2_000,
      launcher,
    });

    expect(initScriptInjected).toBe(true);
    expect(result.drmProtected).toBe(true);
  });

  it('flags drmProtected on binding call or license endpoint POST, without false positive on HTML articles', async () => {
    const bindingLauncher: BrowserLauncher = async () => {
      const harness = createMockCdp((method, _params, h) => {
        if (method === 'Page.navigate') {
          queueMicrotask(() => {
            h.emit('Runtime.bindingCalled', {
              name: '__seraReportDrm',
              payload: 'com.widevine.alpha',
            });
            h.emit('Page.loadEventFired', {});
          });
          return { frameId: 'f1' };
        }
        return { result: { value: { drmObserved: false, media: [], embeds: [] } } };
      });
      return { cdp: harness.cdp, close: () => harness.cdp.close() };
    };

    const bindingRes = await sniffPageMedia(new URL('https://example.com/iframe-drm'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 40,
      timeoutMs: 2_000,
      launcher: bindingLauncher,
    });
    expect(bindingRes.drmProtected).toBe(true);

    const licenseLauncher: BrowserLauncher = async () => {
      const harness = createMockCdp((method, _params, h) => {
        if (method === 'Page.navigate') {
          queueMicrotask(() => {
            h.emit('Network.requestWillBeSent', {
              requestId: 'lic-1',
              type: 'Fetch',
              request: {
                url: 'https://drm.example/widevine/license',
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
              },
            });
            h.emit('Page.loadEventFired', {});
          });
          return { frameId: 'f1' };
        }
        return { result: { value: { drmObserved: false, media: [], embeds: [] } } };
      });
      return { cdp: harness.cdp, close: () => harness.cdp.close() };
    };

    const licenseRes = await sniffPageMedia(new URL('https://example.com/lic'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 40,
      timeoutMs: 2_000,
      launcher: licenseLauncher,
    });
    expect(licenseRes.drmProtected).toBe(true);

    const articleLauncher: BrowserLauncher = async () => {
      const harness = createMockCdp((method, _params, h) => {
        if (method === 'Page.navigate') {
          queueMicrotask(() => {
            h.emit('Network.requestWillBeSent', {
              requestId: 'doc-1',
              type: 'Document',
              request: {
                url: 'https://blog.example/widevine-explained',
                method: 'GET',
              },
            });
            h.emit('Network.responseReceived', {
              requestId: 'doc-1',
              type: 'Document',
              response: {
                url: 'https://blog.example/widevine-explained',
                status: 200,
                mimeType: 'text/html',
              },
            });
            h.emit('Page.loadEventFired', {});
          });
          return { frameId: 'f1' };
        }
        return { result: { value: { drmObserved: false, media: [], embeds: [] } } };
      });
      return { cdp: harness.cdp, close: () => harness.cdp.close() };
    };

    const articleRes = await sniffPageMedia(new URL('https://blog.example/widevine-explained'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 40,
      timeoutMs: 2_000,
      launcher: articleLauncher,
    });
    expect(articleRes.drmProtected).toBe(false);
  });
});

describe('sniffPageMedia abort, timeout, and concurrency hygiene', () => {
  it('throws CANCELLED on pre-aborted or mid-flight AbortSignal and cleans up session and profile dir', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://example.com/watch'), {
          proxyUrl: 'http://127.0.0.1:43210',
          signal: preAborted.signal,
          launcher: async () => {
            throw new Error('should not run');
          },
        }),
      ),
    ).toBe('CANCELLED');

    const controller = new AbortController();
    let profileDir = '';
    let closed = false;

    const launcher: BrowserLauncher = async (req) => {
      profileDir = req.userDataDir;
      const harness = createMockCdp((method) => {
        if (method === 'Page.navigate') {
          setTimeout(() => controller.abort(), 30);
          return new Promise(() => undefined);
        }
        return {};
      });
      return {
        cdp: harness.cdp,
        close: async () => {
          closed = true;
          await harness.cdp.close();
        },
      };
    };

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://example.com/hang'), {
          proxyUrl: 'http://127.0.0.1:43210',
          timeoutMs: 5_000,
          signal: controller.signal,
          launcher,
        }),
      ),
    ).toBe('CANCELLED');

    expect(closed).toBe(true);
    expect(profileDir).not.toBe('');
    expect(existsSync(profileDir)).toBe(false);
  });

  it('throws TIMEOUT when launch or navigation hangs and cleans up profile dir', async () => {
    let launchDir = '';
    let lateClosed = false;

    const hangingLauncher: BrowserLauncher = async (req) => {
      launchDir = req.userDataDir;
      await new Promise((resolve) => setTimeout(resolve, 400));
      const harness = createMockCdp(() => ({}));
      return {
        cdp: harness.cdp,
        close: async () => {
          lateClosed = true;
        },
      };
    };

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://example.com/slow-launch'), {
          proxyUrl: 'http://127.0.0.1:43210',
          timeoutMs: 120,
          launcher: hangingLauncher,
        }),
      ),
    ).toBe('TIMEOUT');

    expect(existsSync(launchDir)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(lateClosed).toBe(true);

    let navDir = '';
    let navClosed = false;
    const hangingNavLauncher: BrowserLauncher = async (req) => {
      navDir = req.userDataDir;
      const harness = createMockCdp((method) => {
        if (method === 'Page.navigate') {
          return new Promise(() => undefined);
        }
        return {};
      });
      return {
        cdp: harness.cdp,
        close: async () => {
          navClosed = true;
        },
      };
    };

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://example.com/slow-nav'), {
          proxyUrl: 'http://127.0.0.1:43210',
          timeoutMs: 180,
          settleMs: 30,
          launcher: hangingNavLauncher,
        }),
      ),
    ).toBe('TIMEOUT');

    expect(navClosed).toBe(true);
    expect(existsSync(navDir)).toBe(false);
  });

  it('limits concurrent browser sessions via semaphore', async () => {
    let active = 0;
    let peak = 0;

    const launcher: BrowserLauncher = async () => {
      active += 1;
      peak = Math.max(peak, active);
      const harness = createMockCdp((method, _params, h) => {
        if (method === 'Page.navigate') {
          setTimeout(() => h.emit('Page.loadEventFired', {}), 40);
          return { frameId: 'f1' };
        }
        return { result: { value: { drmObserved: false, media: [], embeds: [] } } };
      });
      return {
        cdp: harness.cdp,
        close: async () => {
          active -= 1;
        },
      };
    };

    const jobs = [1, 2, 3, 4].map((n) =>
      sniffPageMedia(new URL(`https://example.com/video/${n}`), {
        proxyUrl: 'http://127.0.0.1:43210',
        maxConcurrent: 2,
        settleMs: 30,
        timeoutMs: 5_000,
        launcher,
      }),
    );

    const results = await Promise.all(jobs);
    expect(results).toHaveLength(4);
    expect(peak).toBe(2);
    expect(active).toBe(0);
  });

  it('detaches abort listeners and emits no unhandledRejection when signal aborts after raceWithTimeout and sniffPageMedia resolve', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const raceController = new AbortController();
      const raceRes = await raceWithTimeout(Promise.resolve('done'), 10_000, raceController.signal);
      expect(raceRes).toEqual({ timedOut: false, value: 'done' });
      expect(getEventListeners(raceController.signal, 'abort')).toHaveLength(0);
      raceController.abort();

      const sniffController = new AbortController();
      const launcher: BrowserLauncher = async () => {
        const harness = createMockCdp((method, _params, h) => {
          if (method === 'Page.navigate') {
            queueMicrotask(() => {
              h.emit('Network.requestWillBeSent', {
                requestId: 'req-1',
                type: 'Fetch',
                request: { url: 'https://cdn.example.com/hls/master.m3u8', method: 'GET' },
              });
              h.emit('Network.responseReceived', {
                requestId: 'req-1',
                type: 'Fetch',
                response: {
                  url: 'https://cdn.example.com/hls/master.m3u8',
                  status: 200,
                  mimeType: 'application/vnd.apple.mpegurl',
                },
              });
              h.emit('Page.loadEventFired', {});
            });
            return { frameId: 'f1' };
          }
          return { result: { value: { drmObserved: false, media: [], embeds: [] } } };
        });
        return { cdp: harness.cdp, close: () => harness.cdp.close() };
      };

      const sniffRes = await sniffPageMedia(new URL('https://example.com/e1'), {
        proxyUrl: 'http://127.0.0.1:43210',
        timeoutMs: 10_000,
        settleMs: 50,
        signal: sniffController.signal,
        launcher,
      });
      expect(sniffRes.media).toHaveLength(1);
      expect(getEventListeners(sniffController.signal, 'abort')).toHaveLength(0);
      sniffController.abort();

      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('drains noisy Chromium stderr after waitForDevToolsWsUrl settles without pipe deadlock', async () => {
    const script = [
      'process.stderr.write("DevTools listening on ws://127.0.0.1:41234/devtools/browser/noisy-uuid\\n");',
      'const block = "E".repeat(16384) + "\\n";',
      'let count = 0;',
      'function writeMore() {',
      '  while (count < 64) {',
      '    count += 1;',
      '    if (!process.stderr.write(block)) {',
      '      process.stderr.once("drain", writeMore);',
      '      return;',
      '    }',
      '  }',
      '  process.exit(0);',
      '}',
      'setTimeout(writeMore, 20);',
    ].join('\n');

    const child = spawn(process.execPath, ['-e', script], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderrEvents: string[] = [];
    const origOff = child.stderr.off.bind(child.stderr);
    const origResume = child.stderr.resume.bind(child.stderr);
    vi.spyOn(child.stderr, 'off').mockImplementation((event, listener) => {
      if (event === 'data') stderrEvents.push('off-data');
      return origOff(event, listener);
    });
    vi.spyOn(child.stderr, 'resume').mockImplementation(() => {
      stderrEvents.push('resume');
      return origResume();
    });
    try {
      const wsUrl = await waitForDevToolsWsUrl(child, 5_000);
      expect(wsUrl).toBe('ws://127.0.0.1:41234/devtools/browser/noisy-uuid');
      const offIdx = stderrEvents.indexOf('off-data');
      expect(offIdx).toBeGreaterThanOrEqual(0);
      expect(stderrEvents.slice(offIdx + 1)).toContain('resume');

      const exited = await new Promise<number | null | 'deadlocked'>((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        const timer = setTimeout(() => {
          child.off('exit', onExit);
          resolve('deadlocked');
        }, 2_000);
        const onExit = (code: number | null) => {
          clearTimeout(timer);
          resolve(code);
        };
        child.once('exit', onExit);
      });
      expect(exited).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it('waits for trailing newline on split DevTools stderr chunks', async () => {
    const script = [
      'process.stderr.write("DevTools listening on ws://127.0.0.1:41235/devtools/browser/abc-123");',
      'setTimeout(() => {',
      '  process.stderr.write("-def-456\\r\\n");',
      '  setTimeout(() => process.exit(0), 30);',
      '}, 40);',
    ].join('\n');

    const child = spawn(process.execPath, ['-e', script], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const wsUrl = await waitForDevToolsWsUrl(child, 5_000);
      expect(wsUrl).toBe('ws://127.0.0.1:41235/devtools/browser/abc-123-def-456');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it('memoizes concurrent close() calls in launchChromiumSession until process exits', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'sera-close-memo-'));
    const exitMarker = join(tempDir, 'exited.flag');
    const fakeBrowserScript = [
      'const crypto = require("node:crypto");',
      'const fs = require("node:fs");',
      'const http = require("node:http");',
      'const marker = process.argv[1];',
      'function sendText(socket, obj) {',
      '  const payload = Buffer.from(JSON.stringify(obj), "utf8");',
      '  const header = payload.length < 126',
      '    ? Buffer.from([0x81, payload.length])',
      '    : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);',
      '  socket.write(Buffer.concat([header, payload]));',
      '}',
      'const server = http.createServer();',
      'server.on("upgrade", (req, socket) => {',
      '  const key = req.headers["sec-websocket-key"];',
      '  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");',
      '  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");',
      '  let buf = Buffer.alloc(0);',
      '  socket.on("data", (chunk) => {',
      '    buf = Buffer.concat([buf, chunk]);',
      '    while (buf.length >= 2) {',
      '      const masked = (buf[1] & 0x80) !== 0;',
      '      let len = buf[1] & 0x7f;',
      '      let off = 2;',
      '      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }',
      '      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }',
      '      const frameLen = off + (masked ? 4 : 0) + len;',
      '      if (buf.length < frameLen) return;',
      '      const mask = masked ? buf.subarray(off, off + 4) : null;',
      '      const dataStart = off + (masked ? 4 : 0);',
      '      const body = Buffer.from(buf.subarray(dataStart, dataStart + len));',
      '      if (mask) { for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4]; }',
      '      buf = buf.subarray(frameLen);',
      '      let msg; try { msg = JSON.parse(body.toString("utf8")); } catch { continue; }',
      '      if (msg.method === "Target.createBrowserContext") sendText(socket, { id: msg.id, result: { browserContextId: "ctx-1" } });',
      '      else if (msg.method === "Target.createTarget") sendText(socket, { id: msg.id, result: { targetId: "tgt-1" } });',
      '      else if (msg.method === "Target.attachToTarget") sendText(socket, { id: msg.id, result: { sessionId: "page-1" } });',
      '      else if (msg.method === "Target.setAutoAttach") sendText(socket, { id: msg.id, result: {} });',
      '      else if (msg.method === "Target.disposeBrowserContext") sendText(socket, { id: msg.id, result: {} });',
      '      else if (msg.method === "Browser.close") {',
      '        sendText(socket, { id: msg.id, result: {} });',
      '        setTimeout(() => { fs.writeFileSync(marker, "done"); server.close(() => process.exit(0)); }, 220);',
      '      }',
      '    }',
      '  });',
      '});',
      'server.listen(0, "127.0.0.1", () => {',
      '  const port = server.address().port;',
      '  process.stderr.write("DevTools listening on ws://127.0.0.1:" + port + "/devtools/browser/mock-close\\n");',
      '});',
    ].join('\n');

    try {
      const session = await launchChromiumSession({
        executablePath: process.execPath,
        args: ['-e', fakeBrowserScript, exitMarker],
        userDataDir: tempDir,
        timeoutMs: 5_000,
      });

      const firstClose = session.close();
      const secondClose = session.close();
      await secondClose;
      expect(existsSync(exitMarker)).toBe(true);
      await firstClose;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('aborts per-launch controller and awaits launcher cleanup on launch timeout before removing userDataDir', async () => {
    let launchDir = '';
    let launchSignalAborted = false;
    let dirExistedDuringCleanup = false;
    let cleanupFinished = false;

    const launcher: BrowserLauncher = async (req) => {
      launchDir = req.userDataDir;
      await new Promise<void>((resolve) => {
        req.signal?.addEventListener(
          'abort',
          () => {
            launchSignalAborted = true;
            setTimeout(() => {
              dirExistedDuringCleanup = existsSync(req.userDataDir);
              cleanupFinished = true;
              resolve();
            }, 60);
          },
          { once: true },
        );
      });
      throw new Error('aborted launch');
    };

    expect(
      await errorCodeOf(
        sniffPageMedia(new URL('https://example.com/timeout-abort'), {
          proxyUrl: 'http://127.0.0.1:43210',
          timeoutMs: 120,
          launcher,
        }),
      ),
    ).toBe('TIMEOUT');

    expect(launchSignalAborted).toBe(true);
    expect(cleanupFinished).toBe(true);
    expect(dirExistedDuringCleanup).toBe(true);
    expect(existsSync(launchDir)).toBe(false);
  });

  it('gates page lifecycle events on pageSessionId and isolates colliding requestIds across iframe sessions', async () => {
    const launcher: BrowserLauncher = async () => {
      const harness = createMockCdp(
        (method, _params, h) => {
          if (method === 'Page.navigate') {
            queueMicrotask(() => {
              h.emit('Page.loadEventFired', {}, 'iframe-session-1');
              h.emit(
                'Network.requestWillBeSent',
                {
                  requestId: '1',
                  type: 'Fetch',
                  request: {
                    url: 'https://cdn.example.com/main/master.m3u8',
                    method: 'GET',
                    headers: { Referer: 'https://example.com/main-page' },
                  },
                },
                'main-session-1',
              );
              h.emit(
                'Network.requestWillBeSent',
                {
                  requestId: '1',
                  type: 'Media',
                  request: {
                    url: 'https://cdn.example.com/iframe/ad.mp4',
                    method: 'GET',
                    headers: { Referer: 'https://iframe.example.com/frame' },
                  },
                },
                'iframe-session-1',
              );
              h.emit(
                'Network.responseReceived',
                {
                  requestId: '1',
                  type: 'Fetch',
                  response: {
                    url: 'https://cdn.example.com/main/master.m3u8',
                    status: 200,
                    mimeType: 'application/vnd.apple.mpegurl',
                  },
                },
                'main-session-1',
              );
              h.emit(
                'Network.responseReceived',
                {
                  requestId: '1',
                  type: 'Media',
                  response: {
                    url: 'https://cdn.example.com/iframe/ad.mp4',
                    status: 200,
                    mimeType: 'video/mp4',
                    headers: { 'content-length': '200000' },
                  },
                },
                'iframe-session-1',
              );
              setTimeout(() => {
                h.emit(
                  'Network.requestWillBeSent',
                  {
                    requestId: '2',
                    type: 'Media',
                    request: {
                      url: 'https://cdn.example.com/main/after-load.mp4',
                      method: 'GET',
                      headers: { Referer: 'https://example.com/main-page' },
                    },
                  },
                  'main-session-1',
                );
                h.emit(
                  'Network.responseReceived',
                  {
                    requestId: '2',
                    type: 'Media',
                    response: {
                      url: 'https://cdn.example.com/main/after-load.mp4',
                      status: 200,
                      mimeType: 'video/mp4',
                      headers: { 'content-length': '500000' },
                    },
                  },
                  'main-session-1',
                );
                h.emit('Page.loadEventFired', {}, 'main-session-1');
              }, 80);
            });
            return { frameId: 'f1' };
          }
          return { result: { value: { drmObserved: false, media: [], embeds: [] } } };
        },
        { pageSessionId: 'main-session-1' },
      );
      return { cdp: harness.cdp, close: () => harness.cdp.close() };
    };

    const result = await sniffPageMedia(new URL('https://example.com/main-page'), {
      proxyUrl: 'http://127.0.0.1:43210',
      settleMs: 25,
      timeoutMs: 3_000,
      launcher,
    });

    const master = result.media.find((m) => m.url === 'https://cdn.example.com/main/master.m3u8');
    const iframeMp4 = result.media.find((m) => m.url === 'https://cdn.example.com/iframe/ad.mp4');
    const afterLoad = result.media.find(
      (m) => m.url === 'https://cdn.example.com/main/after-load.mp4',
    );
    expect(master?.headers?.referer).toBe('https://example.com/main-page');
    expect(iframeMp4?.headers?.referer).toBe('https://iframe.example.com/frame');
    expect(afterLoad).toBeDefined();
  });
});

const realBrowserPath = findBrowserExecutable();

describe.skipIf(!realBrowserPath)('sniffPageMedia real headless Chromium smoke tests', () => {
  let mediaServer: Server;
  let mediaPort = 0;
  let secretServer: Server;
  let secretPort = 0;
  let secretHits = 0;
  let egressGuard: EgressGuard;
  let egressProxyUrl = '';

  beforeAll(async () => {
    secretServer = createServer((_req, res) => {
      secretHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' }).end('INTERNAL_SECRET');
    });
    await new Promise<void>((resolve) => {
      secretServer.listen(0, '127.0.0.1', () => {
        secretPort = (secretServer.address() as AddressInfo).port;
        resolve();
      });
    });

    mediaServer = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (path === '/spa') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Real SPA Video</title></head>
  <body>
    <div id="app"></div>
    <iframe src="/embed/frame"></iframe>
    <script>
      setTimeout(() => {
        fetch('/stream/master.m3u8').then((r) => r.text()).catch(() => {});
      }, 60);
    </script>
  </body>
</html>`);
        return;
      }
      if (path === '/embed/frame') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body>embed</body></html>');
        return;
      }
      if (path === '/stream/master.m3u8') {
        const referer = req.headers.referer ?? '';
        if (!referer.includes('/spa')) {
          res.writeHead(403, { 'content-type': 'text/plain' }).end('missing referer');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n360p.m3u8\n');
        return;
      }
      if (path === '/drm') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>DRM Page</title></head>
  <body>
    <script>
      if (navigator.requestMediaKeySystemAccess) {
        navigator.requestMediaKeySystemAccess('com.widevine.alpha', [
          { initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }
        ]).catch(() => {});
      }
    </script>
  </body>
</html>`);
        return;
      }
      if (path === '/ssrf') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>SSRF Test</title></head>
  <body>
    <script>
      fetch('http://127.0.0.1:${String(secretPort)}/secret').catch(() => {});
      fetch('http://blocked.test:${String(secretPort)}/secret').catch(() => {});
    </script>
  </body>
</html>`);
        return;
      }
      res.writeHead(404).end('not found');
    });

    await new Promise<void>((resolve) => {
      mediaServer.listen(0, '127.0.0.1', () => {
        mediaPort = (mediaServer.address() as AddressInfo).port;
        resolve();
      });
    });

    egressGuard = new EgressGuard({
      resolve: async (hostname) => {
        if (hostname === 'allowed.test') return [{ address: '127.0.0.1', family: 4 }];
        if (hostname === 'blocked.test') return [{ address: '10.0.0.5', family: 4 }];
        return [{ address: '127.0.0.1', family: 4 }];
      },
      isAllowedAddress: (addr) => addr === '127.0.0.1' || isPublicAddress(addr),
      isBlockedUrl: (candidate) => {
        const parsed = typeof candidate === 'string' ? new URL(candidate) : candidate;
        return Number(parsed.port) === secretPort;
      },
      allowNonStandardPorts: true,
    });
    egressProxyUrl = await egressGuard.proxyUrl();
  });

  afterAll(async () => {
    await egressGuard.close();
    await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
    await new Promise<void>((resolve) => secretServer.close(() => resolve()));
  });

  it('sniffs dynamically fetched HLS manifest with Referer and iframe embed from a JS SPA', async () => {
    const result = await sniffPageMedia(new URL(`http://allowed.test:${String(mediaPort)}/spa`), {
      proxyUrl: egressProxyUrl,
      executablePath: realBrowserPath,
      allowPrivateAddresses: true,
      timeoutMs: 30_000,
      settleMs: 1_500,
    });

    expect(result.drmProtected).toBe(false);
    expect(result.title).toBe('Real SPA Video');
    expect(result.media.length).toBeGreaterThanOrEqual(1);
    expect(result.media[0]?.url).toBe(
      `http://allowed.test:${String(mediaPort)}/stream/master.m3u8`,
    );
    expect(result.media[0]?.format).toBe('hls');
    expect(result.media[0]?.headers?.referer).toContain('/spa');
    expect(result.embeds).toEqual([
      { url: `http://allowed.test:${String(mediaPort)}/embed/frame`, source: 'iframe' },
    ]);
  }, 45_000);

  it('detects navigator.requestMediaKeySystemAccess via read-only observer in real Chromium', async () => {
    const result = await sniffPageMedia(new URL(`http://127.0.0.1:${String(mediaPort)}/drm`), {
      proxyUrl: egressProxyUrl,
      executablePath: realBrowserPath,
      allowPrivateAddresses: true,
      timeoutMs: 30_000,
      settleMs: 800,
    });

    expect(result.title).toBe('DRM Page');
    expect(result.drmProtected).toBe(true);
  }, 45_000);

  it('routes loopback fetch attempts through EgressGuard and blocks unauthorized loopback targets', async () => {
    secretHits = 0;
    const result = await sniffPageMedia(new URL(`http://allowed.test:${String(mediaPort)}/ssrf`), {
      proxyUrl: egressProxyUrl,
      executablePath: realBrowserPath,
      allowPrivateAddresses: true,
      timeoutMs: 30_000,
      settleMs: 800,
    });

    expect(result.title).toBe('SSRF Test');
    expect(secretHits).toBe(0);
  }, 45_000);
});
