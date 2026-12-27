package dev.sera.node.extractor

import dev.sera.node.data.NodeSettings
import dev.sera.node.model.ToolUpdateResult
import dev.sera.node.model.YtdlpUpdateInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException

private val SHA256_HEX_REGEX = Regex("^[a-f0-9]{64}$")

private data class ArchiveOriginTag(
    val scheme: String,
    val host: String,
    val port: Int,
)

class YtdlpArchiveUpdater internal constructor(
    baseClient: OkHttpClient,
    private val maxArchiveBytes: Long = MAX_YTDLP_BYTES,
    private val renameFile: (File, File) -> Boolean = { src, dst -> src.renameTo(dst) },
    private val copyFile: (File, File) -> Unit = { src, dst -> src.copyTo(dst, overwrite = true) },
) {
    constructor(
        baseClient: OkHttpClient,
        maxArchiveBytes: Long = MAX_YTDLP_BYTES,
    ) : this(
        baseClient = baseClient,
        maxArchiveBytes = maxArchiveBytes,
        renameFile = { src, dst -> src.renameTo(dst) },
        copyFile = { src, dst -> src.copyTo(dst, overwrite = true) },
    )

    private val downloadClient: OkHttpClient = baseClient.newBuilder()
        .followRedirects(true)
        .followSslRedirects(false)
        .addInterceptor { chain ->
            val req = chain.request()
            val origin = ArchiveOriginTag(req.url.scheme, req.url.host, req.url.port)
            chain.proceed(req.newBuilder().tag(ArchiveOriginTag::class.java, origin).build())
        }
        .addNetworkInterceptor { chain ->
            val req = chain.request()
            val origin = req.tag(ArchiveOriginTag::class.java)
            val cleaned = if (
                origin != null &&
                req.header("Authorization") != null &&
                (
                    !req.url.scheme.equals(origin.scheme, ignoreCase = true) ||
                        !req.url.host.equals(origin.host, ignoreCase = true) ||
                        req.url.port != origin.port
                    )
            ) {
                req.newBuilder().removeHeader("Authorization").build()
            } else {
                req
            }
            chain.proceed(cleaned)
        }
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.MINUTES)
        .writeTimeout(30, TimeUnit.SECONDS)
        .callTimeout(6, TimeUnit.MINUTES)
        .build()

    suspend fun updateFromManifest(
        manifest: YtdlpUpdateInfo,
        targetBinaryFile: File,
        versionMarkerFile: File,
        currentInstalledVersion: String?,
        authToken: String?,
        apiBaseUrl: String?,
        force: Boolean = false,
        withSwapGate: (suspend (suspend () -> Unit) -> Unit)? = null,
    ): ToolUpdateResult = withContext(Dispatchers.IO) {
        val rawSha = manifest.sha256?.trim()?.ifEmpty { null }
        val manifestSha = rawSha?.let { normalizeSha256(it) }
        if (manifestSha != null && !SHA256_HEX_REGEX.matches(manifestSha)) {
            return@withContext ToolUpdateResult(
                updated = false,
                previousVersion = currentInstalledVersion,
                currentVersion = currentInstalledVersion,
                sha256Verified = false,
                message = "Invalid yt-dlp SHA-256 in manifest",
            )
        }

        val markerVersion = versionMarkerFile.takeIf { it.isFile }?.readText()?.trim()?.ifEmpty { null }
        val knownCurrent = currentInstalledVersion ?: markerVersion
        val shaMarkerFile = File(versionMarkerFile.parentFile, "${versionMarkerFile.name}.sha256")
        val persistedSha = shaMarkerFile.takeIf { it.isFile }
            ?.readText()
            ?.let { normalizeSha256(it) }
            ?.takeIf { SHA256_HEX_REGEX.matches(it) }
        val expectedLocalSha = manifestSha ?: persistedSha

        if (
            !force &&
            expectedLocalSha != null &&
            targetBinaryFile.isFile &&
            targetBinaryFile.length() <= maxArchiveBytes &&
            knownCurrent == manifest.version &&
            matchesSha256(targetBinaryFile, expectedLocalSha)
        ) {
            return@withContext ToolUpdateResult(
                updated = false,
                previousVersion = knownCurrent,
                currentVersion = knownCurrent,
                sha256Verified = true,
                message = "yt-dlp $knownCurrent already up to date",
            )
        }

        val baseOriginUrl = apiBaseUrl?.trim()?.let { NodeSettings.normalizeBaseUrl(it) }?.ifBlank { null }?.toHttpUrlOrNull()
        val allTargets = resolveTargets(
            apiBaseUrl = apiBaseUrl,
            proxyPath = manifest.proxyPath,
            directUrl = manifest.url,
        )
        val targets = if (manifestSha != null) {
            allTargets
        } else {
            allTargets.filter { it.sendAuthHeader }
        }
        if (targets.isEmpty()) {
            return@withContext ToolUpdateResult(
                updated = false,
                previousVersion = knownCurrent,
                currentVersion = knownCurrent,
                sha256Verified = false,
                message = if (manifestSha == null) {
                    "Missing yt-dlp SHA-256 in manifest"
                } else {
                    "No yt-dlp download URL available"
                },
            )
        }

        targetBinaryFile.parentFile?.mkdirs()
        val staging = File(targetBinaryFile.parentFile, "${targetBinaryFile.name}.download")
        val backup = File(targetBinaryFile.parentFile, "${targetBinaryFile.name}.old")
        if (
            manifestSha != null &&
            staging.isFile &&
            staging.length() in 100_000L..maxArchiveBytes &&
            looksLikeZipappOrExecutable(staging) &&
            matchesSha256(staging, manifestSha)
        ) {
            val performSwap: suspend () -> Unit = {
                withContext(Dispatchers.IO) {
                    installStagedBinary(staging, targetBinaryFile, backup)
                    versionMarkerFile.writeText("${manifest.version}\n", Charsets.UTF_8)
                    shaMarkerFile.writeText("$manifestSha\n", Charsets.UTF_8)
                }
            }
            if (withSwapGate != null) {
                withSwapGate(performSwap)
            } else {
                performSwap()
            }
            return@withContext ToolUpdateResult(
                updated = true,
                previousVersion = knownCurrent,
                currentVersion = manifest.version,
                sha256Verified = true,
                message = if (knownCurrent != null) {
                    "Updated yt-dlp $knownCurrent -> ${manifest.version}"
                } else {
                    "Installed yt-dlp ${manifest.version}"
                },
            )
        }
        var lastError = "yt-dlp download failed"

        for (target in targets) {
            currentCoroutineContext().ensureActive()
            staging.delete()
            val reqBuilder = Request.Builder().url(target.url).get()
            if (target.sendAuthHeader) {
                val safeToken = authToken?.trim()?.takeIf { t -> t.isNotEmpty() && t.all { it.code in 0x21..0x7E } }
                if (safeToken != null) {
                    reqBuilder.header("Authorization", "Bearer $safeToken")
                }
            }
            val call = downloadClient.newCall(reqBuilder.build())
            try {
                val response = awaitCall(call)
                val verifiedSha = try {
                    withImmediateCancelHook(onCancel = { call.cancel() }) {
                        withContext(Dispatchers.IO) {
                            if (!response.isSuccessful) {
                                lastError = "HTTP ${response.code} downloading ${target.url}"
                                return@withContext null
                            }
                            val sameOriginFinal = baseOriginUrl != null && isSameOrigin(baseOriginUrl, response.request.url)
                            val headerSha = if (target.sendAuthHeader && sameOriginFinal) {
                                response.header("X-Sera-Sha256")?.let { normalizeSha256(it) }
                                    ?.takeIf { SHA256_HEX_REGEX.matches(it) }
                            } else {
                                null
                            }
                            val expectedSha = manifestSha ?: headerSha
                            if (expectedSha == null) {
                                lastError = "Missing yt-dlp SHA-256 verification header"
                                return@withContext null
                            }
                            val body = response.body ?: run {
                                lastError = "Empty yt-dlp response body"
                                return@withContext null
                            }
                            val declaredBytes = maxOf(
                                body.contentLength(),
                                response.header("Content-Length")?.trim()?.toLongOrNull() ?: -1L,
                            )
                            if (declaredBytes > maxArchiveBytes) {
                                call.cancel()
                                staging.delete()
                                lastError = "yt-dlp payload exceeds maximum size ($declaredBytes > $maxArchiveBytes bytes)"
                                return@withContext null
                            }
                            val digest = MessageDigest.getInstance("SHA-256")
                            val buffer = ByteArray(65_536)
                            var totalBytes = 0L

                            body.byteStream().use { input ->
                                FileOutputStream(staging).use { output ->
                                    while (true) {
                                        currentCoroutineContext().ensureActive()
                                        val read = input.read(buffer)
                                        if (read <= 0) break
                                        if (totalBytes + read > maxArchiveBytes) {
                                            call.cancel()
                                            throw IOException("yt-dlp payload exceeds maximum size ($maxArchiveBytes bytes)")
                                        }
                                        output.write(buffer, 0, read)
                                        digest.update(buffer, 0, read)
                                        totalBytes += read
                                    }
                                    output.fd.sync()
                                }
                            }

                            if (totalBytes < 100_000L) {
                                staging.delete()
                                lastError = "Downloaded yt-dlp payload too small ($totalBytes bytes)"
                                return@withContext null
                            }

                            if (!looksLikeZipappOrExecutable(staging)) {
                                staging.delete()
                                lastError = "Downloaded yt-dlp payload is not a valid zipapp"
                                return@withContext null
                            }

                            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                            if (actualSha != expectedSha) {
                                staging.delete()
                                lastError = "SHA-256 mismatch for yt-dlp (expected $expectedSha, got $actualSha)"
                                return@withContext null
                            }
                            actualSha
                        }
                    }
                } finally {
                    response.close()
                }
                if (verifiedSha != null) {
                    val performSwap: suspend () -> Unit = {
                        withContext(Dispatchers.IO) {
                            installStagedBinary(staging, targetBinaryFile, backup)
                            versionMarkerFile.writeText("${manifest.version}\n", Charsets.UTF_8)
                            shaMarkerFile.writeText("$verifiedSha\n", Charsets.UTF_8)
                        }
                    }
                    if (withSwapGate != null) {
                        withSwapGate(performSwap)
                    } else {
                        performSwap()
                    }
                    return@withContext ToolUpdateResult(
                        updated = true,
                        previousVersion = knownCurrent,
                        currentVersion = manifest.version,
                        sha256Verified = true,
                        message = if (knownCurrent != null) {
                            "Updated yt-dlp $knownCurrent -> ${manifest.version}"
                        } else {
                            "Installed yt-dlp ${manifest.version}"
                        },
                    )
                }
            } catch (cancelled: CancellationException) {
                call.cancel()
                staging.delete()
                throw cancelled
            } catch (error: IOException) {
                staging.delete()
                lastError = error.message ?: "Network error downloading yt-dlp"
            }
        }

        ToolUpdateResult(
            updated = false,
            previousVersion = knownCurrent,
            currentVersion = knownCurrent,
            sha256Verified = false,
            message = lastError,
        )
    }

    internal fun installStagedBinary(
        staging: File,
        targetBinaryFile: File,
        backup: File,
    ) {
        staging.setExecutable(true, true)
        backup.delete()
        var movedToBackup = false
        if (targetBinaryFile.exists()) {
            if (renameFile(targetBinaryFile, backup)) {
                movedToBackup = true
            } else {
                targetBinaryFile.delete()
            }
        }
        try {
            if (!renameFile(staging, targetBinaryFile)) {
                copyFile(staging, targetBinaryFile)
                staging.delete()
            }
            targetBinaryFile.setExecutable(true, true)
            backup.delete()
        } catch (error: Throwable) {
            if (movedToBackup && backup.exists()) {
                runCatching {
                    if (targetBinaryFile.exists()) targetBinaryFile.delete()
                    if (!renameFile(backup, targetBinaryFile)) {
                        copyFile(backup, targetBinaryFile)
                        backup.delete()
                    }
                    targetBinaryFile.setExecutable(true, true)
                }
            }
            throw error
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun awaitCall(call: Call): Response {
        return suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (!cont.isCancelled) {
                        cont.resumeWithException(e)
                    }
                }

                override fun onResponse(call: Call, response: Response) {
                    if (!cont.isActive) {
                        response.close()
                        return
                    }
                    cont.resume(response) { _, res, _ ->
                        res.close()
                    }
                }
            })
        }
    }

    data class UpdateTarget(
        val url: String,
        val sendAuthHeader: Boolean,
    )

    companion object {
        const val MAX_YTDLP_BYTES: Long = 64L * 1024L * 1024L

        fun normalizeSha256(raw: String?): String =
            raw.orEmpty().trim().removePrefix("sha256:").removePrefix("SHA256:").trim().lowercase()

        fun computeSha256Hex(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(65_536)
            FileInputStream(file).use { input ->
                while (true) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    digest.update(buffer, 0, read)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        fun matchesSha256(file: File, expectedHex: String): Boolean {
            val expected = normalizeSha256(expectedHex)
            if (!SHA256_HEX_REGEX.matches(expected) || !file.isFile) return false
            return computeSha256Hex(file) == expected
        }

        fun looksLikeZipappOrExecutable(file: File): Boolean {
            if (!file.isFile || file.length() < 4) return false
            val head = ByteArray(4)
            FileInputStream(file).use { if (it.read(head) < 4) return false }
            val isShebang = head[0] == '#'.code.toByte() && head[1] == '!'.code.toByte()
            val isZip = head[0] == 0x50.toByte() && head[1] == 0x4b.toByte() && head[2] == 0x03.toByte() && head[3] == 0x04.toByte()
            return isShebang || isZip
        }

        fun isSameOrigin(a: HttpUrl, b: HttpUrl): Boolean {
            return a.scheme.equals(b.scheme, ignoreCase = true) &&
                a.host.equals(b.host, ignoreCase = true) &&
                a.port == b.port
        }

        private fun isSafeRelativeProxyPath(path: String): Boolean {
            if (!path.startsWith("/") || path.startsWith("//") || path.contains('\\')) return false
            if (path.any { it.code < 0x20 || it.code == 0x7F }) return false
            val withoutQuery = path.substringBefore('?').substringBefore('#')
            return withoutQuery.split('/').none { segment ->
                if (segment == "..") return@none true
                val decoded = try {
                    URLDecoder.decode(segment, StandardCharsets.UTF_8.name())
                } catch (_: IllegalArgumentException) {
                    return@none true
                }
                decoded == ".." || decoded.contains('/') || decoded.contains('\\')
            }
        }

        fun resolveTargets(
            apiBaseUrl: String?,
            proxyPath: String?,
            directUrl: String?,
        ): List<UpdateTarget> {
            val targets = mutableListOf<UpdateTarget>()
            val cleanBase = apiBaseUrl?.trim()?.let { NodeSettings.normalizeBaseUrl(it) }?.ifBlank { null }
            val baseHttpUrl = cleanBase?.toHttpUrlOrNull()
            val cleanProxy = proxyPath?.trim()?.ifBlank { null }
            if (cleanBase != null && baseHttpUrl != null && cleanProxy != null) {
                val resolved = when {
                    cleanProxy.startsWith("http://", ignoreCase = true) ||
                        cleanProxy.startsWith("https://", ignoreCase = true) -> {
                        cleanProxy.toHttpUrlOrNull()?.takeIf { isSameOrigin(baseHttpUrl, it) }?.toString()
                    }
                    else -> {
                        val path = if (cleanProxy.startsWith("/")) cleanProxy else "/$cleanProxy"
                        if (isSafeRelativeProxyPath(path)) {
                            "$cleanBase$path".toHttpUrlOrNull()?.takeIf { isSameOrigin(baseHttpUrl, it) }?.toString()
                        } else {
                            null
                        }
                    }
                }
                if (resolved != null) {
                    targets.add(UpdateTarget(url = resolved, sendAuthHeader = true))
                }
            }
            val cleanDirect = directUrl?.trim()?.ifBlank { null }
            val parsedDirect = cleanDirect?.toHttpUrlOrNull()
            if (
                parsedDirect != null &&
                (parsedDirect.isHttps || (baseHttpUrl != null && isSameOrigin(baseHttpUrl, parsedDirect))) &&
                targets.none { it.url == parsedDirect.toString() }
            ) {
                targets.add(UpdateTarget(url = parsedDirect.toString(), sendAuthHeader = false))
            }
            return targets
        }
    }
}
