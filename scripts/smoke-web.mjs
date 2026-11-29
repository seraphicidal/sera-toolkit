import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = { url: undefined, screenshots: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) {
      options.url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      options.url = arg.slice('--url='.length);
    } else if (arg === '--screenshots' && argv[i + 1]) {
      options.screenshots = resolve(argv[++i]);
    } else if (arg.startsWith('--screenshots=')) {
      options.screenshots = resolve(arg.slice('--screenshots='.length));
    }
  }
  return options;
}

function findChromeBinary() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const pwRoot = join(localAppData, 'ms-playwright');
  if (existsSync(pwRoot)) {
    for (const entry of readdirSync(pwRoot)) {
      if (!entry.startsWith('chromium-')) continue;
      for (const rel of [
        join('chrome-win64', 'chrome.exe'),
        join('chrome-win', 'chrome.exe'),
        join('chrome-linux', 'chrome'),
      ]) {
        const candidate = join(pwRoot, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  const systemCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('No Chromium/Chrome executable found. Set CHROME_PATH.');
}

function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastError)}`);
}

function prepareStandaloneRunDir(tempRoot) {
  const built = join(ROOT, 'apps', 'web', '.next');
  const source = join(built, 'standalone');
  if (!existsSync(join(source, 'apps', 'web', 'server.js'))) {
    throw new Error('Missing production web build. Run: npm run build');
  }
  if (!existsSync(join(ROOT, 'apps', 'api', 'dist', 'index.js'))) {
    throw new Error('Missing production api build. Run: npm run build');
  }
  const runDir = join(tempRoot, 'web');
  mkdirSync(runDir, { recursive: true });
  cpSync(source, runDir, { recursive: true });
  cpSync(join(built, 'static'), join(runDir, 'apps', 'web', '.next', 'static'), {
    recursive: true,
  });
  cpSync(join(ROOT, 'apps', 'web', 'public'), join(runDir, 'apps', 'web', 'public'), {
    recursive: true,
  });
  return join(runDir, 'apps', 'web', 'server.js');
}

async function startLocalProductionServers() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'sera-smoke-'));
  const dataDir = join(tempRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  const apiPort = await getFreePort();
  const webPort = await getFreePort();
  const secret = randomBytes(32).toString('hex');
  const serverEntry = prepareStandaloneRunDir(tempRoot);

  const sharedEnv = {
    ...process.env,
    NODE_ENV: 'production',
    SERA_SECRET: secret,
    SERA_HOST: '127.0.0.1',
    SERA_PORT: String(apiPort),
    SERA_DATA_DIR: dataDir,
    SERA_QUEUE_DRIVER: 'memory',
    SERA_WORKER_CONCURRENCY: '2',
    SERA_TRUST_PROXY: 'false',
    LOG_LEVEL: 'error',
  };

  const apiProc = spawn(process.execPath, [join(ROOT, 'apps', 'api', 'dist', 'index.js')], {
    cwd: ROOT,
    env: sharedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });

  const webProc = spawn(process.execPath, [serverEntry], {
    cwd: ROOT,
    env: {
      ...sharedEnv,
      PORT: String(webPort),
      HOSTNAME: '127.0.0.1',
      SERA_API_URL: `http://127.0.0.1:${apiPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });

  const logs = [];
  const capture = (label, stream) => {
    stream.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) logs.push(`[${label}] ${text}`);
    });
  };
  capture('api', apiProc.stderr);
  capture('web', webProc.stderr);

  const stop = async () => {
    for (const proc of [webProc, apiProc]) {
      if (!proc.killed) proc.kill();
    }
    await new Promise((r) => setTimeout(r, 300));
    rmSync(tempRoot, { recursive: true, force: true });
  };

  try {
    await waitForHttp(`http://127.0.0.1:${apiPort}/health`);
    await waitForHttp(`http://127.0.0.1:${webPort}/`);
    return {
      baseUrl: `http://127.0.0.1:${webPort}`,
      apiUrl: `http://127.0.0.1:${apiPort}`,
      stop,
      logs,
    };
  } catch (error) {
    await stop();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${logs.join('\n')}`,
      { cause: error },
    );
  }
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.ws.addEventListener('open', () => resolveReady(), { once: true });
      this.ws.addEventListener('error', (event) => rejectReady(new Error(String(event))), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of [...handlers]) fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Eval failed';
      throw new Error(detail);
    }
    return res.result?.value;
  }

  async waitFor(expression, timeoutMs = 10_000, description = expression) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.evaluate(expression);
      if (value) return value;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for: ${description}`);
  }

  close() {
    this.ws.close();
  }
}

async function launchBrowser() {
  const chromePath = findChromeBinary();
  const profileDir = mkdtempSync(join(tmpdir(), 'sera-chrome-'));
  const port = await getFreePort();
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: false,
      windowsHide: true,
    },
  );

  const stop = async () => {
    if (!proc.killed) proc.kill();
    await new Promise((r) => setTimeout(r, 300));
    rmSync(profileDir, { recursive: true, force: true });
  };

  try {
    await waitForHttp(`http://127.0.0.1:${port}/json/version`, 15_000);
    const listResponse = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await listResponse.json();
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) throw new Error('No page target available in Chromium');
    const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;
    return { cdp, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800, mobile: false, scale: 1 },
  { name: 'mobile', width: 390, height: 844, mobile: true, scale: 2 },
];

const PAGES = [
  { name: 'home', path: '/', expectText: 'One link in, whatever media is available out.' },
  { name: 'about', path: '/about', expectText: 'SERA.toolkit' },
  { name: 'import', path: '/import', expectText: 'Instagram' },
  { name: 'share', path: '/share', expectText: 'No link shared' },
  { name: 'legal-terms', path: '/legal/terms', expectText: 'Terms of Service' },
  { name: 'legal-privacy', path: '/legal/privacy', expectText: 'Privacy Notice' },
  { name: 'legal-notice', path: '/legal/notice', expectText: 'Legal Notice' },
  { name: 'legal-report', path: '/legal/report', expectText: 'Notice-and-Action' },
  {
    name: 'not-found',
    path: '/nonexistent-smoke-route',
    expectText: 'Page not found',
    allow404: true,
  },
];

async function setViewport(cdp, viewport) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.scale,
    mobile: viewport.mobile,
  });
}

async function navigateAndSettle(cdp, url) {
  const loaded = new Promise((resolveLoad) => {
    const off = cdp.on('Page.loadEventFired', () => {
      off();
      resolveLoad();
    });
  });
  await cdp.send('Page.navigate', { url });
  await Promise.race([
    loaded,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Load timeout: ${url}`)), 15_000)),
  ]);
  await new Promise((r) => setTimeout(r, 350));
}

async function captureScreenshot(cdp, filePath) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
  });
  writeFileSync(filePath, Buffer.from(data, 'base64'));
}

async function checkDirectEndpoints(baseUrl) {
  const endpoints = [
    { path: '/health', contentType: 'application/json' },
    { path: '/ready', contentType: 'application/json' },
    { path: '/api/info', contentType: 'application/json' },
    { path: '/manifest.webmanifest', contentType: 'application/manifest+json' },
    { path: '/icon.svg', contentType: 'image/svg+xml' },
    { path: '/icons/icon-192.png', contentType: 'image/png' },
    { path: '/icons/icon-512.png', contentType: 'image/png' },
    { path: '/icons/apple-touch-icon.png', contentType: 'image/png' },
  ];
  for (const endpoint of endpoints) {
    const response = await fetch(`${baseUrl}${endpoint.path}`);
    assert(response.status === 200, `${endpoint.path} returned HTTP ${response.status}`);
    const ct = response.headers.get('content-type') ?? '';
    assert(
      ct.includes(endpoint.contentType.split('/')[0]),
      `${endpoint.path} unexpected content-type: ${ct}`,
    );
  }
  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert(
    health.status === 'ok' || health.status === 'degraded',
    `Invalid health status: ${health.status}`,
  );
  const info = await (await fetch(`${baseUrl}/api/info`)).json();
  assert(Array.isArray(info.providers) && info.providers.length > 0, '/api/info missing providers');
  console.log('[smoke] direct API & static endpoints ok');
}

function buildMockMediaInfo() {
  return {
    id: 'smoke-info-id',
    provider: 'generic',
    providerLabel: 'Smoke Test',
    url: 'https://smoke.invalid/video',
    type: 'collection',
    title: 'Smoke Test Sample Collection',
    author: 'Smoke Author',
    thumbnail: '/icons/icon-192.png',
    duration: 125,
    expiresIn: 900,
    items: [
      {
        id: 'item-1',
        index: 0,
        kind: 'video',
        title: 'Clip One',
        thumbnail: '/icons/icon-192.png',
        duration: 125,
        width: 1920,
        height: 1080,
        subtitles: [{ language: 'en', label: 'English', auto: false }],
        options: [
          {
            id: 'opt-video-1080',
            itemId: 'item-1',
            kind: 'video',
            container: 'mp4',
            label: '1080p',
            detail: 'MP4',
            width: 1920,
            height: 1080,
            videoCodec: 'h264',
            audioCodec: 'aac',
            filesizeBytes: 12_500_000,
            requiresConversion: false,
            recommended: true,
          },
          {
            id: 'opt-audio-mp3',
            itemId: 'item-1',
            kind: 'audio',
            container: 'mp3',
            label: 'MP3 320 kbps',
            audioBitrateKbps: 320,
            audioCodec: 'mp3',
            filesizeBytes: 4_200_000,
            requiresConversion: true,
            recommended: false,
          },
        ],
      },
      {
        id: 'item-2',
        index: 1,
        kind: 'video',
        title: 'Clip Two',
        thumbnail: '/icons/icon-192.png',
        duration: 60,
        width: 1280,
        height: 720,
        options: [
          {
            id: 'opt-video-720',
            itemId: 'item-2',
            kind: 'video',
            container: 'mp4',
            label: '720p',
            detail: 'MP4',
            width: 1280,
            height: 720,
            videoCodec: 'h264',
            audioCodec: 'aac',
            filesizeBytes: 6_100_000,
            requiresConversion: false,
            recommended: true,
          },
        ],
      },
    ],
  };
}

function buildMockReadyJob() {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 900_000).toISOString();
  return {
    id: 'smoke-job-1',
    state: 'ready',
    step: 'Ready to save',
    progress: { percent: 100 },
    provider: 'generic',
    createdAt: now,
    updatedAt: now,
    result: {
      downloadPath: '/api/jobs/smoke-job-1/download',
      filename: 'smoke-clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 12_500_000,
      isArchive: false,
      expiresAt,
      files: [
        {
          name: 'smoke-clip.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 12_500_000,
          downloadPath: '/api/jobs/smoke-job-1/files/smoke-clip.mp4',
        },
      ],
    },
  };
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  if (options.screenshots) {
    mkdirSync(options.screenshots, { recursive: true });
  }

  let serverHandle;
  let baseUrl = options.url;
  if (!baseUrl) {
    serverHandle = await startLocalProductionServers();
    baseUrl = serverHandle.baseUrl;
  }
  baseUrl = baseUrl.replace(/\/+$/, '');
  const origin = new URL(baseUrl).origin;

  const { cdp, stop: stopBrowser } = await launchBrowser();

  const consoleErrors = [];
  const consoleWarnings = [];
  const pageExceptions = [];
  const failedRequests = [];
  const requestMap = new Map();
  let allow404 = false;
  let allowMockError422 = false;

  try {
    await checkDirectEndpoints(baseUrl);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      if (params.type === 'error') consoleErrors.push(text);
      else if (params.type === 'warning') consoleWarnings.push(text);
    });

    cdp.on('Runtime.exceptionThrown', (params) => {
      const text =
        params.exceptionDetails?.exception?.description ??
        params.exceptionDetails?.text ??
        'Uncaught exception';
      pageExceptions.push(text);
    });

    cdp.on('Network.requestWillBeSent', (params) => {
      requestMap.set(params.requestId, params.request.url);
    });

    cdp.on('Network.responseReceived', (params) => {
      const url = params.response.url;
      if (!url.startsWith(origin)) return;
      const status = params.response.status;
      if (status >= 400) {
        if (allow404 && status === 404 && url.endsWith('/nonexistent-smoke-route')) return;
        if (allowMockError422 && status === 422 && url.endsWith('/api/media/info')) return;
        failedRequests.push(`HTTP ${status} ${url}`);
      }
    });

    cdp.on('Network.loadingFailed', (params) => {
      if (params.canceled) return;
      const url = requestMap.get(params.requestId) ?? 'unknown';
      if (!url.startsWith(origin)) return;
      if (params.errorText === 'net::ERR_ABORTED') return;
      failedRequests.push(`FAILED ${params.errorText} ${url}`);
    });

    for (const viewport of VIEWPORTS) {
      await setViewport(cdp, viewport);
      for (const page of PAGES) {
        allow404 = Boolean(page.allow404);
        await navigateAndSettle(cdp, `${baseUrl}${page.path}`);
        const bodyText = await cdp.evaluate('document.body.innerText');
        assert(
          typeof bodyText === 'string' && bodyText.includes(page.expectText),
          `${page.path} (${viewport.name}) missing expected text: ${page.expectText}`,
        );
        if (page.path === '/') {
          await cdp.waitFor(
            `document.querySelector('header button[aria-controls]')?.getAttribute('aria-label')?.toLowerCase().includes('service') || document.querySelector('header button[aria-controls]')?.getAttribute('aria-label')?.toLowerCase().includes('everything') || document.querySelector('header button[aria-controls]')?.getAttribute('aria-label')?.toLowerCase().includes('operational') || document.querySelector('header button[aria-controls]')?.getAttribute('aria-label')?.toLowerCase().includes('working')`,
            8000,
            'Health indicator settled',
          );
          await new Promise((r) => setTimeout(r, 250));
        }
        if (options.screenshots) {
          await captureScreenshot(
            cdp,
            join(options.screenshots, `${page.name}-${viewport.name}.png`),
          );
        }
        console.log(`[smoke] rendered ${page.path} (${viewport.name})`);
      }
      allow404 = false;
    }

    await setViewport(cdp, VIEWPORTS[0]);
    await navigateAndSettle(cdp, `${baseUrl}/`);

    await cdp.evaluate(`(() => {
      const darkBtn = document.querySelector('button[role="radio"][aria-label="Dark"]');
      if (!darkBtn) throw new Error('Dark theme button missing');
      darkBtn.click();
    })()`);
    const darkTheme = await cdp.evaluate('document.documentElement.dataset.theme');
    assert(darkTheme === 'dark', `Expected dark theme, got ${darkTheme}`);

    await cdp.evaluate(`(() => {
      const lightBtn = document.querySelector('button[role="radio"][aria-label="Light"]');
      if (!lightBtn) throw new Error('Light theme button missing');
      lightBtn.click();
    })()`);
    const lightTheme = await cdp.evaluate('document.documentElement.dataset.theme');
    assert(lightTheme === 'light', `Expected light theme, got ${lightTheme}`);

    await cdp.evaluate(`(() => {
      const sysBtn = document.querySelector('button[role="radio"][aria-label="System"]');
      if (!sysBtn) throw new Error('System theme button missing');
      sysBtn.click();
    })()`);

    await cdp.evaluate(`(() => {
      const btn = document.querySelector('header button[aria-controls]');
      if (!btn) throw new Error('Health indicator button missing');
      btn.click();
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="region"][aria-label="Service status"]'))`,
      5000,
      'Health status panel open',
    );
    await cdp.evaluate(`(() => {
      const refresh = [...document.querySelectorAll('[role="region"][aria-label="Service status"] button')]
        .find((b) => b.textContent?.includes('Refresh'));
      if (!refresh) throw new Error('Refresh button missing');
      refresh.click();
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    await cdp.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    await cdp.waitFor(
      `!document.querySelector('[role="region"][aria-label="Service status"]')`,
      3000,
      'Health status panel closed',
    );
    console.log('[smoke] theme toggle & health indicator ok');

    await cdp.evaluate(`(() => {
      const entry = {
        jobId: 'smoke-hist-1',
        title: 'Seeded Recent Download',
        source: 'Smoke',
        url: 'https://smoke.invalid/seeded',
        filename: 'seeded.mp4',
        downloadPath: '/api/jobs/smoke-hist-1/download',
        savedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      };
      localStorage.setItem('sera-history', JSON.stringify([entry]));
    })()`);
    await navigateAndSettle(cdp, `${baseUrl}/`);
    await cdp.waitFor(
      `document.body.innerText.includes('Seeded Recent Download')`,
      5000,
      'Recent downloads list rendered',
    );

    await cdp.evaluate(`(() => {
      const aboutLink = document.querySelector('footer a[href="/about"]');
      if (!aboutLink) throw new Error('Footer About link missing');
      aboutLink.click();
    })()`);
    await cdp.waitFor(`location.pathname === '/about'`, 5000, 'Client nav to /about');
    await cdp.waitFor(
      `[...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Clear local history'))`,
      5000,
      'Clear history button visible on /about',
    );
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Clear local history'));
      btn.click();
    })()`);
    await cdp.waitFor(
      `!localStorage.getItem('sera-history')`,
      3000,
      'History cleared from localStorage',
    );

    await cdp.evaluate(`(() => {
      const homeLink = document.querySelector('header a[href="/"]');
      if (!homeLink) throw new Error('Header home link missing');
      homeLink.click();
    })()`);
    await cdp.waitFor(`location.pathname === '/'`, 5000, 'Client nav back to /');
    console.log('[smoke] history, clear button, and client navigation ok');

    await navigateAndSettle(cdp, `${baseUrl}/import`);
    await cdp.waitFor(
      `Boolean(document.querySelector('a[href^="javascript:"]'))`,
      5000,
      'Bookmarklet link rendered on /import',
    );
    console.log('[smoke] /import bookmarklet ok');

    await navigateAndSettle(cdp, `${baseUrl}/legal/report`);
    await cdp.waitFor(
      `Boolean(document.querySelector('#target-url') && document.querySelector('#explanation'))`,
      5000,
      'Legal report form inputs rendered',
    );
    console.log('[smoke] /legal/report form ok');

    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: `${origin}/api/media/info`, requestStage: 'Request' },
        { urlPattern: `${origin}/api/jobs*`, requestStage: 'Request' },
      ],
    });
    let mockMode = 'success';
    const offFetch = cdp.on('Fetch.requestPaused', (params) => {
      const url = params.request.url;
      if (url.endsWith('/api/media/info')) {
        if (mockMode === 'error') {
          void cdp.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: 422,
            responseHeaders: [{ name: 'content-type', value: 'application/json' }],
            body: Buffer.from(
              JSON.stringify({
                error: {
                  code: 'UNSUPPORTED_URL',
                  message: 'Smoke test error banner check.',
                  retryable: true,
                },
              }),
            ).toString('base64'),
          });
        } else {
          void cdp.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'content-type', value: 'application/json' }],
            body: Buffer.from(JSON.stringify(buildMockMediaInfo())).toString('base64'),
          });
        }
        return;
      }
      if (url.includes('/api/jobs') && url.endsWith('/events')) {
        const job = buildMockReadyJob();
        const sse = `event: job\ndata: ${JSON.stringify(job)}\n\nevent: done\ndata: ${JSON.stringify({ state: 'ready' })}\n\n`;
        void cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/event-stream' }],
          body: Buffer.from(sse).toString('base64'),
        });
        return;
      }
      if (url.includes('/api/jobs')) {
        void cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: params.request.method === 'POST' ? 202 : 200,
          responseHeaders: [{ name: 'content-type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify(buildMockReadyJob())).toString('base64'),
        });
        return;
      }
      void cdp.send('Fetch.continueRequest', { requestId: params.requestId });
    });

    await navigateAndSettle(
      cdp,
      `${baseUrl}/share?url=${encodeURIComponent('https://smoke.invalid/video')}`,
    );
    await cdp.waitFor(
      `location.pathname === '/' && document.body.innerText.includes('Smoke Test Sample Collection')`,
      8000,
      '/share redirect and auto-resolve on home',
    );
    console.log('[smoke] /share redirect & auto-resolve ok');
    await cdp.waitFor(
      `document.body.innerText.includes('Clip One') && document.body.innerText.includes('Clip Two')`,
      5000,
      'ItemPicker rendered for multi-item collection',
    );
    await cdp.waitFor(`document.body.innerText.includes('1080p')`, 5000, 'FormatPicker rendered');

    await cdp.evaluate(`(() => {
      const dlBtn = [...document.querySelectorAll('button')].find((b) => /Download/i.test(b.textContent ?? '') && !b.disabled);
      if (!dlBtn) throw new Error('Download action button not found');
      dlBtn.click();
    })()`);
    await cdp.waitFor(
      `document.body.innerText.includes('smoke-clip.mp4')`,
      8000,
      'ResultPanel rendered after job completed',
    );

    mockMode = 'error';
    allowMockError422 = true;
    await cdp.evaluate(`(() => {
      const input = document.querySelector('textarea, input[type="url"], input[type="text"]');
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(input, 'https://smoke.invalid/broken');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('form').requestSubmit();
    })()`);
    await cdp.waitFor(
      `document.body.innerText.includes('Smoke test error banner check.')`,
      8000,
      'ErrorPanel rendered on failed resolve',
    );
    offFetch();
    await cdp.send('Fetch.disable');
    allowMockError422 = false;
    console.log('[smoke] interactive resolve, pickers, job result, and error panel flows ok');

    assert(pageExceptions.length === 0, `Uncaught page exceptions: ${pageExceptions.join(' | ')}`);
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);
    assert(failedRequests.length === 0, `Failed requests: ${failedRequests.join(' | ')}`);

    if (consoleWarnings.length > 0) {
      console.log(
        `[smoke] console warnings (${consoleWarnings.length}): ${consoleWarnings.join(' | ')}`,
      );
    } else {
      console.log('[smoke] 0 console errors, 0 warnings, 0 failed requests');
    }
    console.log('[smoke] ALL CHECKS PASSED');
  } finally {
    cdp.close();
    await stopBrowser();
    if (serverHandle) await serverHandle.stop();
  }
}

run().catch((error) => {
  console.error('[smoke] FAILED:', error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
