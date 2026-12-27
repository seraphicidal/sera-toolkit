import type {
  ApiErrorBody,
  CreateJobRequest,
  ImportRequest,
  Job,
  JobError,
  MediaInfo,
  ServiceInfo,
} from '@sera/contracts/types';
import { createTimeoutSignal } from './abort';

const DEFAULT_TIMEOUT_MS = 30_000;
const SERVICE_INFO_TTL_MS = 60_000;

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

let serviceInfoCache: ServiceInfoCacheEntry | undefined;
let serviceInfoInFlight: ServiceInfoInFlight | undefined;

export function resetServiceInfoCache(): void {
  serviceInfoCache = undefined;
  if (serviceInfoInFlight) {
    serviceInfoInFlight.controller.abort();
    serviceInfoInFlight = undefined;
  }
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

export function resolveMedia(url: string, signal?: AbortSignal): Promise<MediaInfo> {
  return call<MediaInfo>('/api/media/info', {
    method: 'POST',
    body: JSON.stringify({ url }),
    ...(signal ? { signal } : {}),
  });
}

export function importMedia(request: ImportRequest, signal?: AbortSignal): Promise<MediaInfo> {
  return call<MediaInfo>('/api/media/import', {
    method: 'POST',
    body: JSON.stringify(request),
    ...(signal ? { signal } : {}),
  });
}

export async function createJob(request: CreateJobRequest, signal?: AbortSignal): Promise<Job> {
  const timeout = createTimeoutSignal(signal, DEFAULT_TIMEOUT_MS);
  try {
    return await call<Job>('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(request),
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
