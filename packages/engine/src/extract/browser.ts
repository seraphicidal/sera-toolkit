import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SeraError, seraError } from '../errors.js';
import { validateProviderUrl } from '../security/url.js';
import {
  acquireWarmBrowserSession,
  buildChromiumArgs,
  closeWarmBrowserPool,
  findBrowserExecutable,
  KILL_GRACE_MS,
  launchChromiumSession,
  validateProxyUrl,
  waitForDevToolsWsUrl,
} from './browser-cdp.js';
import {
  asNumber,
  asString,
  BEACON_PATH_RE,
  BLOCKED_ASSET_PATTERNS,
  clampInt,
  classifyMediaCandidate,
  DOM_INSPECT_SCRIPT,
  DRM_OBSERVER_SCRIPT,
  extractRequestHeaders,
  isAdOrTrackerHost,
  isBlockedEmbedHost,
  isDrmLicenseRequest,
  isRecord,
  lookupResponseHeader,
  MAX_RETURNED_EMBEDS,
  mergeCandidate,
  parseDomSnapshot,
  parseResponseLength,
  rankCandidates,
  SAFE_PLAY_TRIGGER_SCRIPT,
  sanitizeHeaderValue,
  sanitizeUrlHeader,
  SEGMENT_PATH_RE,
} from './browser-classify.js';
import type {
  BrowserMediaFormat,
  BrowserRequestHeaders,
  BrowserSession,
  BrowserSniffedEmbed,
  BrowserSniffOptions,
  BrowserSniffResult,
  CandidateRecord,
  DomSnapshot,
  TrackedRequest,
  UrlPolicy,
} from './browser-types.js';

export type {
  BrowserLauncher,
  BrowserLaunchRequest,
  BrowserMediaFormat,
  BrowserRequestHeaders,
  BrowserSession,
  BrowserSniffedEmbed,
  BrowserSniffedMedia,
  BrowserSniffOptions,
  BrowserSniffResult,
  BuildChromiumArgsOptions,
  CdpClient,
  FindBrowserOptions,
} from './browser-types.js';

export {
  buildChromiumArgs,
  closeWarmBrowserPool,
  findBrowserExecutable,
  launchChromiumSession,
  waitForDevToolsWsUrl,
};

interface SemaphoreWaiter {
  readonly limit: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface AbortableSleep {
  readonly promise: Promise<void>;
  readonly cancel: () => void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONCURRENT = 2;
const MAX_CONCURRENT_CAP = 8;
const MAX_TRACKED_REQUESTS = 2_000;
const MEDIA_FOUND_GRACE_MS = 350;

class BrowserSemaphore {
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  acquire(limit: number, timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(seraError('CANCELLED'));
    }
    const effectiveLimit = clampInt(limit, 1, MAX_CONCURRENT_CAP);
    if (this.active < effectiveLimit) {
      this.active += 1;
      return Promise.resolve(() => this.release());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.remove(waiter);
        waiter.cleanup();
        reject(seraError('TIMEOUT', { detail: 'browser: concurrency slot timed out' }));
      }, timeoutMs);
      timer.unref();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.remove(waiter);
        waiter.cleanup();
        reject(seraError('CANCELLED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const waiter: SemaphoreWaiter = {
        limit: effectiveLimit,
        resolve: () => {
          if (settled) return;
          settled = true;
          waiter.cleanup();
          resolve(() => this.release());
        },
        reject: (error: Error) => {
          if (settled) return;
          settled = true;
          waiter.cleanup();
          reject(error);
        },
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      this.queue.push(waiter);
    });
  }

  private remove(waiter: SemaphoreWaiter): void {
    const index = this.queue.indexOf(waiter);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    for (let i = 0; i < this.queue.length; i += 1) {
      const waiter = this.queue[i];
      if (!waiter) continue;
      if (this.active < waiter.limit) {
        this.queue.splice(i, 1);
        this.active += 1;
        waiter.resolve();
        return;
      }
    }
  }
}

const browserSemaphore = new BrowserSemaphore();

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  if (signal?.aborted) {
    void promise.catch(() => undefined);
    throw seraError('CANCELLED');
  }
  const safePromise = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const sleep = sleepAbortable(ms, signal);
  const timerPromise = sleep.promise.then(() => ({ timedOut: true as const }));
  try {
    const outcome = await Promise.race([
      safePromise.then((res) => ({ timedOut: false as const, res })),
      timerPromise,
    ]);
    if (outcome.timedOut) {
      return { timedOut: true };
    }
    if (!outcome.res.ok) {
      throw outcome.res.error;
    }
    return { timedOut: false, value: outcome.res.value };
  } finally {
    sleep.cancel();
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): AbortableSleep {
  if (signal?.aborted) {
    const promise = Promise.reject(seraError('CANCELLED'));
    return {
      promise,
      cancel: () => {
        void promise.catch(() => undefined);
      },
    };
  }
  if (ms <= 0) {
    return { promise: Promise.resolve(), cancel: () => undefined };
  }
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let resolveSleep: (() => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolveSleep = resolve;
    onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      reject(seraError('CANCELLED'));
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const cancel = () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    resolveSleep?.();
  };
  return { promise, cancel };
}

async function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  const sleep = sleepAbortable(ms, signal);
  try {
    await sleep.promise;
  } finally {
    sleep.cancel();
  }
}

function tryParseHttpUrl(rawUrl: string): URL | undefined {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function openBrowserSession(
  executablePath: string,
  proxyUrl: string,
  options: BrowserSniffOptions,
  timeoutMs: number,
  remainingMs: () => number,
): Promise<{ readonly session: BrowserSession; readonly userDataDir?: string }> {
  const launchAbort = new AbortController();
  const onOuterLaunchAbort = () => launchAbort.abort();
  if (options.signal?.aborted) {
    launchAbort.abort();
  } else {
    options.signal?.addEventListener('abort', onOuterLaunchAbort, { once: true });
  }

  let userDataDir: string | undefined;
  let launchPromise: Promise<BrowserSession> | undefined;
  try {
    if (options.launcher) {
      userDataDir = await mkdtemp(join(tmpdir(), 'sera-browser-'));
      const args = buildChromiumArgs({
        proxyUrl,
        userDataDir,
        ...(options.noSandbox !== undefined ? { noSandbox: options.noSandbox } : {}),
      });
      launchPromise = options.launcher({
        executablePath,
        args,
        userDataDir,
        timeoutMs: remainingMs(),
        signal: launchAbort.signal,
      });
    } else {
      launchPromise = acquireWarmBrowserSession({
        executablePath,
        proxyUrl,
        ...(options.noSandbox !== undefined ? { noSandbox: options.noSandbox } : {}),
        timeoutMs: remainingMs(),
        signal: launchAbort.signal,
      });
    }

    const launchOutcome = await raceWithTimeout(launchPromise, remainingMs(), options.signal);
    if (launchOutcome.timedOut) {
      launchAbort.abort();
      const cleanup = launchPromise.then(
        (lateSession) => lateSession.close().catch(() => undefined),
        () => undefined,
      );
      await raceWithTimeout(cleanup, KILL_GRACE_MS + 1_000).catch(() => undefined);
      throw seraError('TIMEOUT', { detail: `browser: launch exceeded ${timeoutMs}ms` });
    }
    return {
      session: launchOutcome.value,
      ...(userDataDir ? { userDataDir } : {}),
    };
  } catch (error) {
    launchAbort.abort();
    if (launchPromise) {
      const cleanup = launchPromise.then(
        (lateSession) => lateSession.close().catch(() => undefined),
        () => undefined,
      );
      await raceWithTimeout(cleanup, KILL_GRACE_MS + 1_000).catch(() => undefined);
    }
    if (userDataDir) {
      await rm(userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onOuterLaunchAbort);
  }
}

function collectDomMediaAndEmbeds(
  dom: DomSnapshot,
  validatedTarget: string,
  urlPolicy: UrlPolicy,
  candidates: Map<string, CandidateRecord>,
  nextOrder: () => number,
): readonly BrowserSniffedEmbed[] {
  const safePageReferer = sanitizeUrlHeader(dom.pageUrl ?? validatedTarget, urlPolicy, false);
  const safePageOrigin = sanitizeUrlHeader(dom.pageUrl ?? validatedTarget, urlPolicy, true);
  const safeDomUa = sanitizeHeaderValue(dom.userAgent, 512);
  const domHeaders: BrowserRequestHeaders | undefined =
    safePageReferer || safePageOrigin || safeDomUa
      ? {
          ...(safePageReferer ? { referer: safePageReferer } : {}),
          ...(safePageOrigin ? { origin: safePageOrigin } : {}),
          ...(safeDomUa ? { userAgent: safeDomUa } : {}),
        }
      : undefined;

  for (const domMedia of dom.media) {
    const safeUrl = validateProviderUrl(domMedia.url, urlPolicy);
    if (!safeUrl) continue;
    const parsed = tryParseHttpUrl(safeUrl);
    if (!parsed) continue;
    const classified =
      classifyMediaCandidate(parsed, domMedia.mimeType, undefined, undefined) ??
      (isAdOrTrackerHost(parsed.hostname) ||
      SEGMENT_PATH_RE.test(parsed.pathname) ||
      BEACON_PATH_RE.test(parsed.pathname)
        ? undefined
        : {
            kind: domMedia.kind,
            format: (domMedia.kind === 'audio' ? 'audio' : 'progressive') as BrowserMediaFormat,
          });
    if (!classified) continue;

    mergeCandidate(
      candidates,
      {
        url: safeUrl,
        kind: classified.kind,
        format: classified.format,
        ...(domMedia.mimeType ? { mimeType: domMedia.mimeType.toLowerCase() } : {}),
        ...(domMedia.width ? { width: domMedia.width } : {}),
        ...(domMedia.height ? { height: domMedia.height } : {}),
        ...(domHeaders ? { headers: domHeaders } : {}),
        source: 'dom',
      },
      nextOrder,
    );
  }

  const validEmbeds: BrowserSniffedEmbed[] = [];
  const seenEmbeds = new Set<string>([validatedTarget]);
  if (dom.pageUrl) seenEmbeds.add(dom.pageUrl);
  for (const rawEmbed of dom.embeds) {
    const safeEmbed = validateProviderUrl(rawEmbed, urlPolicy);
    if (!safeEmbed || seenEmbeds.has(safeEmbed)) continue;
    const parsedEmbed = tryParseHttpUrl(safeEmbed);
    if (!parsedEmbed || isBlockedEmbedHost(parsedEmbed.hostname)) continue;
    seenEmbeds.add(safeEmbed);
    validEmbeds.push({ url: safeEmbed, source: 'iframe' });
    if (validEmbeds.length >= MAX_RETURNED_EMBEDS) break;
  }
  return validEmbeds;
}

export async function sniffPageMedia(
  url: URL,
  options: BrowserSniffOptions,
): Promise<BrowserSniffResult> {
  if (options.signal?.aborted) {
    throw seraError('CANCELLED');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw seraError('BLOCKED_ADDRESS', { detail: `browser: protocol ${url.protocol}` });
  }

  const urlPolicy: UrlPolicy = {
    ...(options.allowPrivateAddresses !== undefined
      ? { allowPrivateAddresses: options.allowPrivateAddresses }
      : {}),
    ...(options.allowUrl ? { allowUrl: options.allowUrl } : {}),
  };

  const validatedTarget = validateProviderUrl(url.toString(), urlPolicy);
  if (!validatedTarget) {
    throw seraError('BLOCKED_ADDRESS', { detail: `browser: blocked target ${url.hostname}` });
  }

  const validatedProxy = validateProxyUrl(options.proxyUrl);

  if (options.enabled === false) {
    return {
      drmProtected: false,
      media: [],
      embeds: [],
      unavailableReason: 'disabled',
    };
  }

  let executablePath: string;
  if (!options.launcher) {
    const found = findBrowserExecutable(options.executablePath);
    if (!found) {
      return {
        drmProtected: false,
        media: [],
        embeds: [],
        unavailableReason: 'no-binary',
      };
    }
    executablePath = found;
  } else {
    executablePath = options.executablePath ?? 'mock-browser';
  }

  const timeoutMs = clampInt(
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const settleMs = clampInt(
    options.settleMs ?? Math.min(3_500, Math.floor(timeoutMs * 0.35)),
    20,
    Math.max(20, timeoutMs - 50),
  );
  const maxConcurrent = clampInt(
    options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    1,
    MAX_CONCURRENT_CAP,
  );
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  const releaseSlot = await browserSemaphore.acquire(maxConcurrent, timeoutMs, options.signal);
  let userDataDir: string | undefined;
  let session: BrowserSession | undefined;

  const onAbortKill = () => {
    if (session) {
      void session.close().catch(() => undefined);
    }
  };
  options.signal?.addEventListener('abort', onAbortKill, { once: true });

  try {
    if (options.signal?.aborted) throw seraError('CANCELLED');
    if (remainingMs() <= 0) {
      throw seraError('TIMEOUT', { detail: `browser: exceeded ${timeoutMs}ms` });
    }

    const opened = await openBrowserSession(
      executablePath,
      validatedProxy.normalized,
      options,
      timeoutMs,
      remainingMs,
    );
    session = opened.session;
    userDataDir = opened.userDataDir;

    if (options.signal?.aborted) throw seraError('CANCELLED');

    const { cdp } = session;
    const trackedRequests = new Map<string, TrackedRequest>();
    const requestToCandidateUrl = new Map<string, string>();
    const candidates = new Map<string, CandidateRecord>();
    const requestKey = (requestId: string, sessionId?: string): string =>
      `${sessionId ?? cdp.pageSessionId ?? ''}:${requestId}`;
    let order = 0;
    const nextOrder = () => {
      order += 1;
      return order;
    };

    let drmDetected = false;
    let loadFired = false;
    let domLoaded = false;
    let resolveLoadWaiter: (() => void) | undefined;
    let resolveMediaWaiter: (() => void) | undefined;

    const notifyMedia = () => {
      if (resolveMediaWaiter) {
        const fn = resolveMediaWaiter;
        resolveMediaWaiter = undefined;
        fn();
      }
    };

    const hasHighConfidenceMedia = () => {
      for (const candidate of candidates.values()) {
        if (
          candidate.format === 'hls' ||
          candidate.format === 'dash' ||
          candidate.format === 'progressive'
        ) {
          return true;
        }
      }
      return false;
    };

    const onRequestWillBeSent = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      const req = isRecord(params.request) ? params.request : undefined;
      const reqUrl = req ? asString(req.url) : undefined;
      if (!requestId || !reqUrl) return;

      const key = requestKey(requestId, sessionId);
      const method = asString(req?.method) ?? 'GET';
      const resourceType = asString(params.type);
      const headers = extractRequestHeaders(req?.headers, urlPolicy);

      if (trackedRequests.size >= MAX_TRACKED_REQUESTS) {
        const oldest = trackedRequests.keys().next().value;
        if (oldest !== undefined) trackedRequests.delete(oldest);
      }

      const previous = trackedRequests.get(key);
      trackedRequests.set(key, {
        url: reqUrl,
        method,
        ...(resourceType ? { resourceType } : {}),
        ...(headers ? { headers } : previous?.headers ? { headers: previous.headers } : {}),
      });

      const parsed = tryParseHttpUrl(reqUrl);
      if (parsed) {
        const contentType = lookupResponseHeader(req?.headers, 'content-type');
        if (isDrmLicenseRequest(parsed, method, contentType, resourceType)) {
          drmDetected = true;
        }
      }
    };

    const onRequestWillBeSentExtraInfo = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      if (!requestId) return;
      const extraHeaders = extractRequestHeaders(params.headers, urlPolicy);
      if (!extraHeaders) return;
      const key = requestKey(requestId, sessionId);
      const tracked = trackedRequests.get(key);
      if (tracked) {
        tracked.headers = {
          ...(tracked.headers ?? {}),
          ...extraHeaders,
        };
      }
      const candidateUrl = requestToCandidateUrl.get(key);
      if (candidateUrl) {
        const candidate = candidates.get(candidateUrl);
        if (candidate) {
          candidate.headers = {
            ...(candidate.headers ?? {}),
            ...extraHeaders,
          };
        }
      }
    };

    const onResponseReceived = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      const response = isRecord(params.response) ? params.response : undefined;
      const resUrl = response ? asString(response.url) : undefined;
      if (!resUrl) return;

      const key = requestId ? requestKey(requestId, sessionId) : undefined;
      const status = asNumber(response?.status);
      const tracked = key ? trackedRequests.get(key) : undefined;
      const responseType = asString(params.type) ?? tracked?.resourceType;
      const headerContentType = lookupResponseHeader(response?.headers, 'content-type');
      const mimeType = headerContentType ?? asString(response?.mimeType);

      const parsedRaw = tryParseHttpUrl(resUrl);
      if (parsedRaw && isDrmLicenseRequest(parsedRaw, tracked?.method, mimeType, responseType)) {
        drmDetected = true;
      }

      if (status !== undefined && (status < 200 || status >= 300)) return;

      const safeUrl = validateProviderUrl(resUrl, urlPolicy);
      if (!safeUrl) return;

      const parsed = tryParseHttpUrl(safeUrl);
      if (!parsed) return;

      const contentLength = parseResponseLength(response?.headers, status ?? 200);
      const classification = classifyMediaCandidate(parsed, mimeType, contentLength, status);
      if (!classification) return;

      const cleanMime = mimeType ? mimeType.split(';')[0]?.trim().toLowerCase() : undefined;
      mergeCandidate(
        candidates,
        {
          url: safeUrl,
          kind: classification.kind,
          format: classification.format,
          ...(cleanMime ? { mimeType: cleanMime } : {}),
          ...(contentLength !== undefined ? { contentLength } : {}),
          ...(tracked?.headers ? { headers: tracked.headers } : {}),
          source: 'network',
        },
        nextOrder,
      );
      if (key) requestToCandidateUrl.set(key, safeUrl);
      if (hasHighConfidenceMedia()) notifyMedia();
    };

    const onLoadingFinished = (params: Record<string, unknown>, sessionId?: string) => {
      const requestId = asString(params.requestId);
      const encodedDataLength = asNumber(params.encodedDataLength);
      if (!requestId || encodedDataLength === undefined || encodedDataLength <= 0) return;
      const candidateUrl = requestToCandidateUrl.get(requestKey(requestId, sessionId));
      if (!candidateUrl) return;
      const candidate = candidates.get(candidateUrl);
      if (!candidate) return;
      if (candidate.contentLength === undefined || encodedDataLength > candidate.contentLength) {
        candidate.contentLength = Math.round(encodedDataLength);
      }
    };

    const onBindingCalled = (params: Record<string, unknown>) => {
      if (asString(params.name) === '__seraReportDrm') {
        drmDetected = true;
      }
    };

    const onLoadEvent = (_params: Record<string, unknown>, sessionId?: string) => {
      if (cdp.pageSessionId && sessionId !== cdp.pageSessionId) return;
      loadFired = true;
      if (resolveLoadWaiter) {
        const fn = resolveLoadWaiter;
        resolveLoadWaiter = undefined;
        fn();
      }
    };

    const onDomContentEvent = (_params: Record<string, unknown>, sessionId?: string) => {
      if (cdp.pageSessionId && sessionId !== cdp.pageSessionId) return;
      domLoaded = true;
    };

    cdp.on('Network.requestWillBeSent', onRequestWillBeSent);
    cdp.on('Network.requestWillBeSentExtraInfo', onRequestWillBeSentExtraInfo);
    cdp.on('Network.responseReceived', onResponseReceived);
    cdp.on('Network.loadingFinished', onLoadingFinished);
    cdp.on('Runtime.bindingCalled', onBindingCalled);
    cdp.on('Page.loadEventFired', onLoadEvent);
    cdp.on('Page.domContentEventFired', onDomContentEvent);

    try {
      await Promise.all([
        cdp.send('Page.enable'),
        cdp.send('Network.enable', {
          maxTotalBufferSize: 1_048_576,
          maxResourceBufferSize: 524_288,
        }),
        cdp.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => undefined),
        cdp.send('Network.setBlockedURLs', { urls: BLOCKED_ASSET_PATTERNS }).catch(() => undefined),
        cdp.send('Runtime.addBinding', { name: '__seraReportDrm' }).catch(() => undefined),
        cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: DRM_OBSERVER_SCRIPT }),
      ]);

      const navBudget = Math.max(
        50,
        Math.min(remainingMs(), remainingMs() - Math.min(settleMs, Math.floor(timeoutMs * 0.25))),
      );
      const navOutcome = await raceWithTimeout(
        cdp.send('Page.navigate', { url: validatedTarget }),
        navBudget,
        options.signal,
      );
      const navTimedOut = navOutcome.timedOut;
      const navResult = navOutcome.timedOut ? {} : navOutcome.value;

      if (options.signal?.aborted) throw seraError('CANCELLED');

      const navError = asString(navResult.errorText);
      if (navTimedOut && !domLoaded && !loadFired && candidates.size === 0 && !drmDetected) {
        throw seraError('TIMEOUT', { detail: `browser: navigation exceeded ${timeoutMs}ms` });
      }

      if (!navError && !loadFired && remainingMs() > 300) {
        const loadCap = hasHighConfidenceMedia()
          ? Math.min(1_200, Math.max(400, Math.floor(timeoutMs * 0.4)))
          : Math.max(400, Math.floor(timeoutMs * 0.4));
        const loadWaitMs = Math.min(remainingMs() - 250, loadCap);
        if (loadWaitMs > 0) {
          const sleep = sleepAbortable(loadWaitMs, options.signal);
          try {
            await Promise.race([
              new Promise<void>((resolve) => {
                resolveLoadWaiter = resolve;
              }),
              sleep.promise,
            ]);
          } finally {
            resolveLoadWaiter = undefined;
            sleep.cancel();
          }
        }
      }

      if (options.signal?.aborted) throw seraError('CANCELLED');

      if (!navError && remainingMs() > 200) {
        if (hasHighConfidenceMedia()) {
          await delayAbortable(
            Math.min(MEDIA_FOUND_GRACE_MS, settleMs, remainingMs()),
            options.signal,
          );
        } else {
          const initialWait = Math.min(Math.floor(settleMs * 0.35), remainingMs());
          if (initialWait > 0) {
            const sleep = sleepAbortable(initialWait, options.signal);
            try {
              await Promise.race([
                new Promise<void>((resolve) => {
                  resolveMediaWaiter = resolve;
                }),
                sleep.promise,
              ]);
            } finally {
              resolveMediaWaiter = undefined;
              sleep.cancel();
            }
          }

          if (!hasHighConfidenceMedia() && !drmDetected && remainingMs() > 300) {
            await cdp
              .send('Runtime.evaluate', {
                expression: SAFE_PLAY_TRIGGER_SCRIPT,
                returnByValue: true,
              })
              .catch(() => undefined);

            const restWait = Math.min(Math.ceil(settleMs * 0.65), remainingMs());
            if (restWait > 0) {
              const sleep = sleepAbortable(restWait, options.signal);
              try {
                await Promise.race([
                  new Promise<void>((resolve) => {
                    resolveMediaWaiter = resolve;
                  }),
                  sleep.promise,
                ]);
              } finally {
                resolveMediaWaiter = undefined;
                sleep.cancel();
              }
            }
          }

          if (hasHighConfidenceMedia() && remainingMs() > 50) {
            await delayAbortable(Math.min(MEDIA_FOUND_GRACE_MS, remainingMs()), options.signal);
          }
        }
      }

      if (options.signal?.aborted) throw seraError('CANCELLED');

      let dom: DomSnapshot = { drmObserved: false, media: [], embeds: [] };
      const evalTimeout = Math.min(2_000, Math.max(300, remainingMs()));
      try {
        const evalOutcome = await raceWithTimeout(
          cdp.send('Runtime.evaluate', {
            expression: DOM_INSPECT_SCRIPT,
            returnByValue: true,
          }),
          evalTimeout,
          options.signal,
        );
        if (!evalOutcome.timedOut && isRecord(evalOutcome.value.result)) {
          dom = parseDomSnapshot(evalOutcome.value.result.value);
        }
      } catch (error) {
        if (error instanceof SeraError && error.code === 'CANCELLED') throw error;
      }

      if (dom.drmObserved) drmDetected = true;

      const validEmbeds = collectDomMediaAndEmbeds(
        dom,
        validatedTarget,
        urlPolicy,
        candidates,
        nextOrder,
      );
      const safeThumbnail = dom.thumbnail
        ? validateProviderUrl(dom.thumbnail, urlPolicy)
        : undefined;
      const rankedMedia = rankCandidates(candidates.values());

      return {
        ...(dom.title ? { title: dom.title } : {}),
        ...(safeThumbnail ? { thumbnail: safeThumbnail } : {}),
        drmProtected: drmDetected,
        media: rankedMedia,
        embeds: validEmbeds,
      };
    } finally {
      cdp.off('Network.requestWillBeSent', onRequestWillBeSent);
      cdp.off('Network.requestWillBeSentExtraInfo', onRequestWillBeSentExtraInfo);
      cdp.off('Network.responseReceived', onResponseReceived);
      cdp.off('Network.loadingFinished', onLoadingFinished);
      cdp.off('Runtime.bindingCalled', onBindingCalled);
      cdp.off('Page.loadEventFired', onLoadEvent);
      cdp.off('Page.domContentEventFired', onDomContentEvent);
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbortKill);
    if (session) {
      await session.close().catch(() => undefined);
    }
    if (userDataDir) {
      await rm(userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined);
    }
    releaseSlot();
  }
}
