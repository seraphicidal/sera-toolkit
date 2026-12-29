package dev.sera.node.extractor

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resumeWithException
import kotlin.math.max
import kotlin.math.min

private const val DEFAULT_MAX_REDIRECTS = 5
private const val DNS_CACHE_TTL_NS = 30_000_000_000L
private const val DNS_CACHE_MAX_ENTRIES = 256
private const val PARALLEL_DOWNLOAD_MIN_BYTES = 4L * 1024L * 1024L
private const val PARALLEL_DOWNLOAD_CONNECTIONS = 4
private val ALLOWED_PORTS = setOf(80, 443)
private val REDIRECT_STATUS_CODES = setOf(301, 302, 303, 307, 308)

class BlockedAddressIoException(message: String) : IOException(message)

private class DirectByteArrayOutputStream(initialCapacity: Int) : ByteArrayOutputStream(initialCapacity) {
    fun toUtf8String(): String = String(buf, 0, count, Charsets.UTF_8)
}

private data class CachedDnsEntry(
    val addresses: List<InetAddress>,
    val expiresAtNs: Long,
)

private class CachingIpv4FirstDns(
    private val delegate: Dns,
) : Dns {
    private val cache = ConcurrentHashMap<String, CachedDnsEntry>()

    override fun lookup(hostname: String): List<InetAddress> {
        val key = hostname.lowercase().trim().trimEnd('.')
        val now = System.nanoTime()
        cache[key]?.let { entry ->
            if (entry.expiresAtNs > now) return entry.addresses
        }
        val resolved = delegate.lookup(hostname)
        val ordered = if (resolved.size > 1) {
            val v4 = resolved.filterIsInstance<Inet4Address>()
            val v6 = resolved.filter { it !is Inet4Address }
            if (v4.isNotEmpty() && v6.isNotEmpty()) v4 + v6 else resolved
        } else {
            resolved
        }
        if (ordered.isNotEmpty()) {
            if (cache.size >= DNS_CACHE_MAX_ENTRIES) cache.clear()
            cache[key] = CachedDnsEntry(ordered, now + DNS_CACHE_TTL_NS)
        }
        return ordered
    }
}

class OkHttpFetcher(
    private val baseClient: OkHttpClient,
    private val dnsResolver: Dns = Dns.SYSTEM,
) : HttpFetcher {

    private val effectiveDns: Dns = if (dnsResolver === Dns.SYSTEM) {
        CachingIpv4FirstDns(dnsResolver)
    } else {
        dnsResolver
    }

    private val publicGuardedDns = object : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            val cleanHost = hostname.lowercase().trim().trimEnd('.')
            if (isBlockedLocalHostname(cleanHost)) {
                throw BlockedAddressIoException("blocked local host $cleanHost")
            }
            val resolved = effectiveDns.lookup(hostname)
            if (resolved.isEmpty() || resolved.any { !isPublicInetAddress(it) }) {
                throw BlockedAddressIoException("non-public dns resolution for $cleanHost")
            }
            return resolved
        }
    }

    private val publicClient: OkHttpClient = baseClient.newBuilder()
        .dns(publicGuardedDns)
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(0L, TimeUnit.MILLISECONDS)
        .build()

    private val privateAllowedClient: OkHttpClient = baseClient.newBuilder()
        .dns(effectiveDns)
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(0L, TimeUnit.MILLISECONDS)
        .build()

    private fun newTimedCall(
        allowPrivateAddresses: Boolean,
        request: Request,
        timeoutMs: Long,
    ): Call {
        val client = if (allowPrivateAddresses) privateAllowedClient else publicClient
        return client.newCall(request).apply {
            timeout().timeout(timeoutMs.coerceAtLeast(1_000L), TimeUnit.MILLISECONDS)
        }
    }

    override suspend fun fetchText(
        url: HttpUrl,
        maxBytes: Long,
        headers: Map<String, String>,
        keepCookies: Boolean,
        allowPrivateAddresses: Boolean,
        timeoutMs: Long,
        userAgent: String,
        isCancelled: () -> Boolean,
    ): HttpTextResponse = withContext(Dispatchers.IO) {
        val opened = openWithRedirects(
            initialUrl = url,
            headers = headers,
            keepCookies = keepCookies,
            allowPrivateAddresses = allowPrivateAddresses,
            timeoutMs = timeoutMs,
            userAgent = userAgent,
            allowUrl = { true },
            isCancelled = isCancelled,
        )
        try {
            withImmediateCancelHook(
                onCancel = { opened.call.cancel() },
                isCancelled = isCancelled,
            ) {
                withContext(Dispatchers.IO) {
                    val response = opened.response
                    if (response.code >= 400) {
                        throw seraError(
                            if (response.code == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                            detail = "GET ${response.code}",
                        )
                    }
                    val bodyText = readBoundedText(response, maxBytes, isCancelled)
                    HttpTextResponse(
                        body = bodyText,
                        url = opened.finalUrl.toString(),
                        status = response.code,
                        headers = extractHeaders(response),
                    )
                }
            }
        } finally {
            opened.response.close()
        }
    }

    override suspend fun head(
        url: HttpUrl,
        headers: Map<String, String>,
        allowPrivateAddresses: Boolean,
        timeoutMs: Long,
        userAgent: String,
        isCancelled: () -> Boolean,
    ): HttpHeadResponse = withContext(Dispatchers.IO) {
        val opened = openWithRedirects(
            initialUrl = url,
            headers = headers,
            keepCookies = false,
            allowPrivateAddresses = allowPrivateAddresses,
            timeoutMs = timeoutMs,
            userAgent = userAgent,
            allowUrl = { true },
            isCancelled = isCancelled,
            method = "HEAD",
        )
        opened.response.use { response ->
            val contentType = response.header("content-type")
            val contentLength = response.header("content-length")?.toLongOrNull()?.takeIf { it > 0L }
            HttpHeadResponse(
                status = response.code,
                contentType = contentType,
                contentLength = contentLength,
                url = opened.finalUrl.toString(),
            )
        }
    }

    override suspend fun probeGet(
        url: HttpUrl,
        headers: Map<String, String>,
        allowPrivateAddresses: Boolean,
        timeoutMs: Long,
        userAgent: String,
        isCancelled: () -> Boolean,
    ): HttpHeadResponse = withContext(Dispatchers.IO) {
        val mergedHeaders = LinkedHashMap<String, String>(headers.size + 1)
        mergedHeaders.putAll(headers)
        mergedHeaders["Range"] = "bytes=0-0"
        val opened = openWithRedirects(
            initialUrl = url,
            headers = mergedHeaders,
            keepCookies = false,
            allowPrivateAddresses = allowPrivateAddresses,
            timeoutMs = timeoutMs,
            userAgent = userAgent,
            allowUrl = { true },
            isCancelled = isCancelled,
            method = "GET",
        )
        try {
            val response = opened.response
            val contentType = response.header("content-type")
            val contentLength = parseProbeContentLength(
                status = response.code,
                contentRangeHeader = response.header("content-range"),
                contentLengthHeader = response.header("content-length"),
            )
            HttpHeadResponse(
                status = response.code,
                contentType = contentType,
                contentLength = contentLength,
                url = opened.finalUrl.toString(),
            )
        } finally {
            opened.call.cancel()
            opened.response.close()
        }
    }

    override suspend fun fetchNoFollow(
        url: HttpUrl,
        maxBytes: Long,
        headers: Map<String, String>,
        allowPrivateAddresses: Boolean,
        timeoutMs: Long,
        userAgent: String,
        isCancelled: () -> Boolean,
    ): HttpTextResponse = withContext(Dispatchers.IO) {
        validateDestination(url, allowPrivateAddresses)
        val reqBuilder = Request.Builder().url(url).get()
        reqBuilder.header("User-Agent", userAgent)
        for ((k, v) in headers) reqBuilder.header(k, v)
        val call = newTimedCall(allowPrivateAddresses, reqBuilder.build(), timeoutMs)
        val response = executeCall(call, isCancelled)
        try {
            withImmediateCancelHook(
                onCancel = { call.cancel() },
                isCancelled = isCancelled,
            ) {
                withContext(Dispatchers.IO) {
                    val bodyText = readBoundedText(response, maxBytes, isCancelled, truncateOnLimit = true)
                    HttpTextResponse(
                        body = bodyText,
                        url = url.toString(),
                        status = response.code,
                        headers = extractHeaders(response),
                    )
                }
            }
        } finally {
            response.close()
        }
    }

    override suspend fun postForm(
        url: HttpUrl,
        formBody: String,
        headers: Map<String, String>,
        maxBytes: Long,
        allowPrivateAddresses: Boolean,
        timeoutMs: Long,
        userAgent: String,
        isCancelled: () -> Boolean,
    ): HttpTextResponse = withContext(Dispatchers.IO) {
        validateDestination(url, allowPrivateAddresses)
        val body = formBody.toRequestBody("application/x-www-form-urlencoded".toMediaType())
        val reqBuilder = Request.Builder().url(url).post(body)
        reqBuilder.header("User-Agent", userAgent)
        for ((k, v) in headers) reqBuilder.header(k, v)
        val call = newTimedCall(allowPrivateAddresses, reqBuilder.build(), timeoutMs)
        val response = executeCall(call, isCancelled)
        try {
            withImmediateCancelHook(
                onCancel = { call.cancel() },
                isCancelled = isCancelled,
            ) {
                withContext(Dispatchers.IO) {
                    val bodyText = readBoundedText(response, maxBytes, isCancelled)
                    HttpTextResponse(
                        body = bodyText,
                        url = url.toString(),
                        status = response.code,
                        headers = extractHeaders(response),
                    )
                }
            }
        } finally {
            response.close()
        }
    }

    override suspend fun downloadDirect(
        url: String,
        destination: File,
        maxBytes: Long,
        timeoutMs: Long,
        allowPrivateAddresses: Boolean,
        allowUrl: (HttpUrl) -> Boolean,
        isCancelled: () -> Boolean,
        onProgress: (DirectDownloadProgress) -> Unit,
    ): DirectDownloadResult = downloadDirectWithHeaders(
        url = url,
        destination = destination,
        maxBytes = maxBytes,
        timeoutMs = timeoutMs,
        headers = emptyMap(),
        allowPrivateAddresses = allowPrivateAddresses,
        allowUrl = allowUrl,
        isCancelled = isCancelled,
        onProgress = onProgress,
    )

    override suspend fun downloadDirectWithHeaders(
        url: String,
        destination: File,
        maxBytes: Long,
        timeoutMs: Long,
        headers: Map<String, String>,
        allowPrivateAddresses: Boolean,
        allowUrl: (HttpUrl) -> Boolean,
        isCancelled: () -> Boolean,
        onProgress: (DirectDownloadProgress) -> Unit,
    ): DirectDownloadResult = withContext(Dispatchers.IO) {
        val parsed = url.toHttpUrlOrNull()
            ?: throw seraError(SeraErrorCode.INVALID_URL, detail = "invalid url: $url")

        val mergedHeaders = LinkedHashMap<String, String>()
        mergedHeaders["Accept-Encoding"] = "identity"
        var customUa: String? = null
        for ((k, v) in headers) {
            if (k.equals("user-agent", ignoreCase = true)) {
                customUa = v
            } else {
                mergedHeaders[k] = v
            }
        }

        val opened = openWithRedirects(
            initialUrl = parsed,
            headers = mergedHeaders,
            keepCookies = false,
            allowPrivateAddresses = allowPrivateAddresses,
            timeoutMs = timeoutMs,
            userAgent = customUa ?: dev.sera.node.model.DEFAULT_INSTAGRAM_USER_AGENT,
            allowUrl = allowUrl,
            isCancelled = isCancelled,
        )

        try {
            withImmediateCancelHook(
                onCancel = { opened.call.cancel() },
                isCancelled = isCancelled,
            ) {
                withContext(Dispatchers.IO) {
                    val response = opened.response
                    if (response.code >= 400) {
                        throw seraError(
                            if (response.code == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                            detail = "GET ${response.code}",
                        )
                    }
                    val body = response.body
                        ?: throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "server returned an empty body")
                    val declared = body.contentLength().takeIf { it > 0L }
                    if (declared != null && declared > maxBytes) {
                        throw seraError(SeraErrorCode.TOO_LARGE, detail = "content-length $declared > $maxBytes")
                    }

                    val contentEncoding = response.header("content-encoding")?.trim()
                    val acceptRanges = response.header("accept-ranges")?.lowercase().orEmpty()
                    val etag = response.header("etag")?.trim()?.takeIf { it.isNotEmpty() && !it.startsWith("W/", ignoreCase = true) }
                    val canParallelize = response.code == 200 &&
                        declared != null &&
                        declared >= PARALLEL_DOWNLOAD_MIN_BYTES &&
                        contentEncoding.isNullOrEmpty() &&
                        acceptRanges.contains("bytes") &&
                        etag != null

                    if (canParallelize) {
                        val parallelOutcome = tryParallelRangeDownload(
                            initialOpened = opened,
                            totalBytes = declared!!,
                            etag = etag!!,
                            destination = destination,
                            headers = mergedHeaders,
                            userAgent = customUa ?: dev.sera.node.model.DEFAULT_INSTAGRAM_USER_AGENT,
                            timeoutMs = timeoutMs,
                            allowPrivateAddresses = allowPrivateAddresses,
                            allowUrl = allowUrl,
                            isCancelled = isCancelled,
                            onProgress = onProgress,
                        )
                        if (parallelOutcome != null) {
                            return@withContext parallelOutcome
                        }
                    }

                    destination.parentFile?.mkdirs()
                    var received = 0L
                    val startedAtNs = System.nanoTime()
                    var lastReportNs = startedAtNs
                    var hasReported = false
                    val buffer = ByteArray(256 * 1024)

                    body.byteStream().use { input ->
                        FileOutputStream(destination).use { output ->
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                if (isCancelled()) {
                                    opened.call.cancel()
                                    throw seraError(SeraErrorCode.CANCELLED)
                                }
                                val read = input.read(buffer)
                                if (read < 0) break
                                received += read
                                if (received > maxBytes) {
                                    opened.call.cancel()
                                    throw seraError(SeraErrorCode.TOO_LARGE, detail = "body exceeded $maxBytes bytes")
                                }
                                output.write(buffer, 0, read)
                                val nowNs = System.nanoTime()
                                if (!hasReported || nowNs - lastReportNs >= 250_000_000L) {
                                    hasReported = true
                                    lastReportNs = nowNs
                                    val elapsed = (nowNs - startedAtNs) / 1_000_000_000.0
                                    val speed = if (elapsed > 0.0) received / elapsed else null
                                    val eta = if (speed != null && speed > 0.0 && declared != null) {
                                        max(0.0, (declared - received) / speed)
                                    } else {
                                        null
                                    }
                                    onProgress(
                                        DirectDownloadProgress(
                                            bytesDownloaded = received,
                                            bytesTotal = declared,
                                            speedBytesPerSecond = speed,
                                            etaSeconds = eta,
                                        ),
                                    )
                                }
                            }
                            output.flush()
                        }
                    }

                    if (received == 0L) {
                        destination.delete()
                        throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "server returned an empty file")
                    }
                    if (declared != null && contentEncoding.isNullOrEmpty() && received < declared) {
                        destination.delete()
                        throw seraError(
                            SeraErrorCode.NETWORK_ERROR,
                            detail = "incomplete download: received $received of $declared bytes",
                        )
                    }

                    onProgress(
                        DirectDownloadProgress(
                            bytesDownloaded = received,
                            bytesTotal = declared,
                        ),
                    )

                    DirectDownloadResult(
                        bytes = received,
                        contentType = response.header("content-type"),
                        url = opened.finalUrl.toString(),
                    )
                }
            }
        } catch (cancelled: CancellationException) {
            destination.delete()
            throw cancelled
        } catch (error: Throwable) {
            destination.delete()
            if (error is SeraException) throw error
            if (error is BlockedAddressIoException) {
                throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = error.message, cause = error)
            }
            if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED, cause = error)
            if (error is InterruptedIOException) throw seraError(SeraErrorCode.TIMEOUT, cause = error)
            throw seraError(SeraErrorCode.NETWORK_ERROR, detail = error.message ?: "stream to disk failed", cause = error)
        } finally {
            opened.response.close()
        }
    }

    private suspend fun tryParallelRangeDownload(
        initialOpened: OpenedHttp,
        totalBytes: Long,
        etag: String,
        destination: File,
        headers: Map<String, String>,
        userAgent: String,
        timeoutMs: Long,
        allowPrivateAddresses: Boolean,
        allowUrl: (HttpUrl) -> Boolean,
        isCancelled: () -> Boolean,
        onProgress: (DirectDownloadProgress) -> Unit,
    ): DirectDownloadResult? {
        val partCount = PARALLEL_DOWNLOAD_CONNECTIONS
        val chunkSize = (totalBytes + partCount - 1L) / partCount
        val ranges = (0 until partCount).mapNotNull { idx ->
            val start = idx.toLong() * chunkSize
            if (start >= totalBytes) {
                null
            } else {
                val end = min(totalBytes - 1L, start + chunkSize - 1L)
                start to end
            }
        }
        if (ranges.size <= 1) return null

        val targetUrl = initialOpened.finalUrl
        val contentType = initialOpened.response.header("content-type")
        initialOpened.call.cancel()
        initialOpened.response.close()

        destination.parentFile?.mkdirs()
        val downloadedCounter = AtomicLong(0L)
        val startedAtNs = System.nanoTime()
        val lastReportNs = AtomicLong(startedAtNs)

        fun reportDelta(delta: Long) {
            val done = downloadedCounter.addAndGet(delta)
            val now = System.nanoTime()
            val prev = lastReportNs.get()
            if (now - prev >= 250_000_000L && lastReportNs.compareAndSet(prev, now)) {
                val elapsed = (now - startedAtNs) / 1_000_000_000.0
                val speed = if (elapsed > 0.0) done / elapsed else null
                val eta = if (speed != null && speed > 0.0) max(0.0, (totalBytes - done) / speed) else null
                onProgress(
                    DirectDownloadProgress(
                        bytesDownloaded = done,
                        bytesTotal = totalBytes,
                        speedBytesPerSecond = speed,
                        etaSeconds = eta,
                    ),
                )
            }
        }

        RandomAccessFile(destination, "rw").use { raf ->
            raf.setLength(totalBytes)
            val channel = raf.channel
            coroutineScope {
                ranges.map { (start, end) ->
                    async(Dispatchers.IO) {
                        val rangeHeaders = LinkedHashMap<String, String>(headers.size + 2)
                        rangeHeaders.putAll(headers)
                        rangeHeaders["Range"] = "bytes=$start-$end"
                        rangeHeaders["If-Range"] = etag
                        val chunkOpened = openWithRedirects(
                            initialUrl = targetUrl,
                            headers = rangeHeaders,
                            keepCookies = false,
                            allowPrivateAddresses = allowPrivateAddresses,
                            timeoutMs = timeoutMs,
                            userAgent = userAgent,
                            allowUrl = allowUrl,
                            isCancelled = isCancelled,
                        )
                        try {
                            val chunkResp = chunkOpened.response
                            if (chunkResp.code != 206) {
                                throw seraError(
                                    SeraErrorCode.NETWORK_ERROR,
                                    detail = "expected HTTP 206 for range $start-$end, got ${chunkResp.code}",
                                )
                            }
                            val chunkBody = chunkResp.body
                                ?: throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "empty range response")
                            val expectedLen = end - start + 1L
                            val buf = ByteArray(256 * 1024)
                            var offset = start
                            var chunkRead = 0L
                            chunkBody.byteStream().use { input ->
                                while (chunkRead < expectedLen) {
                                    currentCoroutineContext().ensureActive()
                                    if (isCancelled()) {
                                        chunkOpened.call.cancel()
                                        throw seraError(SeraErrorCode.CANCELLED)
                                    }
                                    val toRead = min(buf.size.toLong(), expectedLen - chunkRead).toInt()
                                    val read = input.read(buf, 0, toRead)
                                    if (read < 0) break
                                    writeFullyToChannel(channel, buf, read, offset)
                                    offset += read
                                    chunkRead += read
                                    reportDelta(read.toLong())
                                }
                            }
                            if (chunkRead < expectedLen) {
                                throw seraError(
                                    SeraErrorCode.NETWORK_ERROR,
                                    detail = "incomplete range $start-$end: got $chunkRead of $expectedLen",
                                )
                            }
                        } finally {
                            chunkOpened.response.close()
                        }
                    }
                }.awaitAll()
            }
        }

        val totalDone = downloadedCounter.get()
        if (totalDone != totalBytes) {
            destination.delete()
            throw seraError(
                SeraErrorCode.NETWORK_ERROR,
                detail = "incomplete parallel download: received $totalDone of $totalBytes bytes",
            )
        }
        onProgress(
            DirectDownloadProgress(
                bytesDownloaded = totalDone,
                bytesTotal = totalBytes,
            ),
        )
        return DirectDownloadResult(
            bytes = totalDone,
            contentType = contentType,
            url = targetUrl.toString(),
        )
    }

    private fun writeFullyToChannel(channel: FileChannel, buffer: ByteArray, length: Int, startPos: Long) {
        val bb = ByteBuffer.wrap(buffer, 0, length)
        var pos = startPos
        while (bb.hasRemaining()) {
            val written = channel.write(bb, pos)
            if (written <= 0) throw IOException("Short write to FileChannel")
            pos += written
        }
    }

    private data class OpenedHttp(
        val response: Response,
        val finalUrl: HttpUrl,
        val call: Call,
    )

    private suspend fun openWithRedirects(
        initialUrl: HttpUrl,
        headers: Map<String, String>,
        keepCookies: Boolean,
        allowPrivateAddresses: Boolean,
        timeoutMs: Long,
        userAgent: String,
        allowUrl: (HttpUrl) -> Boolean,
        isCancelled: () -> Boolean,
        method: String = "GET",
    ): OpenedHttp {
        val initialOrigin = originOf(initialUrl)
        val jar = parseCookieJar(headers.entries.firstOrNull { it.key.equals("cookie", ignoreCase = true) }?.value)
        var current = initialUrl

        for (hop in 0..DEFAULT_MAX_REDIRECTS) {
            currentCoroutineContext().ensureActive()
            if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED)
            validateDestination(current, allowPrivateAddresses)
            if (hop > 0 && current.port !in ALLOWED_PORTS && current.port != initialUrl.port) {
                throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "redirect to port ${current.port}")
            }
            if (!allowUrl(current)) {
                throw seraError(
                    SeraErrorCode.BLOCKED_ADDRESS,
                    detail = if (hop == 0) {
                        "destination is not on the allowed hosts"
                    } else {
                        "redirect $hop left the allowed hosts"
                    },
                )
            }

            val reqBuilder = Request.Builder().url(current)
            if (method.equals("HEAD", ignoreCase = true)) {
                reqBuilder.head()
            } else {
                reqBuilder.get()
            }
            reqBuilder.header("User-Agent", userAgent)
            reqBuilder.header("Accept-Language", "en-US,en;q=0.9")
            reqBuilder.header("Accept", "*/*")

            val currentOrigin = originOf(current)
            val crossOrigin = currentOrigin != initialOrigin
            for ((key, value) in headers) {
                val lower = key.lowercase()
                if (lower == "cookie") continue
                if (crossOrigin && (lower == "authorization" || lower == "proxy-authorization" || lower == "x-api-key")) {
                    continue
                }
                reqBuilder.header(key, value)
            }
            if (jar.isNotEmpty() && !crossOrigin) {
                reqBuilder.header("cookie", jar.entries.joinToString("; ") { "${it.key}=${it.value}" })
            }

            val call = newTimedCall(allowPrivateAddresses, reqBuilder.build(), timeoutMs)
            val response = executeCall(call, isCancelled)

            if (response.code in REDIRECT_STATUS_CODES) {
                val location = response.header("location")
                val setCookies = response.headers("set-cookie")
                val redirectCode = response.code
                response.close()
                if (location.isNullOrBlank()) {
                    throw seraError(SeraErrorCode.NETWORK_ERROR, detail = "redirect $redirectCode without location")
                }
                if (keepCookies && currentOrigin == initialOrigin) {
                    keepSetCookies(jar, setCookies)
                }
                current = current.resolve(location)
                    ?: throw seraError(SeraErrorCode.NETWORK_ERROR, detail = "invalid redirect location")
                continue
            }

            return OpenedHttp(response = response, finalUrl = current, call = call)
        }

        throw seraError(SeraErrorCode.NETWORK_ERROR, detail = "redirect loop")
    }

    private fun validateDestination(current: HttpUrl, allowPrivateAddresses: Boolean) {
        if (current.scheme != "http" && current.scheme != "https") {
            throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "redirect to ${current.scheme}:")
        }
        if (current.encodedUsername.isNotEmpty() || current.encodedPassword.isNotEmpty()) {
            throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "credentials in url")
        }
        val bareHost = current.host.lowercase().trimEnd('.')
        if (!allowPrivateAddresses) {
            if (isBlockedLocalHostname(bareHost)) {
                throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "blocked local host $bareHost")
            }
            if (isIpLiteral(bareHost) && !isPublicAddress(bareHost)) {
                throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "non-public address $bareHost")
            }
            if (current.port !in ALLOWED_PORTS) {
                throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "port ${current.port}")
            }
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun executeCall(call: Call, isCancelled: () -> Boolean): Response {
        var acquired: Response? = null
        return try {
            currentCoroutineContext().ensureActive()
            if (isCancelled()) {
                call.cancel()
                throw seraError(SeraErrorCode.CANCELLED)
            }
            coroutineScope {
                val cancelWatcher = launch {
                    while (isActive) {
                        if (isCancelled()) {
                            call.cancel()
                            break
                        }
                        delay(100L)
                    }
                }
                try {
                    suspendCancellableCoroutine<Response> { cont ->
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
                    }.also { acquired = it }
                } finally {
                    cancelWatcher.cancel()
                }
            }
        } catch (cancelled: CancellationException) {
            acquired?.close()
            call.cancel()
            throw cancelled
        } catch (error: SeraException) {
            acquired?.close()
            throw error
        } catch (error: BlockedAddressIoException) {
            acquired?.close()
            throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = error.message, cause = error)
        } catch (error: UnknownHostException) {
            acquired?.close()
            throw seraError(
                SeraErrorCode.INVALID_URL,
                message = "We couldn't find that site.",
                hint = "Check the address and try again.",
                detail = error.message,
                cause = error,
            )
        } catch (error: InterruptedIOException) {
            acquired?.close()
            if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED, cause = error)
            throw seraError(SeraErrorCode.TIMEOUT, cause = error)
        } catch (error: IOException) {
            acquired?.close()
            if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED, cause = error)
            throw seraError(SeraErrorCode.NETWORK_ERROR, detail = error.message, cause = error)
        }
    }

    private suspend fun readBoundedText(
        response: Response,
        maxBytes: Long,
        isCancelled: () -> Boolean,
        truncateOnLimit: Boolean = false,
    ): String {
        val body = response.body ?: return ""
        val declared = body.contentLength()
        if (!truncateOnLimit && declared > maxBytes) {
            throw seraError(SeraErrorCode.TOO_LARGE, detail = "content-length $declared > $maxBytes")
        }
        val initialSize = if (declared > 0L) min(declared, min(maxBytes, 65_536L)).toInt() else 8192
        val out = DirectByteArrayOutputStream(initialSize)
        val buf = ByteArray(16 * 1024)
        var total = 0L
        body.byteStream().use { stream ->
            while (true) {
                currentCoroutineContext().ensureActive()
                if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED)
                val read = stream.read(buf)
                if (read < 0) break
                val nextTotal = total + read
                if (nextTotal > maxBytes) {
                    if (truncateOnLimit) {
                        val remaining = (maxBytes - total).toInt()
                        if (remaining > 0) {
                            out.write(buf, 0, remaining)
                        }
                        break
                    }
                    throw seraError(SeraErrorCode.TOO_LARGE, detail = "body exceeded $maxBytes bytes")
                }
                total = nextTotal
                out.write(buf, 0, read)
            }
        }
        return out.toUtf8String()
    }

    private fun extractHeaders(response: Response): Map<String, String> {
        val map = LinkedHashMap<String, String>()
        for (i in 0 until response.headers.size) {
            map[response.headers.name(i).lowercase()] = response.headers.value(i)
        }
        return map
    }

    private fun originOf(url: HttpUrl): String = "${url.scheme}://${url.host.lowercase()}:${url.port}"

    private fun parseCookieJar(cookieHeader: String?): MutableMap<String, String> {
        val jar = LinkedHashMap<String, String>()
        if (cookieHeader.isNullOrBlank()) return jar
        for (pair in cookieHeader.split(';')) {
            val eq = pair.indexOf('=')
            if (eq > 0) {
                jar[pair.substring(0, eq).trim()] = pair.substring(eq + 1).trim()
            }
        }
        return jar
    }

    private fun keepSetCookies(jar: MutableMap<String, String>, setCookies: List<String>) {
        for (line in setCookies) {
            val pair = line.substringBefore(';')
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val name = pair.substring(0, eq).trim()
            val value = pair.substring(eq + 1).trim()
            if (value.isNotEmpty() && value != "\"\"") {
                jar[name] = value
            }
        }
    }
}
