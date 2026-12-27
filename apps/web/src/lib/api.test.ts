import { afterEach, describe, expect, it, vi } from 'vitest';
import { createJob, getJob, getServiceInfo, resetServiceInfoCache, type ApiError } from './api';

describe('web api client', () => {
  afterEach(() => {
    resetServiceInfoCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('omits content-type on GET requests and URI-encodes job ids', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'job/1',
          state: 'queued',
          step: 'Waiting',
          progress: { percent: 0 },
          createdAt: '',
          updatedAt: '',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await getJob('job/1?bad=1');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/jobs/job%2F1%3Fbad%3D1');
    const headers = init.headers as Headers;
    expect(headers.has('content-type')).toBe(false);
  });

  it('wraps invalid JSON on 200 OK into ApiError INTERNAL', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not-json', { status: 200 })));

    await expect(getJob('id1')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'INTERNAL',
      retryable: true,
    } satisfies Partial<ApiError>);
  });

  it('re-throws AbortError instead of converting it to NETWORK_ERROR', async () => {
    const controller = new AbortController();
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abortErr));
    controller.abort();

    await expect(getJob('id1', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('passes AbortSignal to createJob and fetches /api/info in getServiceInfo', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'job1',
            state: 'queued',
            step: 'Queued',
            progress: { percent: 0 },
            provider: 'generic',
            createdAt: '',
            updatedAt: '',
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            name: 'SERA.toolkit',
            version: '1.8.0',
            providers: [],
            limits: {
              maxFilesizeBytes: 1024,
              maxDurationSeconds: 3600,
              maxItemsPerJob: 50,
              retentionSeconds: 1800,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    await createJob({ infoId: 'info1', optionIds: ['opt1'] }, controller.signal);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);

    const info = await getServiceInfo(controller.signal);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/info');
    expect(info.limits.maxItemsPerJob).toBe(50);
  });

  it('propagates parent abort to createJob without converting it into TIMEOUT', async () => {
    let seenSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    const pending = createJob({ infoId: 'info1', optionIds: ['opt1'] }, controller.signal);
    controller.abort();

    expect(seenSignal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('converts request timeouts in createJob and getServiceInfo into ApiError TIMEOUT', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () =>
            reject(
              init.signal?.reason instanceof Error
                ? init.signal.reason
                : Object.assign(new Error('Aborted'), { name: 'AbortError' }),
            ),
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const jobPromise = createJob({ infoId: 'info1', optionIds: ['opt1'] });
    const infoPromise = getServiceInfo();
    const jobExpectation = expect(jobPromise).rejects.toMatchObject({
      name: 'ApiError',
      code: 'TIMEOUT',
      retryable: true,
    } satisfies Partial<ApiError>);
    const infoExpectation = expect(infoPromise).rejects.toMatchObject({
      name: 'ApiError',
      code: 'TIMEOUT',
      retryable: true,
    } satisfies Partial<ApiError>);

    await vi.advanceTimersByTimeAsync(30_000);
    await jobExpectation;
    await infoExpectation;
  });

  it('caches getServiceInfo for 60s and coalesces concurrent in-flight requests', async () => {
    vi.useFakeTimers();
    let resolveResponse!: (value: Response) => void;
    const makePayload = (maxItems: number) =>
      new Response(
        JSON.stringify({
          name: 'SERA.toolkit',
          version: '2.0.0',
          providers: [],
          limits: {
            maxFilesizeBytes: 1024,
            maxDurationSeconds: 3600,
            maxItemsPerJob: maxItems,
            retentionSeconds: 1800,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveResponse = resolve;
          }),
      )
      .mockResolvedValueOnce(makePayload(75));
    vi.stubGlobal('fetch', fetchMock);

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const first = getServiceInfo(controllerA.signal);
    const second = getServiceInfo(controllerB.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    controllerA.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    resolveResponse(makePayload(40));
    const resultB = await second;
    expect(resultB.limits.maxItemsPerJob).toBe(40);

    const cached = await getServiceInfo();
    expect(cached.limits.maxItemsPerJob).toBe(40);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    const refreshed = await getServiceInfo();
    expect(refreshed.limits.maxItemsPerJob).toBe(75);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
