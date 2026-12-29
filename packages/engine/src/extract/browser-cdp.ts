import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { Readable } from 'node:stream';
import { seraError } from '../errors.js';
import { asNumber, asString, DRM_OBSERVER_SCRIPT, isRecord } from './browser-classify.js';
import type {
  BrowserLaunchRequest,
  BrowserSession,
  BuildChromiumArgsOptions,
  CdpClient,
  FindBrowserOptions,
  ValidatedProxy,
} from './browser-types.js';

export const KILL_GRACE_MS = 1_000;

const CDP_COMMAND_TIMEOUT_MS = 5_000;
const WARM_IDLE_TTL_MS = 120_000;
const WARM_MAX_SNIFFS_PER_INSTANCE = 50;
const WARM_MAX_INSTANCES = 4;

type PipedChild = ChildProcessByStdio<null, Readable, Readable>;

function unbracket(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateProxyUrl(raw: string): ValidatedProxy {
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrSpace(trimmed) || trimmed.includes(';') || trimmed.includes(',')) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: valid egress proxy URL is required' });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: invalid egress proxy URL' });
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: egress proxy must use http or https' });
  }
  if (parsed.username || parsed.password) {
    throw seraError('BLOCKED_ADDRESS', {
      detail: 'browser: egress proxy must not contain credentials',
    });
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw seraError('BLOCKED_ADDRESS', {
      detail: 'browser: egress proxy must not contain a path or query',
    });
  }
  const host = unbracket(parsed.hostname);
  if (!/^[a-z0-9.:-]+$/i.test(host)) {
    throw seraError('BLOCKED_ADDRESS', { detail: 'browser: invalid egress proxy host' });
  }
  return { normalized: parsed.origin, host };
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}

function searchPath(
  names: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exists: (candidatePath: string) => boolean,
): string | undefined {
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = env.PATH ?? env.Path ?? '';
  const dirs = rawPath.split(pathSep).filter(Boolean);
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = joinForPlatform(
          platform,
          dir,
          name.endsWith(ext) ? name : `${name}${ext}`,
        );
        if (exists(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function playwrightCacheCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
  exists: (candidatePath: string) => boolean,
  readdir: (dirPath: string) => readonly string[],
): string | undefined {
  const roots: string[] = [];
  const customRoot = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (customRoot && customRoot !== '0') roots.push(customRoot);

  if (platform === 'win32') {
    if (env.LOCALAPPDATA) roots.push(joinForPlatform(platform, env.LOCALAPPDATA, 'ms-playwright'));
  } else if (platform === 'darwin') {
    roots.push(joinForPlatform(platform, home, 'Library', 'Caches', 'ms-playwright'));
    roots.push(joinForPlatform(platform, home, '.cache', 'ms-playwright'));
  } else {
    roots.push(joinForPlatform(platform, home, '.cache', 'ms-playwright'));
  }

  for (const root of roots) {
    if (!exists(root)) continue;
    let entries: readonly string[];
    try {
      entries = readdir(root);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((entry) => /^chromium-\d+$/i.test(entry))
      .sort((a, b) => {
        const revA = Number(a.slice('chromium-'.length));
        const revB = Number(b.slice('chromium-'.length));
        return revB - revA;
      });
    for (const dir of chromiumDirs) {
      const subpaths =
        platform === 'win32'
          ? [
              joinForPlatform(platform, root, dir, 'chrome-win64', 'chrome.exe'),
              joinForPlatform(platform, root, dir, 'chrome-win', 'chrome.exe'),
            ]
          : platform === 'darwin'
            ? [
                joinForPlatform(
                  platform,
                  root,
                  dir,
                  'chrome-mac-arm64',
                  'Google Chrome for Testing.app',
                  'Contents',
                  'MacOS',
                  'Google Chrome for Testing',
                ),
                joinForPlatform(
                  platform,
                  root,
                  dir,
                  'chrome-mac-x64',
                  'Google Chrome for Testing.app',
                  'Contents',
                  'MacOS',
                  'Google Chrome for Testing',
                ),
                joinForPlatform(
                  platform,
                  root,
                  dir,
                  'chrome-mac',
                  'Chromium.app',
                  'Contents',
                  'MacOS',
                  'Chromium',
                ),
              ]
            : [
                joinForPlatform(platform, root, dir, 'chrome-linux64', 'chrome'),
                joinForPlatform(platform, root, dir, 'chrome-linux', 'chrome'),
              ];
      for (const candidate of subpaths) {
        if (exists(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export function findBrowserExecutable(
  configuredPath?: string,
  options: FindBrowserOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const exists = options.exists ?? existsSync;
  const readdir =
    options.readdir ??
    ((dirPath: string) => {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    });

  const explicit = configuredPath?.trim();
  if (explicit) {
    if (exists(explicit)) return explicit;
    if (!explicit.includes('/') && !explicit.includes('\\')) {
      return searchPath([explicit], platform, env, exists);
    }
    return undefined;
  }

  const fixedCandidates: string[] = [];
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? '';
    fixedCandidates.push(
      joinForPlatform(platform, programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      joinForPlatform(platform, programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData
        ? [joinForPlatform(platform, localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : []),
      joinForPlatform(platform, programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      joinForPlatform(platform, programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData
        ? [
            joinForPlatform(
              platform,
              localAppData,
              'Microsoft',
              'Edge',
              'Application',
              'msedge.exe',
            ),
          ]
        : []),
      joinForPlatform(
        platform,
        programFiles,
        'BraveSoftware',
        'Brave-Browser',
        'Application',
        'brave.exe',
      ),
      ...(localAppData
        ? [joinForPlatform(platform, localAppData, 'Chromium', 'Application', 'chrome.exe')]
        : []),
    );
  } else if (platform === 'darwin') {
    fixedCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      joinForPlatform(
        platform,
        home,
        'Applications',
        'Google Chrome.app',
        'Contents',
        'MacOS',
        'Google Chrome',
      ),
    );
  } else {
    fixedCandidates.push(
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/brave-browser',
      '/snap/bin/chromium',
    );
  }

  for (const candidate of fixedCandidates) {
    if (exists(candidate)) return candidate;
  }

  const pathNames =
    platform === 'win32'
      ? ['chrome', 'msedge', 'chromium', 'brave']
      : [
          'chromium',
          'chromium-browser',
          'google-chrome',
          'google-chrome-stable',
          'microsoft-edge',
          'brave-browser',
        ];

  const fromPath = searchPath(pathNames, platform, env, exists);
  if (fromPath) return fromPath;

  return playwrightCacheCandidates(platform, env, home, exists, readdir);
}

export function buildChromiumArgs(options: BuildChromiumArgsOptions): string[] {
  const proxy = validateProxyUrl(options.proxyUrl);
  const platform = options.platform ?? process.platform;
  const isRoot = options.isRoot ?? isRootUser();
  const useNoSandbox =
    options.noSandbox === true || (options.noSandbox !== false && platform === 'linux' && isRoot);

  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--disable-breakpad',
    '--safebrowsing-disable-auto-update',
    '--metrics-recording-only',
    '--no-pings',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--password-store=basic',
    '--use-mock-keychain',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check',
    `--proxy-server=${proxy.normalized}`,
    '--proxy-bypass-list=<-loopback>',
    `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${proxy.host}`,
    `--user-data-dir=${options.userDataDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--window-size=1280,720',
  ];

  if (useNoSandbox) {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  args.push('about:blank');
  return args;
}

function browserChildEnv(userDataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
    HOME: process.env.HOME ?? userDataDir,
  };
  if (process.platform === 'win32') {
    env.SYSTEMROOT = process.env.SYSTEMROOT ?? '';
    env.WINDIR = process.env.WINDIR ?? '';
    env.USERPROFILE = process.env.USERPROFILE ?? userDataDir;
    env.LOCALAPPDATA = process.env.LOCALAPPDATA ?? userDataDir;
    env.APPDATA = process.env.APPDATA ?? userDataDir;
    env.PATHEXT = process.env.PATHEXT ?? '';
  } else {
    env.XDG_CONFIG_HOME = userDataDir;
    env.XDG_CACHE_HOME = userDataDir;
    if (process.env.DISPLAY) env.DISPLAY = process.env.DISPLAY;
  }
  return env;
}

function safeKillChild(child: PipedChild, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    return;
  }
}

function signalProcessTree(child: PipedChild, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    }).on('error', () => {
      safeKillChild(child, signal);
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    safeKillChild(child, signal);
  }
}

function syncTerminateChild(child: PipedChild): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    safeKillChild(child, 'SIGKILL');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    safeKillChild(child, 'SIGKILL');
  }
}

async function waitForExit(child: PipedChild, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.once('exit', onExit);
  });
}

async function terminateBrowserProcess(child: PipedChild): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    signalProcessTree(child, 'SIGTERM');
    const exited = await waitForExit(child, KILL_GRACE_MS);
    if (!exited && child.exitCode === null && child.signalCode === null) {
      signalProcessTree(child, 'SIGKILL');
      await waitForExit(child, 500);
    }
  }
  child.stdout.destroy();
  child.stderr.destroy();
}

export function waitForDevToolsWsUrl(
  child: PipedChild,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let stderrBuffer = '';

    const finish = (error?: Error, wsUrl?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.off('data', onStderr);
      child.stderr.resume();
      child.off('error', onError);
      child.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(wsUrl ?? '');
    };

    const onStderr = (chunk: Buffer) => {
      stderrBuffer = `${stderrBuffer}${chunk.toString('utf8')}`.slice(-8_192);
      const match =
        /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)[\r\n]/i.exec(
          stderrBuffer,
        );
      if (match?.[1]) {
        finish(undefined, match[1]);
      }
    };

    const onError = (cause: Error) => {
      finish(seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to spawn', cause }));
    };

    const onExit = (code: number | null) => {
      finish(
        seraError('PROVIDER_UNAVAILABLE', {
          detail: `browser: exited before DevTools ready (code ${String(code)})`,
        }),
      );
    };

    const onAbort = () => {
      finish(seraError('CANCELLED'));
    };

    const timer = setTimeout(() => {
      finish(seraError('TIMEOUT', { detail: 'browser: DevTools startup timed out' }));
    }, timeoutMs);
    timer.unref();

    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.resume();
  });
}

class WebSocketCdpConnection {
  private nextId = 0;
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (result: Record<string, unknown>) => void;
      readonly reject: (error: Error) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();
  private readonly eventListeners = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >();
  private readonly onClosedCallbacks = new Set<() => void>();

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      this.handleMessage(event.data);
    });
    ws.addEventListener('close', () => {
      this.markClosed(new Error('CDP WebSocket closed'));
    });
    ws.addEventListener('error', () => {
      this.markClosed(new Error('CDP WebSocket error'));
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onDisconnect(callback: () => void): () => void {
    this.onClosedCallbacks.add(callback);
    return () => {
      this.onClosedCallbacks.delete(callback);
    };
  }

  static async connect(
    wsUrl: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WebSocketCdpConnection> {
    if (signal?.aborted) throw seraError('CANCELLED');
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) {
          try {
            ws.close();
          } catch {
            reject(error);
            return;
          }
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => {
        done(seraError('TIMEOUT', { detail: 'browser: CDP WebSocket connect timed out' }));
      }, timeoutMs);
      timer.unref();
      const onAbort = () => done(seraError('CANCELLED'));
      signal?.addEventListener('abort', onAbort, { once: true });
      ws.addEventListener('open', () => done(), { once: true });
      ws.addEventListener(
        'error',
        () => done(seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: CDP WebSocket failed' })),
        { once: true },
      );
    });
    return new WebSocketCdpConnection(ws);
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = CDP_COMMAND_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error('CDP connection closed'));
    }
    const id = ++this.nextId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }),
        );
      } catch (cause) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  on(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void,
  ): void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
  }

  off(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void,
  ): void {
    this.eventListeners.get(method)?.delete(listener);
  }

  close(): void {
    this.markClosed(new Error('CDP connection closed'));
    try {
      this.ws.close();
    } catch {
      return;
    }
  }

  private markClosed(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(error);
    for (const cb of [...this.onClosedCallbacks]) cb();
    this.onClosedCallbacks.clear();
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const id = asNumber(parsed.id);
    if (id !== undefined) {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (isRecord(parsed.error)) {
        const message = asString(parsed.error.message) ?? 'CDP error';
        entry.reject(new Error(message));
      } else {
        entry.resolve(isRecord(parsed.result) ? parsed.result : {});
      }
      return;
    }

    const method = asString(parsed.method);
    if (!method) return;
    const listeners = this.eventListeners.get(method);
    if (!listeners?.size) return;
    const params = isRecord(parsed.params) ? parsed.params : {};
    const sessionId = asString(parsed.sessionId);
    for (const listener of [...listeners]) {
      listener(params, sessionId);
    }
  }

  private rejectAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}

function buildScopedCdpClient(
  conn: WebSocketCdpConnection,
  pageSessionId: string,
  browserContextId: string | undefined,
  strictSessionFilter: boolean,
  closeSession: () => Promise<void>,
): { readonly cdp: CdpClient; readonly detachListeners: () => void } {
  const activeSessions = new Set<string>([pageSessionId]);
  const listenerWrappers = new Map<
    (params: Record<string, unknown>, sessionId?: string) => void,
    Map<string, (params: Record<string, unknown>, sessionId?: string) => void>
  >();

  const onTargetAttached = (params: Record<string, unknown>) => {
    const childSessionId = asString(params.sessionId);
    const targetInfo = isRecord(params.targetInfo) ? params.targetInfo : undefined;
    const targetType = targetInfo ? asString(targetInfo.type) : undefined;
    if (!childSessionId || (targetType !== 'iframe' && targetType !== 'page')) return;
    if (strictSessionFilter && browserContextId) {
      const targetContextId = targetInfo ? asString(targetInfo.browserContextId) : undefined;
      if (targetContextId && targetContextId !== browserContextId) return;
    }
    activeSessions.add(childSessionId);
    void conn
      .send('Network.enable', { maxTotalBufferSize: 524_288 }, childSessionId)
      .catch(() => undefined);
    void conn.send('Page.enable', {}, childSessionId).catch(() => undefined);
    void conn
      .send('Runtime.addBinding', { name: '__seraReportDrm' }, childSessionId)
      .catch(() => undefined);
    void conn
      .send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: DRM_OBSERVER_SCRIPT },
        childSessionId,
      )
      .catch(() => undefined);
  };

  conn.on('Target.attachedToTarget', onTargetAttached);

  const detachListeners = () => {
    conn.off('Target.attachedToTarget', onTargetAttached);
    for (const byEvent of listenerWrappers.values()) {
      for (const [event, wrapped] of byEvent) {
        conn.off(event, wrapped);
      }
    }
    listenerWrappers.clear();
  };

  const cdp: CdpClient = {
    pageSessionId,
    send: (method, params) => conn.send(method, params, pageSessionId),
    on: (event, listener) => {
      let byEvent = listenerWrappers.get(listener);
      if (!byEvent) {
        byEvent = new Map();
        listenerWrappers.set(listener, byEvent);
      }
      const wrapped = (params: Record<string, unknown>, sessionId?: string) => {
        if (
          strictSessionFilter
            ? sessionId !== undefined && activeSessions.has(sessionId)
            : sessionId === undefined || activeSessions.has(sessionId)
        ) {
          listener(params, sessionId);
        }
      };
      byEvent.set(event, wrapped);
      conn.on(event, wrapped);
    },
    off: (event, listener) => {
      const byEvent = listenerWrappers.get(listener);
      const wrapped = byEvent?.get(event);
      if (!wrapped) return;
      conn.off(event, wrapped);
      byEvent?.delete(event);
    },
    close: closeSession,
  };

  return { cdp, detachListeners };
}

export async function launchChromiumSession(
  request: BrowserLaunchRequest,
): Promise<BrowserSession> {
  if (request.signal?.aborted) {
    throw seraError('CANCELLED');
  }
  const child = spawn(request.executablePath, [...request.args], {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: browserChildEnv(request.userDataDir),
  });

  let connection: WebSocketCdpConnection | undefined;
  let browserContextId: string | undefined;
  let detachListeners: (() => void) | undefined;
  let closingPromise: Promise<void> | undefined;

  const closeSession = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      detachListeners?.();
      if (connection) {
        if (browserContextId) {
          await connection
            .send('Target.disposeBrowserContext', { browserContextId }, undefined, 1_000)
            .catch(() => undefined);
        }
        await connection.send('Browser.close', {}, undefined, 1_500).catch(() => undefined);
        connection.close();
      }
      await waitForExit(child, 500);
      await terminateBrowserProcess(child);
    })();
    return closingPromise;
  };

  const onLaunchAbort = () => {
    void closeSession().catch(() => undefined);
  };
  request.signal?.addEventListener('abort', onLaunchAbort, { once: true });

  try {
    const startDeadline = Date.now() + request.timeoutMs;
    const remaining = () => Math.max(50, startDeadline - Date.now());
    const wsUrl = await waitForDevToolsWsUrl(child, remaining(), request.signal);
    connection = await WebSocketCdpConnection.connect(wsUrl, remaining(), request.signal);
    if (closingPromise !== undefined) {
      connection.close();
      throw seraError('CANCELLED');
    }

    const ctxRes = await connection
      .send('Target.createBrowserContext', { disposeOnDetach: true }, undefined, remaining())
      .catch(() => undefined);
    browserContextId = ctxRes ? asString(ctxRes.browserContextId) : undefined;

    const targetRes = await connection.send(
      'Target.createTarget',
      {
        url: 'about:blank',
        ...(browserContextId ? { browserContextId } : {}),
      },
      undefined,
      remaining(),
    );
    const targetId = asString(targetRes.targetId);
    if (!targetId) {
      throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to create target' });
    }

    const attachRes = await connection.send(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      remaining(),
    );
    const pageSessionId = asString(attachRes.sessionId);
    if (!pageSessionId) {
      throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to attach target' });
    }

    const scoped = buildScopedCdpClient(
      connection,
      pageSessionId,
      browserContextId,
      false,
      closeSession,
    );
    detachListeners = scoped.detachListeners;

    await connection
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        pageSessionId,
        2_000,
      )
      .catch(() => undefined);

    request.signal?.removeEventListener('abort', onLaunchAbort);
    return { cdp: scoped.cdp, close: closeSession };
  } catch (error) {
    request.signal?.removeEventListener('abort', onLaunchAbort);
    if (closingPromise !== undefined && connection) {
      connection.close();
    }
    await closeSession();
    if (request.signal?.aborted) throw seraError('CANCELLED');
    throw error;
  }
}

interface WarmBrowserOptions {
  readonly executablePath: string;
  readonly proxyUrl: string;
  readonly noSandbox?: boolean;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

class WarmBrowserInstance {
  private connection: WebSocketCdpConnection | undefined;
  private connecting: Promise<WebSocketCdpConnection> | undefined;
  private activeSniffs = 0;
  private totalSniffs = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private dead = false;
  private retired = false;
  private closePromise: Promise<void> | undefined;
  private readonly onProcessExit = () => {
    syncTerminateChild(this.child);
  };

  constructor(
    readonly key: string,
    private readonly child: PipedChild,
    private readonly wsUrl: string,
    private readonly userDataDir: string,
    private readonly onEvict: (instance: WarmBrowserInstance) => void,
  ) {
    child.unref();
    child.stdout.resume();
    child.stderr.resume();
    const unrefStream = (stream: Readable) => {
      const maybe = stream as Readable & { unref?: () => void };
      maybe.unref?.();
    };
    unrefStream(child.stdout);
    unrefStream(child.stderr);
    child.once('exit', () => {
      this.dead = true;
      this.retired = true;
      this.clearIdleTimer();
      this.connection?.close();
      this.connection = undefined;
      this.onEvict(this);
      process.off('exit', this.onProcessExit);
      void rm(this.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
    });
    process.once('exit', this.onProcessExit);
  }

  get isUsable(): boolean {
    return (
      !this.dead &&
      !this.retired &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.totalSniffs < WARM_MAX_SNIFFS_PER_INSTANCE
    );
  }

  get isIdle(): boolean {
    return this.activeSniffs === 0;
  }

  async openIncognitoSession(timeoutMs: number, signal?: AbortSignal): Promise<BrowserSession> {
    if (!this.isUsable) {
      throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: warm instance retired' });
    }
    if (signal?.aborted) throw seraError('CANCELLED');

    this.clearIdleTimer();
    this.activeSniffs += 1;
    this.totalSniffs += 1;
    if (this.totalSniffs >= WARM_MAX_SNIFFS_PER_INSTANCE) {
      this.retired = true;
      this.onEvict(this);
    }

    const startDeadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(50, startDeadline - Date.now());

    let conn: WebSocketCdpConnection | undefined;
    let browserContextId: string | undefined;
    let targetId: string | undefined;
    let detachListeners: (() => void) | undefined;
    let released = false;

    const releaseSniff = async () => {
      if (released) return;
      released = true;
      detachListeners?.();
      if (conn && !conn.isClosed) {
        if (targetId) {
          await conn
            .send('Target.closeTarget', { targetId }, undefined, 1_000)
            .catch(() => undefined);
        }
        if (browserContextId) {
          await conn
            .send('Target.disposeBrowserContext', { browserContextId }, undefined, 1_000)
            .catch(() => undefined);
        }
      }
      this.activeSniffs = Math.max(0, this.activeSniffs - 1);
      if (this.activeSniffs === 0) {
        this.connection?.close();
        this.connection = undefined;
        if (this.retired || this.dead) {
          void this.close().catch(() => undefined);
        } else {
          this.scheduleIdleShutdown();
        }
      }
    };

    try {
      conn = await this.ensureConnected(remaining(), signal);
      const ctxRes = await conn.send(
        'Target.createBrowserContext',
        { disposeOnDetach: true },
        undefined,
        remaining(),
      );
      browserContextId = asString(ctxRes.browserContextId);
      if (!browserContextId) {
        this.retired = true;
        this.onEvict(this);
        throw seraError('PROVIDER_UNAVAILABLE', {
          detail: 'browser: warm instance failed to isolate context',
        });
      }

      const targetRes = await conn.send(
        'Target.createTarget',
        { url: 'about:blank', browserContextId },
        undefined,
        remaining(),
      );
      targetId = asString(targetRes.targetId);
      if (!targetId) {
        throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to create target' });
      }

      const attachRes = await conn.send(
        'Target.attachToTarget',
        { targetId, flatten: true },
        undefined,
        remaining(),
      );
      const pageSessionId = asString(attachRes.sessionId);
      if (!pageSessionId) {
        throw seraError('PROVIDER_UNAVAILABLE', { detail: 'browser: failed to attach target' });
      }

      const scoped = buildScopedCdpClient(
        conn,
        pageSessionId,
        browserContextId,
        true,
        releaseSniff,
      );
      detachListeners = scoped.detachListeners;

      await conn
        .send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          pageSessionId,
          2_000,
        )
        .catch(() => undefined);

      return { cdp: scoped.cdp, close: releaseSniff };
    } catch (error) {
      await releaseSniff();
      throw error;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.retired = true;
    this.clearIdleTimer();
    this.onEvict(this);
    process.off('exit', this.onProcessExit);
    this.closePromise = (async () => {
      if (this.connection && !this.connection.isClosed) {
        await this.connection.send('Browser.close', {}, undefined, 1_500).catch(() => undefined);
        this.connection.close();
        this.connection = undefined;
      }
      await terminateBrowserProcess(this.child);
      await rm(this.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
    })();
    return this.closePromise;
  }

  private async ensureConnected(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WebSocketCdpConnection> {
    if (this.connection && !this.connection.isClosed) return this.connection;
    if (this.connecting) return await this.connecting;

    const pending = WebSocketCdpConnection.connect(this.wsUrl, timeoutMs, signal).then(
      (conn) => {
        this.connection = conn;
        this.connecting = undefined;
        conn.onDisconnect(() => {
          if (this.connection === conn) this.connection = undefined;
        });
        return conn;
      },
      (error) => {
        this.connecting = undefined;
        throw error;
      },
    );
    this.connecting = pending;
    return await pending;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.activeSniffs === 0) {
        void this.close().catch(() => undefined);
      }
    }, WARM_IDLE_TTL_MS);
    this.idleTimer.unref();
  }
}

class WarmChromiumPool {
  private readonly instances = new Map<string, WarmBrowserInstance>();
  private readonly launching = new Map<string, Promise<WarmBrowserInstance>>();
  private readonly retired = new Set<WarmBrowserInstance>();

  async acquire(options: WarmBrowserOptions): Promise<BrowserSession> {
    const key = `${options.executablePath}\0${options.proxyUrl}\0${String(options.noSandbox ?? 'auto')}`;
    const startDeadline = Date.now() + options.timeoutMs;
    const remaining = () => Math.max(50, startDeadline - Date.now());

    const existing = this.instances.get(key);
    if (existing?.isUsable) {
      try {
        return await existing.openIncognitoSession(remaining(), options.signal);
      } catch (error) {
        if (options.signal?.aborted) throw seraError('CANCELLED');
        if (this.instances.get(key) === existing) this.instances.delete(key);
        void existing.close().catch(() => undefined);
        if (remaining() <= 100) throw error;
      }
    }

    const instance = await this.getOrLaunch(key, options, remaining());
    return await instance.openIncognitoSession(remaining(), options.signal);
  }

  async closeAll(): Promise<void> {
    const all = new Set<WarmBrowserInstance>([...this.instances.values(), ...this.retired]);
    this.instances.clear();
    this.retired.clear();
    const pendingLaunches = [...this.launching.values()];
    this.launching.clear();
    for (const pending of pendingLaunches) {
      const launched = await pending.catch(() => undefined);
      if (launched) all.add(launched);
    }
    await Promise.all([...all].map((instance) => instance.close().catch(() => undefined)));
  }

  private async getOrLaunch(
    key: string,
    options: WarmBrowserOptions,
    timeoutMs: number,
  ): Promise<WarmBrowserInstance> {
    const current = this.instances.get(key);
    if (current?.isUsable) return current;

    const inflight = this.launching.get(key);
    if (inflight) return await inflight;

    this.evictOverflow();
    const launchPromise = this.launchInstance(key, options, timeoutMs).then(
      (instance) => {
        this.launching.delete(key);
        this.instances.set(key, instance);
        return instance;
      },
      (error) => {
        this.launching.delete(key);
        throw error;
      },
    );
    this.launching.set(key, launchPromise);
    return await launchPromise;
  }

  private evictOverflow(): void {
    if (this.instances.size < WARM_MAX_INSTANCES) return;
    for (const [key, instance] of this.instances) {
      if (instance.isIdle) {
        this.instances.delete(key);
        void instance.close().catch(() => undefined);
        return;
      }
    }
  }

  private async launchInstance(
    key: string,
    options: WarmBrowserOptions,
    timeoutMs: number,
  ): Promise<WarmBrowserInstance> {
    const userDataDir = await mkdtemp(join(tmpdir(), 'sera-browser-warm-'));
    const args = buildChromiumArgs({
      proxyUrl: options.proxyUrl,
      userDataDir,
      ...(options.noSandbox !== undefined ? { noSandbox: options.noSandbox } : {}),
    });
    const child = spawn(options.executablePath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: browserChildEnv(userDataDir),
    });

    try {
      const wsUrl = await waitForDevToolsWsUrl(child, timeoutMs, options.signal);
      const instance = new WarmBrowserInstance(key, child, wsUrl, userDataDir, (evicted) => {
        if (this.instances.get(key) === evicted) {
          this.instances.delete(key);
        }
        this.retired.add(evicted);
      });
      return instance;
    } catch (error) {
      await terminateBrowserProcess(child);
      await rm(userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
      throw error;
    }
  }
}

const warmChromiumPool = new WarmChromiumPool();

export function acquireWarmBrowserSession(options: WarmBrowserOptions): Promise<BrowserSession> {
  return warmChromiumPool.acquire(options);
}

export function closeWarmBrowserPool(): Promise<void> {
  return warmChromiumPool.closeAll();
}
