import type {
  ApiErrorBody,
  CreateJobRequest,
  ImportRequest,
  Job,
  JobError,
  LegalReportRequest,
  LegalReportResponse,
  MediaInfo,
  ServiceInfo,
} from '@sera/contracts/types';
import { createTimeoutSignal } from './abort';

const DEFAULT_TIMEOUT_MS = 30_000;
const RESOLVE_TIMEOUT_MS = 90_000;
const LEGAL_REPORT_TIMEOUT_MS = 15_000;
const SERVICE_INFO_TTL_MS = 60_000;
const MEDIA_CACHE_MAX_ENTRIES = 20;
const MEDIA_CACHE_MAX_TTL_MS = 120_000;

interface ServiceInfoCacheEntry {
  readonly data: ServiceInfo;
  readonly expiresAt: number;
  readonly fetchRef: typeof fetch;
}

interface ServiceInfoInFlight {
  readonly promise: Promise<ServiceInfo>;
  readonly controller: AbortController;
  readonly fetchRef: typeof fetch;
  waiters: number;
}

interface MediaCacheEntry {
  readonly data: MediaInfo;
  readonly expiresAt: number;
  readonly fetchRef: typeof fetch;
}

interface MediaPrefetchEntry {
  readonly promise: Promise<MediaInfo>;
  readonly controller: AbortController;
  readonly fetchRef: typeof fetch;
}

let serviceInfoCache: ServiceInfoCacheEntry | undefined;
let serviceInfoInFlight: ServiceInfoInFlight | undefined;
const mediaCache = new Map<string, MediaCacheEntry>();
const mediaPrefetchInFlight = new Map<string, MediaPrefetchEntry>();

export function resetServiceInfoCache(): void {
  serviceInfoCache = undefined;
  if (serviceInfoInFlight) {
    serviceInfoInFlight.controller.abort();
    serviceInfoInFlight = undefined;
  }
}

export function seedServiceInfoCache(data: ServiceInfo): void {
  serviceInfoCache = {
    data,
    expiresAt: Date.now() + SERVICE_INFO_TTL_MS,
    fetchRef: globalThis.fetch,
  };
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

export class ApiError extends Error {
  readonly code: JobError['code'];
  readonly hint?: string;
  readonly retryable: boolean;

  constructor(error: JobError) {
    super(error.message);
    this.name = 'ApiError';
    this.code = error.code;
    this.hint = error.hint;
    this.retryable = error.retryable;
  }
}

export function toJobError(caught: unknown, fallbackMessage = 'Something went wrong.'): JobError {
  return caught instanceof ApiError
    ? {
        code: caught.code,
        message: caught.message,
        ...(caught.hint ? { hint: caught.hint } : {}),
        retryable: caught.retryable,
      }
    : { code: 'INTERNAL', message: fallbackMessage, retryable: true };
}

const NETWORK_FAILURE: JobError = {
  code: 'NETWORK_ERROR',
  message: "We couldn't reach the server.",
  hint: 'Check your connection and try again.',
  retryable: true,
};

const TIMEOUT_FAILURE: JobError = {
  code: 'TIMEOUT',
  message: 'The request timed out.',
  hint: 'Please try again in a moment.',
  retryable: true,
};

function isAbortError(caught: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return (
    typeof caught === 'object' &&
    caught !== null &&
    'name' in caught &&
    (caught as { readonly name?: unknown }).name === 'AbortError'
  );
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers,
    });
  } catch (caught) {
    if (isAbortError(caught, init?.signal)) throw caught;
    throw new ApiError(NETWORK_FAILURE);
  }

  if (!response.ok) {
    let body: ApiErrorBody | undefined;
    try {
      body = (await response.json()) as ApiErrorBody;
    } catch (caught) {
      if (isAbortError(caught, init?.signal)) throw caught;
      body = undefined;
    }
    throw new ApiError(
      body?.error ?? {
        code: 'INTERNAL',
        message: 'Something went wrong on our side.',
        retryable: true,
      },
    );
  }

  try {
    return (await response.json()) as T;
  } catch (caught) {
    if (isAbortError(caught, init?.signal)) throw caught;
    throw new ApiError({
      code: 'INTERNAL',
      message: 'Something went wrong on our side.',
      retryable: true,
    });
  }
}

async function callWithTimeout<T>(
  path: string,
  timeoutMs: number,
  init?: Omit<RequestInit, 'signal'>,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = createTimeoutSignal(signal, timeoutMs);
  try {
    return await call<T>(path, {
      ...init,
      signal: timeout.signal,
    });
  } catch (caught) {
    if (timeout.signal.aborted && !signal?.aborted) {
      throw new ApiError(TIMEOUT_FAILURE);
    }
    throw caught;
  } finally {
    timeout.cleanup();
  }
}

function startServiceInfoRequest(currentFetch: typeof fetch): ServiceInfoInFlight {
  const controller = new AbortController();
  const timeout = createTimeoutSignal(controller.signal, DEFAULT_TIMEOUT_MS);
  const promise = (async () => {
    try {
      const data = await call<ServiceInfo>('/api/info', {
        signal: timeout.signal,
      });
      if (serviceInfoInFlight?.controller === controller) {
        serviceInfoCache = {
          data,
          expiresAt: Date.now() + SERVICE_INFO_TTL_MS,
          fetchRef: currentFetch,
        };
      }
      return data;
    } catch (caught) {
      if (timeout.signal.aborted && !controller.signal.aborted) {
        throw new ApiError(TIMEOUT_FAILURE);
      }
      throw caught;
    } finally {
      timeout.cleanup();
      if (serviceInfoInFlight?.controller === controller) {
        serviceInfoInFlight = undefined;
      }
    }
  })();
  void promise.catch(() => undefined);
  return {
    controller,
    fetchRef: currentFetch,
    waiters: 0,
    promise,
  };
}

export function getServiceInfo(signal?: AbortSignal): Promise<ServiceInfo> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  const currentFetch = globalThis.fetch;
  if (serviceInfoCache && serviceInfoCache.fetchRef !== currentFetch) {
    serviceInfoCache = undefined;
  }
  if (serviceInfoInFlight && serviceInfoInFlight.fetchRef !== currentFetch) {
    serviceInfoInFlight.controller.abort();
    serviceInfoInFlight = undefined;
  }

  if (serviceInfoCache && Date.now() < serviceInfoCache.expiresAt) {
    return Promise.resolve(serviceInfoCache.data);
  }

  serviceInfoInFlight ??= startServiceInfoRequest(currentFetch);

  const inFlight = serviceInfoInFlight;
  inFlight.waiters += 1;

  if (!signal) {
    return inFlight.promise.finally(() => {
      inFlight.waiters = Math.max(0, inFlight.waiters - 1);
    });
  }

  return new Promise<ServiceInfo>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      inFlight.waiters = Math.max(0, inFlight.waiters - 1);
      if (inFlight.waiters === 0 && serviceInfoInFlight === inFlight) {
        serviceInfoInFlight = undefined;
        inFlight.controller.abort();
      }
      reject(createAbortError(signal));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    inFlight.promise.then(
      (data) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        inFlight.waiters = Math.max(0, inFlight.waiters - 1);
        resolve(data);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        inFlight.waiters = Math.max(0, inFlight.waiters - 1);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function getCachedMedia(key: string): MediaInfo | undefined {
  const entry = mediaCache.get(key);
  if (!entry) return undefined;
  if (entry.fetchRef !== globalThis.fetch || entry.expiresAt <= Date.now()) {
    mediaCache.delete(key);
    return undefined;
  }
  mediaCache.delete(key);
  mediaCache.set(key, entry);
  return entry.data;
}

function setCachedMedia(key: string, data: MediaInfo, fetchRef: typeof fetch): void {
  const ttlMs = Math.min(Math.max(15_000, data.expiresIn * 500), MEDIA_CACHE_MAX_TTL_MS);
  mediaCache.delete(key);
  mediaCache.set(key, { data, expiresAt: Date.now() + ttlMs, fetchRef });
  while (mediaCache.size > MEDIA_CACHE_MAX_ENTRIES) {
    const oldest = mediaCache.keys().next().value;
    if (oldest === undefined) break;
    mediaCache.delete(oldest);
  }
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export async function resolveMedia(
  url: string,
  signal?: AbortSignal,
  options?: { readonly force?: boolean },
): Promise<MediaInfo> {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
  const key = url.trim();
  const fetchRef = globalThis.fetch;
  if (options?.force) {
    const stale = mediaPrefetchInFlight.get(key);
    if (stale) {
      stale.controller.abort();
      mediaPrefetchInFlight.delete(key);
    }
  } else {
    const cached = getCachedMedia(key);
    if (cached) return cached;
    const inFlight = mediaPrefetchInFlight.get(key);
    if (inFlight?.fetchRef === fetchRef && !inFlight.controller.signal.aborted) {
      try {
        return await awaitWithSignal(inFlight.promise, signal);
      } catch (caught) {
        if (signal?.aborted || !inFlight.controller.signal.aborted) {
          throw caught;
        }
      }
    }
  }
  const data = await callWithTimeout<MediaInfo>(
    '/api/media/info',
    RESOLVE_TIMEOUT_MS,
    {
      method: 'POST',
      body: JSON.stringify({ url }),
    },
    signal,
  );
  setCachedMedia(key, data, fetchRef);
  return data;
}

export function prefetchMedia(url: string): void {
  const key = url.trim();
  const fetchRef = globalThis.fetch;
  if (!key || getCachedMedia(key)) return;
  const existing = mediaPrefetchInFlight.get(key);
  if (existing) {
    if (existing.fetchRef === fetchRef && !existing.controller.signal.aborted) return;
    existing.controller.abort();
    mediaPrefetchInFlight.delete(key);
  }
  const controller = new AbortController();
  const promise = callWithTimeout<MediaInfo>(
    '/api/media/info',
    RESOLVE_TIMEOUT_MS,
    {
      method: 'POST',
      body: JSON.stringify({ url: key }),
    },
    controller.signal,
  )
    .then((data) => {
      if (!controller.signal.aborted) {
        setCachedMedia(key, data, fetchRef);
      }
      return data;
    })
    .finally(() => {
      if (mediaPrefetchInFlight.get(key)?.controller === controller) {
        mediaPrefetchInFlight.delete(key);
      }
    });
  void promise.catch(() => undefined);
  mediaPrefetchInFlight.set(key, { promise, controller, fetchRef });
}

export function importMedia(request: ImportRequest, signal?: AbortSignal): Promise<MediaInfo> {
  return callWithTimeout<MediaInfo>(
    '/api/media/import',
    RESOLVE_TIMEOUT_MS,
    {
      method: 'POST',
      body: JSON.stringify(request),
    },
    signal,
  );
}

export function createJob(request: CreateJobRequest, signal?: AbortSignal): Promise<Job> {
  return callWithTimeout<Job>(
    '/api/jobs',
    DEFAULT_TIMEOUT_MS,
    {
      method: 'POST',
      body: JSON.stringify(request),
    },
    signal,
  );
}

export function getJob(id: string, signal?: AbortSignal): Promise<Job> {
  return call<Job>(`/api/jobs/${encodeURIComponent(id)}`, {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
}

export async function cancelJob(id: string): Promise<void> {
  await fetch(`/api/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    keepalive: true,
  }).catch(() => undefined);
}

export function submitLegalReport(
  request: LegalReportRequest,
  signal?: AbortSignal,
): Promise<LegalReportResponse> {
  return callWithTimeout<LegalReportResponse>(
    '/api/legal/report',
    LEGAL_REPORT_TIMEOUT_MS,
    {
      method: 'POST',
      body: JSON.stringify(request),
    },
    signal,
  );
}
