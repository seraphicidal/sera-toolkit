package dev.sera.node.data

import dev.sera.node.extractor.runCatchingCancellable
import dev.sera.node.model.AcceptedResponse
import dev.sera.node.model.AndroidAppUpdateInfo
import dev.sera.node.model.ClaimRequest
import dev.sera.node.model.DisconnectRequest
import dev.sera.node.model.FailedRequest
import dev.sera.node.model.FileUploadStatusResponse
import dev.sera.node.model.NodeUpdateManifest
import dev.sera.node.model.ProgressRequest
import dev.sera.node.model.ProgressResponse
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.ResolvedBody
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.SeraJson
import dev.sera.node.model.TaskActivityEntry
import dev.sera.node.model.TaskActivityResponse
import dev.sera.node.model.YtdlpUpdateInfo
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.encodeToString
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

class SeraNodeApiClient(
    baseHttpClient: OkHttpClient,
    githubApiBaseUrl: String = "https://api.github.com",
    githubRawBaseUrl: String = "https://raw.githubusercontent.com",
    githubWebBaseUrl: String = "https://github.com",
) {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()
    private val octetStreamMediaType = "application/octet-stream".toMediaType()

    private val enforceHttpsForRemoteInterceptor = okhttp3.Interceptor { chain ->
        val reqUrl = chain.request().url
        if (reqUrl.scheme.equals("http", ignoreCase = true) && !isLoopbackHost(reqUrl.host)) {
            throw IOException("CLEARTEXT communication to ${reqUrl.host} not permitted")
        }
        chain.proceed(chain.request())
    }

    private val claimClient: OkHttpClient = baseHttpClient.newBuilder()
        .addInterceptor(enforceHttpsForRemoteInterceptor)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(65, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .callTimeout(70, TimeUnit.SECONDS)
        .build()

    private val apiClient: OkHttpClient = baseHttpClient.newBuilder()
        .addInterceptor(enforceHttpsForRemoteInterceptor)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .callTimeout(35, TimeUnit.SECONDS)
        .build()

    private val uploadClient: OkHttpClient = baseHttpClient.newBuilder()
        .addInterceptor(enforceHttpsForRemoteInterceptor)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(2, TimeUnit.MINUTES)
        .writeTimeout(2, TimeUnit.MINUTES)
        .callTimeout(0, TimeUnit.MILLISECONDS)
        .retryOnConnectionFailure(false)
        .build()

    private val testClient: OkHttpClient = baseHttpClient.newBuilder()
        .addInterceptor(enforceHttpsForRemoteInterceptor)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .callTimeout(12, TimeUnit.SECONDS)
        .build()

    private val githubClient = SeraNodeGithubClient(
        apiClient = apiClient,
        githubApiBaseUrl = githubApiBaseUrl,
        githubRawBaseUrl = githubRawBaseUrl,
        githubWebBaseUrl = githubWebBaseUrl,
    )

    suspend fun testConnection(
        baseUrl: String,
        token: String,
        expectedNodeId: String? = null,
    ): ConnectionTestResult {
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/updates/manifest")
        val parsedUrl = url.toHttpUrlOrNull()
            ?: return ConnectionTestResult.Failure("Invalid server URL")
        val authHeader = runCatching { formatBearerHeader(token) }.getOrElse {
            return ConnectionTestResult.Failure("Invalid node token")
        }
        val request = Request.Builder()
            .url(parsedUrl)
            .header("Authorization", authHeader)
            .get()
            .build()
        val startedNs = System.nanoTime()
        return try {
            executeOkHttpCall(testClient.newCall(request)) { res ->
                val latencyMs = ((System.nanoTime() - startedNs) / 1_000_000L).coerceAtLeast(0L)
                when (res.code) {
                    401 -> ConnectionTestResult.AuthRejected(
                        statusCode = 401,
                        message = "Authentication rejected (HTTP 401). Verify your Node Token.",
                    )
                    403 -> ConnectionTestResult.AuthRejected(
                        statusCode = 403,
                        message = "Access forbidden (HTTP 403). Verify Node Token and Node ID match SERA_EXTRACTION_NODE_TOKENS.",
                    )
                    404 -> ConnectionTestResult.Failure(
                        "Endpoint not found (HTTP 404). Check that Server URL points to your SERA API.",
                    )
                    502, 503, 504 -> ConnectionTestResult.Failure(
                        "Server unavailable behind proxy (HTTP ${res.code}). Check that SERA API is running.",
                    )
                    in 200..299 -> {
                        val cleanExpectedId = expectedNodeId?.trim()?.takeIf { it.isNotEmpty() }
                        val serverNodeId = res.header("X-Sera-Node-Id")?.trim()?.takeIf { it.isNotEmpty() }
                        if (
                            cleanExpectedId != null &&
                            serverNodeId != null &&
                            !serverNodeId.equals("legacy", ignoreCase = true) &&
                            serverNodeId != cleanExpectedId
                        ) {
                            return@executeOkHttpCall ConnectionTestResult.AuthRejected(
                                statusCode = 403,
                                message = "Node ID \"$cleanExpectedId\" does not match token identity \"$serverNodeId\".",
                            )
                        }
                        val raw = res.body?.string().orEmpty()
                        val manifest = runCatching {
                            SeraJson.decodeFromString<NodeUpdateManifest>(raw)
                        }.getOrNull()
                        ConnectionTestResult.Success(
                            latencyMs = latencyMs,
                            message = "Connected (${latencyMs} ms)",
                            manifestHash = manifest?.manifestHash?.takeIf { it.isNotBlank() }
                                ?: res.header("X-Sera-Manifest-Hash")?.trim()?.takeIf { it.isNotEmpty() },
                        )
                    }
                    else -> ConnectionTestResult.Failure("Server returned HTTP ${res.code}")
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (err: Throwable) {
            ConnectionTestResult.Failure(formatConnectionError(err, parsedUrl))
        }
    }

    suspend fun claim(
        baseUrl: String,
        token: String,
        requestPayload: ClaimRequest,
        onActiveCall: (Call?) -> Unit = {},
    ): ClaimOutcome {
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/claim")
        val body = SeraJson.encodeToString(requestPayload).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .post(body)
            .build()

        val startedAt = System.currentTimeMillis()
        val call = claimClient.newCall(request)
        onActiveCall(call)
        return try {
            executeOkHttpCall(call) { res ->
                val elapsedMs = System.currentTimeMillis() - startedAt
                val manifestHash = res.header("X-Sera-Manifest-Hash")?.trim()?.ifEmpty { null }
                when (res.code) {
                    204 -> ClaimOutcome.NoTask(elapsedMs, manifestHash)
                    401, 403 -> throw FatalAuthException(res.code)
                    in 200..299 -> {
                        val raw = res.body?.string().orEmpty()
                        val task = SeraJson.decodeFromString<RemoteTask>(raw)
                        ClaimOutcome.Task(task, manifestHash)
                    }
                    else -> throw ApiStatusException(
                        statusCode = res.code,
                        bodyText = res.body?.string().orEmpty().take(500),
                        retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                    )
                }
            }
        } finally {
            onActiveCall(null)
        }
    }

    suspend fun disconnect(
        baseUrl: String,
        token: String,
        nodeId: String,
    ) {
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/disconnect")
        val body = SeraJson.encodeToString(DisconnectRequest(nodeId = nodeId)).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .post(body)
            .build()

        runCatchingCancellable {
            executeOkHttpCall(testClient.newCall(request)) { }
        }
    }

    suspend fun reportProgress(
        baseUrl: String,
        token: String,
        taskId: String,
        progress: ProgressRequest,
    ): ProgressResponse {
        val safeTaskId = requireValidNodeTaskId(taskId)
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/$safeTaskId/progress")
        val body = SeraJson.encodeToString(progress).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .post(body)
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    if (raw.isBlank()) ProgressResponse(false)
                    else SeraJson.decodeFromString<ProgressResponse>(raw)
                }
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun submitResolved(
        baseUrl: String,
        token: String,
        taskId: String,
        media: ResolvedMedia,
    ): AcceptedResponse {
        val safeTaskId = requireValidNodeTaskId(taskId)
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/$safeTaskId/resolved")
        val body = SeraJson.encodeToString(ResolvedBody(media)).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .post(body)
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    val parsed = if (raw.isBlank()) AcceptedResponse(true)
                    else SeraJson.decodeFromString<AcceptedResponse>(raw)
                    if (!parsed.accepted) {
                        throw ApiStatusException(res.code, "server rejected resolved payload")
                    }
                    parsed
                }
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun queryFileStatus(
        baseUrl: String,
        token: String,
        taskId: String,
        fileName: String,
    ): FileUploadStatusResponse {
        val safeTaskId = requireValidNodeTaskId(taskId)
        val endpoint = buildEndpointUrl(baseUrl, "/internal/extraction/$safeTaskId/file")
            .toHttpUrlOrNull()
            ?.newBuilder()
            ?.addQueryParameter("name", fileName)
            ?.build()
            ?: throw IllegalArgumentException("Invalid API URL: $baseUrl")

        val request = Request.Builder()
            .url(endpoint)
            .header("Authorization", formatBearerHeader(token))
            .get()
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    if (raw.isBlank()) FileUploadStatusResponse()
                    else SeraJson.decodeFromString<FileUploadStatusResponse>(raw)
                }
                else -> throw ApiStatusException(res.code, res.body?.string().orEmpty().take(300))
            }
        }
    }

    suspend fun uploadFile(
        baseUrl: String,
        token: String,
        taskId: String,
        file: File,
        fileName: String,
        mimeType: String,
        offsetBytes: Long = 0L,
        onBytesDelta: (Long) -> Unit = {},
    ): AcceptedResponse {
        val safeTaskId = requireValidNodeTaskId(taskId)
        val totalSize = file.length()
        val safeOffset = offsetBytes.coerceIn(0L, totalSize)
        val remainingBytes = (totalSize - safeOffset).coerceAtLeast(0L)

        val endpointBuilder = buildEndpointUrl(baseUrl, "/internal/extraction/$safeTaskId/file")
            .toHttpUrlOrNull()
            ?.newBuilder()
            ?.addQueryParameter("name", fileName)
            ?.addQueryParameter("mime", mimeType)
            ?: throw IllegalArgumentException("Invalid API URL: $baseUrl")
        if (safeOffset > 0L) {
            endpointBuilder.addQueryParameter("offset", safeOffset.toString())
        }
        val endpoint = endpointBuilder.build()

        val streamingBody = object : RequestBody() {
            override fun contentType(): MediaType = octetStreamMediaType

            override fun contentLength(): Long = remainingBytes

            override fun isOneShot(): Boolean = true

            override fun writeTo(sink: BufferedSink) {
                FileInputStream(file).use { input ->
                    if (safeOffset > 0L) {
                        input.channel.position(safeOffset)
                    }
                    val buffer = ByteArray(256 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        sink.write(buffer, 0, read)
                        onBytesDelta(read.toLong())
                    }
                }
            }
        }

        val reqBuilder = Request.Builder()
            .url(endpoint)
            .header("Authorization", formatBearerHeader(token))
        if (safeOffset > 0L && totalSize > safeOffset) {
            reqBuilder.header("Content-Range", "bytes $safeOffset-${totalSize - 1}/$totalSize")
        }
        val request = reqBuilder.post(streamingBody).build()

        return executeOkHttpCall(uploadClient.newCall(request)) { res ->
            when (res.code) {
                409 -> {
                    val raw = res.body?.string().orEmpty()
                    val parsed = runCatching {
                        if (raw.isBlank()) null else SeraJson.decodeFromString<AcceptedResponse>(raw)
                    }.getOrNull()
                    if (parsed?.superseded == true && parsed.cancelled != true) {
                        throw ApiStatusException(409, "upload superseded for $fileName")
                    }
                    throw TaskCancelledException()
                }
                401, 403 -> throw FatalAuthException(res.code)
                416 -> {
                    val serverReceived = res.header("X-Sera-Received-Bytes")?.toLongOrNull() ?: 0L
                    throw UploadOffsetMismatchException(serverReceived)
                }
                400, 404, 413, 415 -> throw NonRetryableUploadException(
                    res.code,
                    "Upload of $fileName rejected (${res.code}): ${res.body?.string().orEmpty().take(300)}",
                )
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    val parsed = if (raw.isBlank()) AcceptedResponse(true, totalSize)
                    else SeraJson.decodeFromString<AcceptedResponse>(raw)
                    if (parsed.cancelled == true) throw TaskCancelledException()
                    if (!parsed.accepted) {
                        throw ApiStatusException(res.code, "server did not accept uploaded file $fileName")
                    }
                    if (parsed.complete == false) {
                        throw UploadOffsetMismatchException(parsed.sizeBytes ?: 0L)
                    }
                    parsed
                }
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun completeTask(
        baseUrl: String,
        token: String,
        taskId: String,
    ): AcceptedResponse {
        val safeTaskId = requireValidNodeTaskId(taskId)
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/$safeTaskId/complete")
        val body = "{}".toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .post(body)
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    val parsed = if (raw.isBlank()) AcceptedResponse(true)
                    else SeraJson.decodeFromString<AcceptedResponse>(raw)
                    if (!parsed.accepted) {
                        throw ApiStatusException(res.code, "server did not accept completion")
                    }
                    parsed
                }
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun failTask(
        baseUrl: String,
        token: String,
        taskId: String,
        failure: FailedRequest,
    ) {
        val safeTaskId = requireValidNodeTaskId(taskId)
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/$safeTaskId/failed")
        val body = SeraJson.encodeToString(failure).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .post(body)
            .build()

        executeOkHttpCall(apiClient.newCall(request)) { res ->
            if (res.code == 401 || res.code == 403) throw FatalAuthException(res.code)
            if (!res.isSuccessful) {
                throw ApiStatusException(res.code, res.body?.string().orEmpty().take(300))
            }
        }
    }

    suspend fun fetchActivity(
        baseUrl: String,
        token: String,
        limit: Int = 150,
    ): List<TaskActivityEntry> {
        val clampedLimit = limit.coerceIn(1, 200)
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/activity")
            .toHttpUrlOrNull()
            ?.newBuilder()
            ?.addQueryParameter("limit", clampedLimit.toString())
            ?.build()
            ?: throw IllegalArgumentException("Invalid API URL: $baseUrl")
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .get()
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                404 -> throw ActivityEndpointUnavailableException()
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    if (raw.isBlank()) {
                        emptyList()
                    } else {
                        SeraJson.decodeFromString<TaskActivityResponse>(raw).entries
                    }
                }
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun clearServerActivity(
        baseUrl: String,
        token: String,
    ): Boolean {
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/activity")
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .delete()
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                404 -> false
                in 200..299 -> true
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun fetchUpdateManifest(
        baseUrl: String,
        token: String,
    ): NodeUpdateManifest {
        val url = buildEndpointUrl(baseUrl, "/internal/extraction/updates/manifest")
        val request = Request.Builder()
            .url(url)
            .header("Authorization", formatBearerHeader(token))
            .get()
            .build()

        return executeOkHttpCall(apiClient.newCall(request)) { res ->
            when (res.code) {
                401, 403 -> throw FatalAuthException(res.code)
                in 200..299 -> {
                    val raw = res.body?.string().orEmpty()
                    SeraJson.decodeFromString<NodeUpdateManifest>(raw)
                }
                else -> throw ApiStatusException(
                    statusCode = res.code,
                    bodyText = res.body?.string().orEmpty().take(500),
                    retryAfterSeconds = res.header("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it > 0L },
                )
            }
        }
    }

    suspend fun fetchGithubLatestAndroidUpdate(repo: String): AndroidAppUpdateInfo? =
        githubClient.fetchLatestAndroidUpdate(repo)

    suspend fun fetchGithubYtdlpManifest(repo: String): YtdlpUpdateInfo? =
        githubClient.fetchYtdlpManifest(repo)

    internal fun isTrustedGithubUrl(rawUrl: String): Boolean =
        githubClient.isTrustedGithubUrl(rawUrl)

    companion object {
        private val LOWER_SHA256_REGEX = Regex("^[a-f0-9]{64}$")
        private val WHITESPACE_REGEX = Regex("\\s+")
        private val TAG_BUILD_SUFFIX_REGEX = Regex("\\+(\\d+)$")
        private val TAG_EXPLICIT_BUILD_REGEX = Regex("^(?:build|code)[-_]?(\\d+)$", RegexOption.IGNORE_CASE)

        fun isLoopbackHost(host: String): Boolean {
            val lower = host.trim().trim('[', ']').lowercase()
            return lower == "localhost" ||
                lower == "127.0.0.1" ||
                lower == "10.0.2.2" ||
                lower == "::1" ||
                lower.startsWith("127.")
        }

        fun buildEndpointUrl(baseUrl: String, path: String): String {
            val normalizedBase = NodeSettings.normalizeBaseUrl(baseUrl)
            val normalizedPath = if (path.startsWith("/")) path else "/$path"
            return "$normalizedBase$normalizedPath"
        }

        fun formatConnectionError(err: Throwable, targetUrl: HttpUrl? = null): String {
            val host = targetUrl?.host?.takeIf { it.isNotBlank() }
            val hostSuffix = if (host != null) " for $host" else ""
            val message = err.message.orEmpty()
            return when {
                err is UnknownHostException ->
                    "DNS lookup failed$hostSuffix. Check Server URL, Wi-Fi/Mobile Data, or Private DNS."
                err is SSLPeerUnverifiedException || err is SSLHandshakeException || err is SSLException -> {
                    val detail = message.take(120).ifBlank { "TLS handshake failed" }
                    "TLS/SSL error$hostSuffix ($detail). Use the HTTPS domain URL instead of a raw IP."
                }
                err is SocketTimeoutException ->
                    "Connection timed out$hostSuffix. Check server reachability and network."
                err is ConnectException -> {
                    val detail = message.take(100).ifBlank { "connection refused" }
                    "Could not connect$hostSuffix ($detail)."
                }
                message.contains("CLEARTEXT", ignoreCase = true) ->
                    "Cleartext HTTP blocked$hostSuffix. Use https:// for remote servers."
                else -> message.take(200).ifBlank { "Connection failed" }
            }
        }

        fun parseChecksumLine(checksumText: String, assetName: String): String? {
            val nonBlankLines = checksumText.lineSequence()
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .toList()
            val singleLine = nonBlankLines.size == 1
            for (trimmed in nonBlankLines) {
                val parts = trimmed.split(WHITESPACE_REGEX, limit = 2)
                if (parts.isEmpty()) continue
                val hash = parts[0].lowercase()
                if (!LOWER_SHA256_REGEX.matches(hash)) continue
                if (parts.size == 1) {
                    if (singleLine) return hash
                    continue
                }
                val target = parts[1].removePrefix("*").trim()
                if (target == assetName || target.endsWith("/$assetName")) {
                    return hash
                }
            }
            return null
        }

        fun parseVersionCodeFromTag(tag: String): Int? {
            val trimmed = tag.trim()
            val buildSuffix = TAG_BUILD_SUFFIX_REGEX.find(trimmed)?.groupValues?.get(1)?.toIntOrNull()
            if (buildSuffix != null && buildSuffix > 0) return buildSuffix
            val explicitBuild = TAG_EXPLICIT_BUILD_REGEX
                .matchEntire(trimmed)
                ?.groupValues?.get(1)?.toIntOrNull()
            if (explicitBuild != null && explicitBuild > 0) return explicitBuild
            return trimmed.toIntOrNull()?.takeIf { it > 0 }
        }
    }
}
