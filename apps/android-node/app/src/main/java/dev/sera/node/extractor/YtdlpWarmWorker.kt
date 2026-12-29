package dev.sera.node.extractor

import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import java.io.BufferedWriter
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.util.ArrayDeque
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@Serializable
private data class WarmWorkerRequestPayload(
    val id: Int,
    val args: List<String>,
    val url: String,
)

@Serializable
private data class WarmWorkerResponseHeader(
    val id: Int? = null,
    val ready: Boolean? = null,
    val ok: Boolean? = null,
    val hasInfo: Boolean? = null,
    val code: Int? = null,
    val stderr: String? = null,
)

private class WarmPythonWorkerProcess(
    val process: Process,
    val stdin: BufferedWriter,
    val stdout: InputStreamReader,
    val zipPath: String,
    val zipLastModified: Long,
    var requestCount: Int = 0,
    var lastUsedAtMs: Long = System.currentTimeMillis(),
) {
    private val closed = AtomicBoolean(false)
    private val readBuf = CharArray(16_384)
    private var bufPos = 0
    private var bufLen = 0
    private val stderrLock = Any()
    private val stderrTail = StringBuilder()

    init {
        val stderrThread = Thread(
            {
                runCatching {
                    InputStreamReader(process.errorStream, Charsets.UTF_8).use { reader ->
                        val chunk = CharArray(2048)
                        while (true) {
                            val n = reader.read(chunk)
                            if (n <= 0) break
                            synchronized(stderrLock) {
                                stderrTail.append(chunk, 0, n)
                                if (stderrTail.length > 4096) {
                                    stderrTail.delete(0, stderrTail.length - 4096)
                                }
                            }
                        }
                    }
                }
            },
            "sera-ytdlp-warm-stderr",
        )
        stderrThread.isDaemon = true
        stderrThread.start()
    }

    val isAlive: Boolean
        get() = !closed.get() && process.isAlive

    fun readStderrTail(): String = synchronized(stderrLock) { stderrTail.toString() }

    fun readBoundedLine(maxChars: Int): String? {
        val sb = StringBuilder()
        while (true) {
            if (bufPos >= bufLen) {
                val read = stdout.read(readBuf, 0, readBuf.size)
                if (read <= 0) {
                    return if (sb.isEmpty()) null else sb.toString()
                }
                bufPos = 0
                bufLen = read
            }
            var newlineAt = -1
            for (i in bufPos until bufLen) {
                if (readBuf[i] == '\n') {
                    newlineAt = i
                    break
                }
            }
            if (newlineAt >= 0) {
                val count = newlineAt - bufPos
                if (sb.length + count > maxChars) {
                    throw IOException("yt-dlp warm worker response exceeded maximum size")
                }
                sb.append(readBuf, bufPos, count)
                bufPos = newlineAt + 1
                if (sb.isNotEmpty() && sb[sb.length - 1] == '\r') {
                    sb.setLength(sb.length - 1)
                }
                return sb.toString()
            }
            val remaining = bufLen - bufPos
            if (sb.length + remaining > maxChars) {
                throw IOException("yt-dlp warm worker response exceeded maximum size")
            }
            sb.append(readBuf, bufPos, remaining)
            bufPos = bufLen
        }
    }

    fun destroy() {
        if (!closed.compareAndSet(false, true)) return
        runCatching { stdin.close() }
        runCatching { stdout.close() }
        runCatching { process.errorStream.close() }
        if (process.isAlive) {
            runCatching { process.destroyForcibly() }
        }
    }
}

internal class YtdlpWarmWorkerPool(
    private val pythonBinaryProvider: () -> File,
    private val ytdlpZipProvider: () -> File,
    private val envProvider: () -> Map<String, String>,
    private val maxPoolSize: Int = DEFAULT_MAX_POOL_SIZE,
    private val maxRequestsPerWorker: Int = DEFAULT_MAX_REQUESTS_PER_WORKER,
    private val idleTtlMs: Long = DEFAULT_IDLE_TTL_MS,
    private val startupTimeoutMs: Long = DEFAULT_STARTUP_TIMEOUT_MS,
    private val nowMs: () -> Long = System::currentTimeMillis,
) {
    private val permits = Semaphore(maxPoolSize.coerceAtLeast(1))
    private val poolLock = Any()
    private val idleWorkers = ArrayDeque<WarmPythonWorkerProcess>()
    private val nextRequestId = AtomicInteger(1)

    @Volatile
    private var unsupportedZipSignature: String? = null

    fun closeAll() {
        val toClose = synchronized(poolLock) {
            val drained = ArrayList(idleWorkers)
            idleWorkers.clear()
            drained
        }
        toClose.forEach { it.destroy() }
    }

    suspend fun tryDumpInfo(
        url: String,
        cliArgs: List<String>,
        timeoutMs: Long,
        isCancelled: () -> Boolean,
    ): ParsedYtdlpOutput? {
        val pythonBin = pythonBinaryProvider()
        val zipFile = ytdlpZipProvider()
        if (!pythonBin.isFile || !zipFile.isFile) return null
        val zipPath = zipFile.absolutePath
        val zipMtime = zipFile.lastModified()
        val signature = "$zipPath:$zipMtime"
        if (unsupportedZipSignature == signature) return null

        val workerFlags = extractParseOptionsFlags(cliArgs)
        return permits.withPermit {
            val worker = acquireOrSpawn(pythonBin, zipPath, zipMtime, signature, isCancelled)
                ?: return@withPermit null
            val reqId = nextRequestId.getAndIncrement()
            var reusable = false
            try {
                val payload = SeraJson.encodeToString(
                    WarmWorkerRequestPayload(
                        id = reqId,
                        args = workerFlags,
                        url = url,
                    ),
                )
                val (header, rawInfoJson) = withTimeout(timeoutMs.coerceAtLeast(5_000L)) {
                    withImmediateCancelHook(
                        onCancel = { worker.destroy() },
                        isCancelled = isCancelled,
                    ) {
                        withContext(Dispatchers.IO) {
                            worker.stdin.write(payload)
                            worker.stdin.write("\n")
                            worker.stdin.flush()
                            val headerLine = worker.readBoundedLine(MAX_HEADER_CHARS)
                                ?: throw IOException("yt-dlp warm worker closed stdout unexpectedly")
                            val parsedHeader = SeraJson.decodeFromString(
                                WarmWorkerResponseHeader.serializer(),
                                headerLine,
                            )
                            val infoLine = if (parsedHeader.ok == true && parsedHeader.hasInfo == true) {
                                worker.readBoundedLine(MAX_RESPONSE_CHARS)
                                    ?: throw IOException("yt-dlp warm worker closed stdout before info payload")
                            } else {
                                null
                            }
                            parsedHeader to infoLine
                        }
                    }
                }
                if (isCancelled()) {
                    worker.destroy()
                    throw seraError(SeraErrorCode.CANCELLED)
                }
                if (header.id != reqId) {
                    worker.destroy()
                    return@withPermit null
                }
                worker.requestCount += 1
                worker.lastUsedAtMs = nowMs()
                reusable = worker.isAlive && worker.requestCount < maxRequestsPerWorker

                if (header.ok == true && rawInfoJson != null) {
                    parseYtdlpInfo(rawInfoJson)
                } else {
                    val stderr = header.stderr?.takeIf { it.isNotBlank() } ?: worker.readStderrTail()
                    throw classifyYtdlpFailure(
                        stderr,
                        header.code ?: 1,
                    )
                }
            } catch (error: TimeoutCancellationException) {
                worker.destroy()
                throw seraError(
                    SeraErrorCode.TIMEOUT,
                    detail = "yt-dlp warm worker timed out after ${timeoutMs}ms",
                    cause = error,
                )
            } catch (error: CancellationException) {
                worker.destroy()
                throw error
            } catch (error: SeraException) {
                throw error
            } catch (error: Throwable) {
                worker.destroy()
                if (!currentCoroutineContext().isActive) {
                    throw CancellationException("yt-dlp warm worker cancelled", error)
                }
                if (isCancelled()) {
                    throw seraError(SeraErrorCode.CANCELLED, cause = error)
                }
                null
            } finally {
                if (reusable) {
                    releaseWorker(worker)
                } else {
                    worker.destroy()
                }
            }
        }
    }

    private suspend fun acquireOrSpawn(
        pythonBin: File,
        zipPath: String,
        zipMtime: Long,
        signature: String,
        isCancelled: () -> Boolean,
    ): WarmPythonWorkerProcess? {
        val now = nowMs()
        val recycled = synchronized(poolLock) {
            var chosen: WarmPythonWorkerProcess? = null
            while (idleWorkers.isNotEmpty()) {
                val candidate = idleWorkers.removeLast()
                val fresh = candidate.isAlive &&
                    candidate.zipPath == zipPath &&
                    candidate.zipLastModified == zipMtime &&
                    candidate.requestCount < maxRequestsPerWorker &&
                    now - candidate.lastUsedAtMs < idleTtlMs
                if (fresh) {
                    chosen = candidate
                    break
                } else {
                    candidate.destroy()
                }
            }
            chosen
        }
        if (recycled != null) return recycled

        var started: WarmPythonWorkerProcess? = null
        return try {
            withTimeout(startupTimeoutMs) {
                withContext(Dispatchers.IO) {
                    val pb = ProcessBuilder(
                        pythonBin.absolutePath,
                        "-u",
                        "-c",
                        PYTHON_WORKER_SCRIPT,
                        zipPath,
                    )
                    pb.environment().putAll(envProvider())
                    val proc = pb.start()
                    val writer = BufferedWriter(OutputStreamWriter(proc.outputStream, Charsets.UTF_8))
                    val reader = InputStreamReader(proc.inputStream, Charsets.UTF_8)
                    val worker = WarmPythonWorkerProcess(
                        process = proc,
                        stdin = writer,
                        stdout = reader,
                        zipPath = zipPath,
                        zipLastModified = zipMtime,
                        lastUsedAtMs = nowMs(),
                    )
                    started = worker
                    withImmediateCancelHook(
                        onCancel = { worker.destroy() },
                        isCancelled = isCancelled,
                    ) {
                        val readyLine = worker.readBoundedLine(16_384)
                            ?: throw IOException("yt-dlp warm worker exited before ready")
                        val parsed = SeraJson.decodeFromString(WarmWorkerResponseHeader.serializer(), readyLine)
                        if (parsed.ready != true) {
                            throw IOException("yt-dlp warm worker did not emit ready frame")
                        }
                    }
                    worker
                }
            }
        } catch (error: CancellationException) {
            started?.destroy()
            throw error
        } catch (_: Throwable) {
            started?.destroy()
            if (!currentCoroutineContext().isActive) {
                throw CancellationException("yt-dlp warm worker startup cancelled")
            }
            if (isCancelled()) {
                throw seraError(SeraErrorCode.CANCELLED)
            }
            unsupportedZipSignature = signature
            null
        }
    }

    private fun releaseWorker(worker: WarmPythonWorkerProcess) {
        val overflow = synchronized(poolLock) {
            if (idleWorkers.size >= maxPoolSize) {
                true
            } else {
                idleWorkers.addLast(worker)
                false
            }
        }
        if (overflow) {
            worker.destroy()
        }
    }

    companion object {
        private const val DEFAULT_MAX_POOL_SIZE = 2
        private const val DEFAULT_MAX_REQUESTS_PER_WORKER = 80
        private const val DEFAULT_IDLE_TTL_MS = 180_000L
        private const val DEFAULT_STARTUP_TIMEOUT_MS = 10_000L
        private const val MAX_HEADER_CHARS = 65_536
        private const val MAX_RESPONSE_CHARS = 18 * 1024 * 1024

        private val PYTHON_WORKER_SCRIPT = listOf(
            "import io, json, sys",
            "zip_path = sys.argv[1]",
            "if zip_path and zip_path not in sys.path:",
            "    sys.path.insert(0, zip_path)",
            "import yt_dlp",
            "real_stdout = sys.stdout",
            "STRIP_KEYS = {'heatmap', 'chapters', 'comments', 'tags', 'categories', 'cast', 'creators', 'subtitles_info', 'automatic_captions_info'}",
            "def compact_record(rec):",
            "    if not isinstance(rec, dict):",
            "        return rec",
            "    out = {}",
            "    for k, v in rec.items():",
            "        if k in STRIP_KEYS:",
            "            continue",
            "        if k == 'formats' and isinstance(v, list):",
            "            out[k] = [f for f in v if isinstance(f, dict) and f.get('ext') != 'mhtml' and f.get('protocol') != 'mhtml']",
            "            continue",
            "        if k == 'entries' and isinstance(v, list):",
            "            out[k] = [compact_record(e) for e in v]",
            "            continue",
            "        out[k] = v",
            "    return out",
            "def emit(obj):",
            "    real_stdout.write(json.dumps(obj, separators=(',', ':'), ensure_ascii=False) + '\\n')",
            "    real_stdout.flush()",
            "class CaptureLogger:",
            "    def __init__(self):",
            "        self.lines = []",
            "    def debug(self, msg):",
            "        pass",
            "    def info(self, msg):",
            "        pass",
            "    def warning(self, msg):",
            "        pass",
            "    def error(self, msg):",
            "        self.lines.append(str(msg))",
            "emit({'ready': True})",
            "for raw in sys.stdin:",
            "    line = raw.strip()",
            "    if not line:",
            "        continue",
            "    try:",
            "        req = json.loads(line)",
            "    except Exception as exc:",
            "        emit({'id': 0, 'ok': False, 'code': 1, 'stderr': 'ERROR: ' + str(exc)})",
            "        continue",
            "    req_id = req.get('id', 0)",
            "    args = req.get('args') or []",
            "    url = req.get('url') or ''",
            "    logger = CaptureLogger()",
            "    sink = io.StringIO()",
            "    sys.stdout = sink",
            "    try:",
            "        parsed = yt_dlp.parse_options(args)",
            "        ydl_opts = dict(parsed.ydl_opts)",
            "        ydl_opts['quiet'] = True",
            "        ydl_opts['no_warnings'] = True",
            "        ydl_opts['simulate'] = True",
            "        ydl_opts['skip_download'] = True",
            "        ydl_opts['logger'] = logger",
            "        with yt_dlp.YoutubeDL(ydl_opts) as ydl:",
            "            raw_info = ydl.extract_info(url, download=False)",
            "            info = compact_record(ydl.sanitize_info(raw_info))",
            "        info_line = json.dumps(info, separators=(',', ':'), ensure_ascii=False)",
            "        sys.stdout = real_stdout",
            "        real_stdout.write(json.dumps({'id': req_id, 'ok': True, 'hasInfo': True}, separators=(',', ':')) + '\\n')",
            "        real_stdout.write(info_line + '\\n')",
            "        real_stdout.flush()",
            "    except BaseException as exc:",
            "        sys.stdout = real_stdout",
            "        if isinstance(exc, SystemExit):",
            "            code = exc.code if isinstance(exc.code, int) and exc.code != 0 else 1",
            "        else:",
            "            code = 1",
            "        stderr_parts = list(logger.lines)",
            "        msg = str(exc).strip()",
            "        if msg and (not stderr_parts or msg not in stderr_parts[-1]):",
            "            stderr_parts.append('ERROR: ' + msg)",
            "        emit({'id': req_id, 'ok': False, 'code': code, 'stderr': '\\n'.join(stderr_parts)})",
            "    finally:",
            "        sys.stdout = real_stdout",
        ).joinToString("\n")

        internal fun extractParseOptionsFlags(cliArgs: List<String>): List<String> {
            val flags = ArrayList<String>(cliArgs.size)
            for (token in cliArgs) {
                if (token == "--") break
                if (token == "--dump-single-json" || token == "--no-download") continue
                flags.add(token)
            }
            return flags
        }
    }
}
