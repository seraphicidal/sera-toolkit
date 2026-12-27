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

export async function getServiceInfo(signal?: AbortSignal): Promise<ServiceInfo> {
  const timeout = createTimeoutSignal(signal, DEFAULT_TIMEOUT_MS);
  try {
    return await call<ServiceInfo>('/api/info', {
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
