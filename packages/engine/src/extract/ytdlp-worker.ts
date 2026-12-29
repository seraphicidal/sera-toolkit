import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { openSync, readSync, closeSync, existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { SeraError, seraError } from '../errors.js';
import type { YtdlpInfo } from './ytdlp-types.js';

interface WorkerResponse {
  readonly id?: number;
  readonly ready?: boolean;
  readonly ok?: boolean;
  readonly info?: YtdlpInfo;
  readonly code?: number;
  readonly stderr?: string;
}

interface ExecuteWorkerOptions {
  readonly args: readonly string[];
  readonly url: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

const MAX_POOL_SIZE = 3;
const MAX_REQUESTS_PER_WORKER = 100;
const IDLE_TTL_MS = 180_000;
const STARTUP_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 18 * 1024 * 1024;

const PYTHON_WORKER_SCRIPT = [
  'import io, json, os, sys',
  'zip_path = sys.argv[1]',
  'if zip_path and zip_path not in sys.path:',
  '    sys.path.insert(0, zip_path)',
  'import yt_dlp',
  'real_stdout = sys.stdout',
  'def emit(obj):',
  '    real_stdout.write(json.dumps(obj, separators=(",", ":"), ensure_ascii=False) + "\\n")',
  '    real_stdout.flush()',
  'class CaptureLogger:',
  '    def __init__(self):',
  '        self.lines = []',
  '    def debug(self, msg):',
  '        pass',
  '    def info(self, msg):',
  '        pass',
  '    def warning(self, msg):',
  '        pass',
  '    def error(self, msg):',
  '        self.lines.append(str(msg))',
  'emit({"ready": True})',
  'for raw in sys.stdin:',
  '    line = raw.strip()',
  '    if not line:',
  '        continue',
  '    try:',
  '        req = json.loads(line)',
  '    except Exception as exc:',
  '        emit({"id": 0, "ok": False, "code": 1, "stderr": "ERROR: " + str(exc)})',
  '        continue',
  '    req_id = req.get("id", 0)',
  '    args = req.get("args") or []',
  '    url = req.get("url") or ""',
  '    env_overrides = req.get("env") or {}',
  '    saved_env = {}',
  '    for key in ("NO_PROXY", "no_proxy", "XDG_CACHE_HOME"):',
  '        saved_env[key] = os.environ.get(key)',
  '        if key in env_overrides and env_overrides[key] is not None:',
  '            os.environ[key] = str(env_overrides[key])',
  '        elif key in env_overrides:',
  '            os.environ.pop(key, None)',
  '    logger = CaptureLogger()',
  '    sink = io.StringIO()',
  '    sys.stdout = sink',
  '    try:',
  '        parsed = yt_dlp.parse_options(args)',
  '        ydl_opts = dict(parsed.ydl_opts)',
  '        ydl_opts["quiet"] = True',
  '        ydl_opts["no_warnings"] = True',
  '        ydl_opts["simulate"] = True',
  '        ydl_opts["skip_download"] = True',
  '        ydl_opts["logger"] = logger',
  '        with yt_dlp.YoutubeDL(ydl_opts) as ydl:',
  '            raw_info = ydl.extract_info(url, download=False)',
  '            info = ydl.sanitize_info(raw_info)',
  '        sys.stdout = real_stdout',
  '        emit({"id": req_id, "ok": True, "info": info})',
  '    except BaseException as exc:',
  '        sys.stdout = real_stdout',
  '        if isinstance(exc, SystemExit):',
  '            code = exc.code if isinstance(exc.code, int) and exc.code != 0 else 1',
  '        else:',
  '            code = 1',
  '        stderr_parts = list(logger.lines)',
  '        msg = str(exc).strip()',
  '        if msg and (not stderr_parts or msg not in stderr_parts[-1]):',
  '            stderr_parts.append("ERROR: " + msg)',
  '        emit({"id": req_id, "ok": False, "code": code, "stderr": "\\n".join(stderr_parts)})',
  '    finally:',
  '        sys.stdout = real_stdout',
  '        for key, prev in saved_env.items():',
  '            if prev is None:',
  '                os.environ.pop(key, None)',
  '            else:',
  '                os.environ[key] = prev',
].join('\n');

const zipappResolutionCache = new Map<string, string | null>();
const unsupportedZipapps = new Set<string>();
let cachedPythonBinary: string | null | undefined;

function isWindowsStoreStub(filePath: string): boolean {
  return process.platform === 'win32' && /\\microsoft\\windowsapps\\/i.test(filePath);
}

function resolveExecutablePath(binary: string, skipWindowsStubs = false): string | undefined {
  if (!binary) return undefined;
  if (isAbsolute(binary) || binary.includes('/') || binary.includes('\\')) {
    if (skipWindowsStubs && isWindowsStoreStub(binary)) return undefined;
    return existsSync(binary) ? binary : undefined;
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    if (skipWindowsStubs && isWindowsStoreStub(candidate)) continue;
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function isPythonZipappFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(1024);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 4) return false;
    const slice = header.subarray(0, bytesRead);
    const hasZipMagic = slice.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04])) !== -1;
    if (!hasZipMagic) return false;
    if (slice[0] === 0x50 && slice[1] === 0x4b && slice[2] === 0x03 && slice[3] === 0x04) {
      return true;
    }
    const firstLineEnd = slice.indexOf(0x0a);
    const shebang = slice
      .subarray(0, firstLineEnd >= 0 ? firstLineEnd : Math.min(bytesRead, 128))
      .toString('utf8')
      .toLowerCase();
    return shebang.startsWith('#!') && shebang.includes('python');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
}

function resolveZipappPath(binary: string): string | undefined {
  if (zipappResolutionCache.has(binary)) {
    return zipappResolutionCache.get(binary) ?? undefined;
  }
  const resolved = resolveExecutablePath(binary);
  let matched: string | null = null;
  if (resolved) {
    if (isPythonZipappFile(resolved)) {
      matched = resolved;
    } else {
      const sibling = join(dirname(resolved), 'yt-dlp.pyz');
      if (existsSync(sibling) && isPythonZipappFile(sibling)) {
        matched = sibling;
      }
    }
  }
  zipappResolutionCache.set(binary, matched);
  return matched ?? undefined;
}

function pickPythonBinary(): string | undefined {
  if (cachedPythonBinary !== undefined) return cachedPythonBinary ?? undefined;
  const candidates =
    process.platform === 'win32'
      ? ['python.exe', 'python3.exe', 'python', 'python3']
      : ['python3', 'python'];
  for (const name of candidates) {
    const resolved = resolveExecutablePath(name, true);
    if (resolved) {
      cachedPythonBinary = resolved;
      return resolved;
    }
  }
  cachedPythonBinary = null;
  return undefined;
}

class WarmPythonWorker {
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  busy = false;
  dead = false;
  requestsServed = 0;
  idleTimer: NodeJS.Timeout | undefined;
  private buffer = '';
  private stderrTail = '';
  private nextId = 1;
  private waiter:
    | {
        readonly resolve: (res: WorkerResponse) => void;
        readonly reject: (err: Error) => void;
      }
    | undefined;

  constructor(
    pythonBinary: string,
    readonly zipappPath: string,
    private readonly onExit: (worker: WarmPythonWorker) => void,
  ) {
    this.child = spawn(pythonBinary, ['-u', '-c', PYTHON_WORKER_SCRIPT, zipappPath], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.handleStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2048);
    });
    this.child.on('error', (err) => this.failAndClose(err));
    this.child.on('close', (code) => {
      this.dead = true;
      this.clearIdleTimer();
      this.onExit(this);
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = undefined;
        w.reject(
          new Error(`yt-dlp python worker exited (${String(code)}): ${this.stderrTail.trim()}`),
        );
      }
    });
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_RESPONSE_BYTES) {
      this.failAndClose(new Error('yt-dlp python worker exceeded max response size'));
      return;
    }
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line && this.waiter) {
        const w = this.waiter;
        this.waiter = undefined;
        try {
          w.resolve(JSON.parse(line) as WorkerResponse);
        } catch (err) {
          w.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  waitForReady(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.dead) {
        reject(new Error('worker already closed'));
        return;
      }
      const timer = setTimeout(() => {
        this.waiter = undefined;
        this.kill();
        reject(new Error('yt-dlp python worker startup timed out'));
      }, timeoutMs);
      timer.unref();
      this.waiter = {
        resolve: (res) => {
          clearTimeout(timer);
          if (res.ready) resolve();
          else reject(new Error('unexpected startup payload from yt-dlp worker'));
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }

  execute(
    options: ExecuteWorkerOptions,
  ): Promise<
    | { readonly ok: true; readonly info: YtdlpInfo }
    | { readonly ok: false; readonly code: number; readonly stderr: string }
  > {
    if (this.dead) {
      return Promise.reject(new Error('worker is closed'));
    }
    this.clearIdleTimer();
    const id = this.nextId++;
    this.requestsServed += 1;
    const payload = JSON.stringify({
      id,
      args: options.args,
      url: options.url,
      env: {
        NO_PROXY: options.env?.NO_PROXY ?? null,
        no_proxy: options.env?.no_proxy ?? null,
        XDG_CACHE_HOME: options.env?.XDG_CACHE_HOME ?? null,
      },
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.waiter = undefined;
        this.kill();
        reject(seraError('CANCELLED'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.waiter = undefined;
        this.kill();
        reject(
          seraError('TIMEOUT', {
            detail: `yt-dlp worker exceeded ${Math.round(options.timeoutMs / 1000)}s`,
          }),
        );
      }, options.timeoutMs);
      timer.unref();

      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      this.waiter = {
        resolve: (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (res.ok && res.info) {
            resolve({ ok: true, info: res.info });
          } else {
            resolve({
              ok: false,
              code: typeof res.code === 'number' ? res.code : 1,
              stderr: typeof res.stderr === 'string' ? res.stderr : this.stderrTail,
            });
          }
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };

      this.child.stdin.write(`${payload}\n`, (err) => {
        if (err && !settled) {
          settled = true;
          cleanup();
          this.waiter = undefined;
          this.kill();
          reject(err);
        }
      });
    });
  }

  armIdleTimer(onIdle: () => void): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(onIdle, IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private failAndClose(err: Error): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.reject(err);
    }
    this.kill();
  }

  kill(): void {
    this.dead = true;
    this.clearIdleTimer();
    try {
      this.child.stdin.end();
    } catch {
      void 0;
    }
    try {
      this.child.kill('SIGKILL');
    } catch {
      void 0;
    }
  }
}

const poolsByZipapp = new Map<string, Set<WarmPythonWorker>>();

async function acquireWorker(zipappPath: string): Promise<WarmPythonWorker | undefined> {
  if (unsupportedZipapps.has(zipappPath)) return undefined;
  const pythonBin = pickPythonBinary();
  if (!pythonBin) {
    unsupportedZipapps.add(zipappPath);
    return undefined;
  }
  let pool = poolsByZipapp.get(zipappPath);
  if (!pool) {
    pool = new Set<WarmPythonWorker>();
    poolsByZipapp.set(zipappPath, pool);
  }
  for (const worker of pool) {
    if (!worker.busy && !worker.dead) {
      worker.busy = true;
      worker.clearIdleTimer();
      return worker;
    }
  }
  if (pool.size >= MAX_POOL_SIZE) {
    return undefined;
  }
  const worker = new WarmPythonWorker(pythonBin, zipappPath, (exited) => {
    poolsByZipapp.get(zipappPath)?.delete(exited);
  });
  worker.busy = true;
  pool.add(worker);
  try {
    await worker.waitForReady(STARTUP_TIMEOUT_MS);
    return worker;
  } catch {
    pool.delete(worker);
    worker.kill();
    if (pool.size === 0) {
      unsupportedZipapps.add(zipappPath);
    }
    return undefined;
  }
}

function releaseWorker(worker: WarmPythonWorker): void {
  const pool = poolsByZipapp.get(worker.zipappPath);
  if (worker.dead || worker.requestsServed >= MAX_REQUESTS_PER_WORKER) {
    pool?.delete(worker);
    worker.kill();
    return;
  }
  worker.busy = false;
  worker.armIdleTimer(() => {
    if (!worker.busy) {
      pool?.delete(worker);
      worker.kill();
    }
  });
}

export async function dumpInfoViaWarmWorker(
  binary: string,
  options: ExecuteWorkerOptions,
): Promise<
  | { readonly used: false }
  | { readonly used: true; readonly ok: true; readonly info: YtdlpInfo }
  | { readonly used: true; readonly ok: false; readonly code: number; readonly stderr: string }
> {
  const zipappPath = resolveZipappPath(binary);
  if (!zipappPath) return { used: false };
  const worker = await acquireWorker(zipappPath);
  if (!worker) return { used: false };
  try {
    const outcome = await worker.execute(options);
    releaseWorker(worker);
    return { used: true, ...outcome };
  } catch (error) {
    poolsByZipapp.get(zipappPath)?.delete(worker);
    worker.kill();
    if (error instanceof SeraError) {
      throw error;
    }
    return { used: false };
  }
}

export function closeYtdlpWorkers(): void {
  for (const pool of poolsByZipapp.values()) {
    for (const worker of pool) {
      worker.kill();
    }
    pool.clear();
  }
  poolsByZipapp.clear();
  zipappResolutionCache.clear();
  unsupportedZipapps.clear();
}
