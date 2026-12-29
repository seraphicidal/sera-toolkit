package dev.sera.node.extractor

import android.content.Context
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import dev.sera.node.model.ExtractionToolsManager
import dev.sera.node.model.ToolUpdateResult
import dev.sera.node.model.ToolsVersionInfo
import dev.sera.node.model.YtdlpUpdateInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

private const val NEGATIVE_VERSION_CACHE_TTL_MS = 60_000L

private data class CachedToolVersion(
    val version: String?,
    val expiresAtMs: Long,
)

internal class ToolVersionCache(
    private val mutex: Mutex = Mutex(),
    private val negativeTtlMs: Long = NEGATIVE_VERSION_CACHE_TTL_MS,
    private val nowMs: () -> Long = System::currentTimeMillis,
) {
    @Volatile
    private var cached: CachedToolVersion? = null

    suspend fun getOrResolve(resolve: suspend () -> String?): String? {
        val now = nowMs()
        cached?.let { entry ->
            if (entry.version != null || now < entry.expiresAtMs) {
                return entry.version
            }
        }
        return mutex.withLock {
            val lockedNow = nowMs()
            cached?.let { entry ->
                if (entry.version != null || lockedNow < entry.expiresAtMs) {
                    return@withLock entry.version
                }
            }
            val resolved = resolve()?.trim()?.takeIf { it.isNotEmpty() }?.take(64)
            val expiresAt = if (resolved != null) Long.MAX_VALUE else nowMs() + negativeTtlMs
            cached = CachedToolVersion(resolved, expiresAt)
            resolved
        }
    }

    fun invalidate() {
        cached = null
    }
}

internal suspend fun resolveYtdlpVersionFast(
    markerFile: File,
    readInstalledVersion: () -> String?,
    probeViaSubprocess: suspend () -> String?,
): String? {
    val fromMarker = runCatchingCancellable {
        markerFile.takeIf { it.isFile }?.readText()?.trim()?.ifEmpty { null }
    }.getOrNull()
    if (fromMarker != null) return fromMarker.take(64)
    val fromUpdater = runCatchingCancellable {
        readInstalledVersion()?.trim()?.ifEmpty { null }
    }.getOrNull()
    if (fromUpdater != null) return fromUpdater.take(64)
    return probeViaSubprocess()?.trim()?.ifEmpty { null }?.take(64)
}

internal class ToolSwapDrainTimeoutException(
    timeoutMs: Long,
) : IllegalStateException("Active extraction tasks did not drain within ${timeoutMs}ms")

internal class ToolSwapDrainGate {
    private val lock = Any()
    private val activeTaskIds = LinkedHashSet<String>()
    private var inFlightClaims = 0
    private var drainRequests = 0
    private val idleWaiters = ArrayList<CompletableDeferred<Unit>>()

    @Volatile
    private var stateChangeListener: (() -> Unit)? = null

    fun setStateChangeListener(listener: (() -> Unit)?) {
        stateChangeListener = listener
    }

    fun removeStateChangeListener(listener: () -> Unit) {
        if (stateChangeListener === listener) {
            stateChangeListener = null
        }
    }

    fun isDrainRequested(): Boolean = synchronized(lock) { drainRequests > 0 }

    fun activeTaskCount(): Int = synchronized(lock) { activeTaskIds.size }

    fun activeTaskIdsSnapshot(): Set<String> = synchronized(lock) { activeTaskIds.toSet() }

    fun tryBeginClaim(): Boolean = synchronized(lock) {
        if (drainRequests > 0) {
            false
        } else {
            inFlightClaims += 1
            true
        }
    }

    fun endClaim() {
        val toComplete = synchronized(lock) {
            if (inFlightClaims > 0) inFlightClaims -= 1
            takeIdleWaitersLocked()
        }
        toComplete.forEach { it.complete(Unit) }
    }

    fun promoteClaimToTask(taskId: String) {
        synchronized(lock) {
            if (inFlightClaims > 0) inFlightClaims -= 1
            activeTaskIds.add(taskId)
        }
    }

    fun onTaskStarted(taskId: String) {
        synchronized(lock) {
            activeTaskIds.add(taskId)
        }
    }

    fun onTaskFinished(taskId: String) {
        val toComplete = synchronized(lock) {
            activeTaskIds.remove(taskId)
            takeIdleWaitersLocked()
        }
        toComplete.forEach { it.complete(Unit) }
    }

    fun clearActiveWork() {
        val toComplete = synchronized(lock) {
            activeTaskIds.clear()
            inFlightClaims = 0
            takeIdleWaitersLocked()
        }
        toComplete.forEach { it.complete(Unit) }
    }

    suspend fun <T> withDrainedTasks(
        timeoutMs: Long = DEFAULT_DRAIN_TIMEOUT_MS,
        block: suspend () -> T,
    ): T {
        synchronized(lock) {
            drainRequests += 1
        }
        stateChangeListener?.invoke()
        try {
            val drained = withTimeoutOrNull(timeoutMs) {
                while (true) {
                    val waiter = synchronized(lock) {
                        if (activeTaskIds.isEmpty() && inFlightClaims == 0) {
                            null
                        } else {
                            CompletableDeferred<Unit>().also { idleWaiters.add(it) }
                        }
                    } ?: break
                    try {
                        waiter.await()
                    } finally {
                        synchronized(lock) {
                            idleWaiters.remove(waiter)
                        }
                    }
                }
                true
            } ?: false
            if (!drained) {
                throw ToolSwapDrainTimeoutException(timeoutMs)
            }
            return block()
        } finally {
            synchronized(lock) {
                if (drainRequests > 0) drainRequests -= 1
            }
            stateChangeListener?.invoke()
        }
    }

    private fun takeIdleWaitersLocked(): List<CompletableDeferred<Unit>> {
        if (activeTaskIds.isNotEmpty() || inFlightClaims > 0 || idleWaiters.isEmpty()) {
            return emptyList()
        }
        val ready = ArrayList(idleWaiters)
        idleWaiters.clear()
        return ready
    }

    companion object {
        const val DEFAULT_DRAIN_TIMEOUT_MS = 60_000L
        val shared = ToolSwapDrainGate()
    }
}

class SeraToolsManager internal constructor(
    context: Context,
    httpClient: OkHttpClient = OkHttpClient(),
    internal val drainGate: ToolSwapDrainGate = ToolSwapDrainGate.shared,
) : ExtractionToolsManager {
    constructor(
        context: Context,
        httpClient: OkHttpClient = OkHttpClient(),
    ) : this(
        context = context,
        httpClient = httpClient,
        drainGate = ToolSwapDrainGate.shared,
    )

    private val appContext = context.applicationContext
    private val initMutex = Mutex()
    private val updateMutex = Mutex()
    private val ytdlpVersionMutex = Mutex()
    private val ytdlpVersionCache = ToolVersionCache(mutex = ytdlpVersionMutex)
    private val ffmpegVersionCache = ToolVersionCache()
    private val ffprobeVersionCache = ToolVersionCache()
    private val archiveUpdater = YtdlpArchiveUpdater(httpClient)

    @Volatile
    private var ready = false

    @Volatile
    private var initError: String? = null

    @Volatile
    private var cachedEjsScriptsReady = false

    @Volatile
    private var cachedJsRuntimeChecked = false

    @Volatile
    private var cachedJsRuntimePath: String? = null

    @Volatile
    internal var onYtdlpSwappedListener: (() -> Unit)? = null

    val nativeLibDir: File
        get() = File(appContext.applicationInfo.nativeLibraryDir)

    val libPythonFile: File
        get() = File(nativeLibDir, "libpython.so")

    val libFfmpegFile: File
        get() = File(nativeLibDir, "libffmpeg.so")

    val libFfprobeFile: File
        get() = File(nativeLibDir, "libffprobe.so")

    val libQjsFile: File
        get() = File(nativeLibDir, "libqjs.so")

    val youtubedlBaseDir: File
        get() = File(appContext.noBackupFilesDir, "youtubedl-android")

    val ytdlpBinaryFile: File
        get() = File(File(youtubedlBaseDir, "yt-dlp"), "yt-dlp")

    val ytdlpVersionMarkerFile: File
        get() = File(File(youtubedlBaseDir, "yt-dlp"), "yt-dlp.sera-version")

    val ejsCacheDir: File
        get() = File(appContext.noBackupFilesDir, "sera-ejs-cache")

    val ffmpegLibDir: File
        get() = File(youtubedlBaseDir, "packages/ffmpeg/usr/lib")

    val pythonHomeDir: File
        get() = File(youtubedlBaseDir, "packages/python/usr")

    val pythonLibDir: File
        get() = File(youtubedlBaseDir, "packages/python/usr/lib")

    val sslCertFile: File
        get() = File(youtubedlBaseDir, "packages/python/usr/etc/tls/cert.pem")

    fun quickjsPath(): String? {
        if (cachedJsRuntimeChecked) return cachedJsRuntimePath
        val resolved = libQjsFile.takeIf { it.isFile }?.absolutePath
        cachedJsRuntimePath = resolved
        cachedJsRuntimeChecked = true
        return resolved
    }

    fun buildNativeProcessEnv(): Map<String, String> {
        val ldParts = listOf(ffmpegLibDir, pythonLibDir, nativeLibDir)
            .filter { it.exists() }
            .map { it.absolutePath }
        val env = LinkedHashMap<String, String>()
        if (ldParts.isNotEmpty()) {
            env["LD_LIBRARY_PATH"] = ldParts.joinToString(":")
        }
        env["TMPDIR"] = appContext.cacheDir.apply { mkdirs() }.absolutePath
        if (sslCertFile.isFile) {
            env["SSL_CERT_FILE"] = sslCertFile.absolutePath
        }
        return env
    }

    fun buildPythonProcessEnv(): Map<String, String> {
        val env = LinkedHashMap(buildNativeProcessEnv())
        if (pythonHomeDir.isDirectory) {
            env["PYTHONHOME"] = pythonHomeDir.absolutePath
        }
        val basePath = System.getenv("PATH").orEmpty()
        env["PATH"] = if (basePath.isNotEmpty()) {
            "$basePath:${nativeLibDir.absolutePath}"
        } else {
            nativeLibDir.absolutePath
        }
        env["HOME"] = appContext.noBackupFilesDir.absolutePath
        return env
    }

    override suspend fun ensureReady() {
        if (ready) return
        initMutex.withLock {
            if (ready) return
            withContext(Dispatchers.IO) {
                try {
                    repairCorruptedRuntimeDirectories()
                    YoutubeDL.getInstance().init(appContext)
                    FFmpeg.getInstance().init(appContext)
                    if (ytdlpBinaryFile.isFile) {
                        ytdlpBinaryFile.setExecutable(true, true)
                    }
                    ejsCacheDir.mkdirs()
                    initError = null
                    ready = true
                } catch (error: Throwable) {
                    if (error is CancellationException) throw error
                    val causeDetail = formatInitFailure(error)
                    initError = causeDetail
                    throw seraError(
                        SeraErrorCode.INTERNAL,
                        message = "Failed to initialize embedded extraction runtime: $causeDetail",
                        detail = causeDetail,
                        cause = error,
                    )
                }
            }
        }
    }

    private fun repairCorruptedRuntimeDirectories() {
        val pythonPkgDir = File(youtubedlBaseDir, "packages/python")
        if (pythonPkgDir.exists()) {
            val hasPythonLib = hasBundledPythonLibrary(pythonLibDir)
            if (!hasPythonLib || !sslCertFile.isFile) {
                runCatching { pythonPkgDir.deleteRecursively() }
            }
        }
        val ffmpegPkgDir = File(youtubedlBaseDir, "packages/ffmpeg")
        if (ffmpegPkgDir.exists()) {
            val hasFfmpegLibs = ffmpegLibDir.isDirectory && !(ffmpegLibDir.list().isNullOrEmpty())
            if (!hasFfmpegLibs) {
                runCatching { ffmpegPkgDir.deleteRecursively() }
            }
        }
        if (ytdlpBinaryFile.exists() && (!ytdlpBinaryFile.isFile || ytdlpBinaryFile.length() < 100_000L)) {
            runCatching { ytdlpBinaryFile.delete() }
        }
    }

    private fun formatInitFailure(error: Throwable): String {
        val parts = ArrayList<String>()
        var current: Throwable? = error
        var depth = 0
        while (current != null && depth < 6) {
            val msg = current.message?.trim()?.takeIf {
                it.isNotEmpty() && !it.equals("failed to initialize", ignoreCase = true)
            }
            val label = if (msg != null) {
                "${current.javaClass.simpleName}: $msg"
            } else {
                current.javaClass.simpleName
            }
            if (parts.lastOrNull() != label) {
                parts.add(label)
            }
            current = current.cause
            depth += 1
        }
        return parts.joinToString(" <- ").ifEmpty { error.javaClass.simpleName }
    }

    override suspend fun getToolsVersions(): ToolsVersionInfo {
        if (!ready) {
            runCatchingCancellable { ensureReady() }
        }
        return coroutineScope {
            val ytdlpDeferred = async { readYtdlpVersion() }
            val ffmpegDeferred = async { readFfmpegVersion() }
            val ffprobeDeferred = async { readFfprobeVersion() }
            val ytdlpVer = ytdlpDeferred.await()
            val ffmpegVer = ffmpegDeferred.await()
            val ffprobeVer = ffprobeDeferred.await()
            val qjsPath = if (cachedJsRuntimeChecked) {
                cachedJsRuntimePath
            } else {
                withContext(Dispatchers.IO) {
                    libQjsFile.takeIf { it.isFile }?.absolutePath
                }.also {
                    cachedJsRuntimePath = it
                    cachedJsRuntimeChecked = true
                }
            }
            val ejsReady = if (cachedEjsScriptsReady) {
                true
            } else {
                val readyNow = withContext(Dispatchers.IO) {
                    (ejsCacheDir.isDirectory && !(ejsCacheDir.list().isNullOrEmpty())) ||
                        ytdlpBinaryFile.isFile
                }
                if (readyNow) {
                    cachedEjsScriptsReady = true
                }
                readyNow
            }

            ToolsVersionInfo(
                ready = ready,
                ytdlpVersion = ytdlpVer,
                ffmpegVersion = ffmpegVer,
                ffprobeVersion = ffprobeVer,
                jsRuntimeName = if (qjsPath != null) "quickjs" else null,
                jsRuntimePath = qjsPath,
                ejsScriptsReady = ejsReady,
                error = initError,
            )
        }
    }

    override suspend fun updateYtdlpFromManifest(
        manifest: YtdlpUpdateInfo,
        authToken: String?,
        apiBaseUrl: String?,
    ): ToolUpdateResult = updateMutex.withLock {
        ensureReady()
        val currentVersion = readYtdlpVersion()
        val result = try {
            archiveUpdater.updateFromManifest(
                manifest = manifest,
                targetBinaryFile = ytdlpBinaryFile,
                versionMarkerFile = ytdlpVersionMarkerFile,
                currentInstalledVersion = currentVersion,
                authToken = authToken,
                apiBaseUrl = apiBaseUrl,
                force = false,
                withSwapGate = { performSwap ->
                    drainGate.withDrainedTasks {
                        ytdlpVersionMutex.withLock {
                            performSwap()
                            invalidateYtdlpCache()
                            resetEjsCache()
                        }
                    }
                },
            )
        } catch (_: ToolSwapDrainTimeoutException) {
            ToolUpdateResult(
                updated = false,
                previousVersion = currentVersion,
                currentVersion = currentVersion,
                sha256Verified = true,
                message = "Deferred yt-dlp ${manifest.version} swap: waiting for active tasks to finish",
            )
        }
        if (result.updated) {
            readYtdlpVersion()
        }
        result
    }

    override suspend fun forceRefreshTools(
        manifest: YtdlpUpdateInfo?,
        authToken: String?,
        apiBaseUrl: String?,
    ): ToolUpdateResult = updateMutex.withLock {
        ensureReady()
        val currentVersion = readYtdlpVersion()
        var swappedAndReset = false
        val result = if (manifest != null) {
            try {
                archiveUpdater.updateFromManifest(
                    manifest = manifest,
                    targetBinaryFile = ytdlpBinaryFile,
                    versionMarkerFile = ytdlpVersionMarkerFile,
                    currentInstalledVersion = currentVersion,
                    authToken = authToken,
                    apiBaseUrl = apiBaseUrl,
                    force = true,
                    withSwapGate = { performSwap ->
                        drainGate.withDrainedTasks {
                            ytdlpVersionMutex.withLock {
                                performSwap()
                                invalidateYtdlpCache()
                                resetEjsCache()
                                swappedAndReset = true
                            }
                        }
                    },
                )
            } catch (_: ToolSwapDrainTimeoutException) {
                ToolUpdateResult(
                    updated = false,
                    previousVersion = currentVersion,
                    currentVersion = currentVersion,
                    sha256Verified = true,
                    message = "Deferred yt-dlp ${manifest.version} swap: waiting for active tasks to finish",
                )
            }
        } else {
            ToolUpdateResult(
                updated = false,
                previousVersion = currentVersion,
                currentVersion = currentVersion,
                sha256Verified = false,
                message = "Refused unverified yt-dlp refresh: no signed manifest available",
            )
        }
        if (!swappedAndReset) {
            try {
                drainGate.withDrainedTasks {
                    ytdlpVersionMutex.withLock {
                        resetEjsCache()
                        invalidateYtdlpCache()
                    }
                }
            } catch (_: ToolSwapDrainTimeoutException) {
            }
        }
        val refreshed = readYtdlpVersion()
        result.copy(currentVersion = refreshed ?: result.currentVersion)
    }

    private fun resetEjsCache() {
        cachedEjsScriptsReady = false
        runCatching {
            if (ejsCacheDir.exists()) ejsCacheDir.deleteRecursively()
            ejsCacheDir.mkdirs()
        }
    }

    private fun invalidateYtdlpCache() {
        ytdlpVersionCache.invalidate()
        onYtdlpSwappedListener?.invoke()
    }

    private suspend fun readYtdlpVersion(): String? {
        if (!ready) return null
        return ytdlpVersionCache.getOrResolve {
            withContext(Dispatchers.IO) {
                val ytdlp = YoutubeDL.getInstance()
                resolveYtdlpVersionFast(
                    markerFile = ytdlpVersionMarkerFile,
                    readInstalledVersion = { ytdlp.version(appContext) },
                    probeViaSubprocess = {
                        val processId = "ver-${UUID.randomUUID()}"
                        val finished = AtomicBoolean(false)
                        try {
                            withTimeoutOrNull(15_000L) {
                                withImmediateCancelHook(
                                    onCancel = {
                                        destroyYtdlpProcessReliably(ytdlp, processId, finished)
                                    },
                                ) {
                                    withContext(Dispatchers.IO) {
                                        runCatchingCancellable {
                                            val req = YoutubeDLRequest(emptyList()).addOption("--version")
                                            val res = ytdlp.execute(req, processId, false, null)
                                            res.out.trim().lineSequence().firstOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                                        }.getOrNull()
                                    }
                                }
                            }
                        } finally {
                            finished.set(true)
                            runCatchingCancellable { ytdlp.destroyProcessById(processId) }
                        }
                    },
                )
            }
        }
    }

    private suspend fun readFfmpegVersion(): String? {
        return ffmpegVersionCache.getOrResolve {
            val bin = withContext(Dispatchers.IO) { libFfmpegFile.takeIf { it.isFile } } ?: return@getOrResolve null
            val output = runQuickVersionCommand(bin, listOf("-hide_banner", "-version"))
            val firstLine = output?.lineSequence()?.firstOrNull().orEmpty()
            val match = Regex("""ffmpeg version (\S+)""").find(firstLine)?.groupValues?.get(1)
            (match ?: firstLine.trim().takeIf { it.isNotEmpty() })?.take(64)
        }
    }

    private suspend fun readFfprobeVersion(): String? {
        return ffprobeVersionCache.getOrResolve {
            val bin = withContext(Dispatchers.IO) { libFfprobeFile.takeIf { it.isFile } } ?: return@getOrResolve null
            val output = runQuickVersionCommand(bin, listOf("-hide_banner", "-version"))
            val firstLine = output?.lineSequence()?.firstOrNull().orEmpty()
            val match = Regex("""ffprobe version (\S+)""").find(firstLine)?.groupValues?.get(1)
            (match ?: firstLine.trim().takeIf { it.isNotEmpty() })?.take(64)
        }
    }

    private suspend fun runQuickVersionCommand(binary: File, args: List<String>): String? {
        return withContext(Dispatchers.IO) {
            val procRef = AtomicReference<Process?>(null)
            try {
                val pb = ProcessBuilder(listOf(binary.absolutePath) + args)
                pb.environment().putAll(buildNativeProcessEnv())
                pb.redirectErrorStream(true)
                val started = pb.start()
                runCatching { started.outputStream.close() }
                procRef.set(started)
                withImmediateCancelHook(
                    onCancel = {
                        runCatching { procRef.get()?.destroyForcibly() }
                    },
                ) {
                    val readerDeferred = async(Dispatchers.IO) {
                        runCatchingCancellable {
                            BufferedReader(InputStreamReader(started.inputStream, Charsets.UTF_8)).use { it.readText() }
                        }.getOrNull()
                    }
                    try {
                        val finished = withTimeoutOrNull(10_000L) {
                            while (!started.waitFor(100, TimeUnit.MILLISECONDS)) {
                                if (!isActive) {
                                    started.destroyForcibly()
                                    throw CancellationException("Version command cancelled")
                                }
                            }
                            true
                        } ?: false
                        if (!finished) {
                            started.destroyForcibly()
                            return@withImmediateCancelHook null
                        }
                        val text = withTimeoutOrNull(2_000L) { readerDeferred.await() }
                        if (started.exitValue() == 0) text else null
                    } finally {
                        readerDeferred.cancel()
                    }
                }
            } catch (cancelled: CancellationException) {
                runCatching { procRef.get()?.destroyForcibly() }
                throw cancelled
            } catch (_: Throwable) {
                runCatching { procRef.get()?.destroyForcibly() }
                null
            } finally {
                val proc = procRef.get()
                if (proc?.isAlive == true) {
                    runCatching { proc.destroyForcibly() }
                }
            }
        }
    }

    companion object {
        fun hasBundledPythonLibrary(libDir: File): Boolean {
            if (!libDir.isDirectory) return false
            return libDir.listFiles()?.any { file ->
                file.isFile &&
                    file.name.startsWith("libpython3.") &&
                    file.name.contains(".so")
            } == true
        }
    }
}
