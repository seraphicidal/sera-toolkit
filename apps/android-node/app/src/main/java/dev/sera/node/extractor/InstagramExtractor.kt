package dev.sera.node.extractor

import dev.sera.node.model.DEFAULT_INSTAGRAM_USER_AGENT
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl

private const val INSTAGRAM_SHARE_HOP_TIMEOUT_MS = 4_000L
private const val INSTAGRAM_SHARE_MAX_BYTES = 128L * 1024L
private val INSTAGRAM_SHARE_AGENTS = listOf(INSTAGRAM_EMBED_AGENT, "curl/8.7.1")
private val SHARE_LINK_TAG_REGEX = Regex("""<link\b[^>]*>""", RegexOption.IGNORE_CASE)
private val SHARE_META_TAG_REGEX = Regex("""<meta\b[^>]*>""", RegexOption.IGNORE_CASE)
private val SHARE_REL_CANONICAL_REGEX = Regex("""\brel=["']canonical["']""", RegexOption.IGNORE_CASE)
private val SHARE_HREF_ATTR_REGEX = Regex("""\bhref=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val SHARE_OG_URL_REGEX = Regex("""\b(?:property|name)=["']og:url["']""", RegexOption.IGNORE_CASE)
private val SHARE_CONTENT_ATTR_REGEX = Regex("""\bcontent=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val META_REFRESH_URL_REGEX = Regex("""content=["']\d+;\s*url=([^"'>]+)["']""", RegexOption.IGNORE_CASE)

internal fun extractShareRedirectFromHtml(html: String): String? {
    for (match in SHARE_LINK_TAG_REGEX.findAll(html)) {
        val tag = match.value
        if (!SHARE_REL_CANONICAL_REGEX.containsMatchIn(tag)) continue
        val href = SHARE_HREF_ATTR_REGEX.find(tag)?.groupValues?.get(1)
        if (!href.isNullOrBlank()) return decodeHtmlEntities(href.replace("\\/", "/"))
    }
    for (match in SHARE_META_TAG_REGEX.findAll(html)) {
        val tag = match.value
        if (!SHARE_OG_URL_REGEX.containsMatchIn(tag)) continue
        val content = SHARE_CONTENT_ATTR_REGEX.find(tag)?.groupValues?.get(1)
        if (!content.isNullOrBlank()) return decodeHtmlEntities(content.replace("\\/", "/"))
    }
    val refresh = META_REFRESH_URL_REGEX.find(html)?.groupValues?.get(1)
    if (!refresh.isNullOrBlank()) return decodeHtmlEntities(refresh.replace("\\/", "/"))
    return null
}

private val WEB_API_ANSWERS = setOf(
    FailureClass.UNSUPPORTED_MEDIA,
    FailureClass.FORMAT_UNAVAILABLE,
    FailureClass.LOGIN_REQUIRED,
    FailureClass.AUTH_CONFIGURATION_ERROR,
    FailureClass.RATE_LIMITED,
    FailureClass.DATACENTER_BLOCKED,
    FailureClass.BOT_DETECTION,
    FailureClass.STREAM_403,
    FailureClass.EXTRACTOR_BUG,
    FailureClass.NETWORK_ERROR,
    FailureClass.UPSTREAM_TIMEOUT,
    FailureClass.SOURCE_ERROR,
)

private val YTDLP_FALLBACK_ANSWERS = setOf(
    FailureClass.LOGIN_REQUIRED,
    FailureClass.AUTH_CONFIGURATION_ERROR,
    FailureClass.RATE_LIMITED,
    FailureClass.DATACENTER_BLOCKED,
    FailureClass.BOT_DETECTION,
    FailureClass.STREAM_403,
    FailureClass.EXTRACTOR_BUG,
    FailureClass.NETWORK_ERROR,
    FailureClass.UPSTREAM_TIMEOUT,
    FailureClass.SOURCE_ERROR,
    FailureClass.UNSUPPORTED_MEDIA,
)

class InstagramExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "instagram"
    override val label: String = "Instagram"
    override val hosts: List<String> = INSTAGRAM_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(normalizeInstagramUrl(url))

    override fun wantsPlaylist(url: HttpUrl): Boolean =
        shortcodeFrom(url) != null || isInstagramSharePath(url)

    override fun strategiesWithRawCapture(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: (String?) -> Unit,
    ): List<ExtractionStrategy> {
        val embedStrategy = ExtractionStrategy(
            id = "embed",
            label = "the public Instagram embed page",
            degraded = true,
            run = { viaEmbed(url, context) },
        )
        val oembedStrategy = ExtractionStrategy(
            id = "oembed",
            label = "the cover image Instagram publishes for embeds",
            degraded = true,
            run = { viaOembed(url, context) },
        )

        val cleanSession = sanitizeInstagramSessionId(context.runtimeConfig.instagramSessionId.orEmpty())
        val hasSession = cleanSession.isNotEmpty()
        if (context.allowDegraded && !hasSession) {
            return listOf(embedStrategy, oembedStrategy)
        }

        val preferWebApi = hasSession

        val igConfig = context.hotConfig?.instagram
        val configuredOrder = igConfig?.strategyOrder?.takeIf { it.isNotEmpty() }
            ?: listOf("ytdlp", "web-api", "embed", "oembed")
        val order = buildList {
            if (preferWebApi) {
                add("web-api")
                for (name in configuredOrder) {
                    if (name != "web-api") add(name)
                }
            } else {
                addAll(configuredOrder)
            }
            if ("embed" !in this) {
                val oembedIdx = indexOf("oembed")
                if (oembedIdx >= 0) add(oembedIdx, "embed") else add("embed")
            }
        }

        val availableStrategies = mapOf(
            "ytdlp" to ExtractionStrategy(
                id = "ytdlp",
                label = "the extractor",
                answers = if (preferWebApi) YTDLP_FALLBACK_ANSWERS else null,
                run = { runExtractor(url, context, onRawJson).media },
            ),
            "web-api" to ExtractionStrategy(
                id = "web-api",
                label = "Instagram's web API, with the operator's session",
                available = { hasSession },
                answers = if (preferWebApi) null else WEB_API_ANSWERS,
                run = { viaSession(url, context) },
            ),
            "embed" to embedStrategy,
            "oembed" to oembedStrategy,
        )

        return order.mapNotNull { availableStrategies[it] }
    }

    private fun validateShareCandidate(
        rawTarget: String,
        base: HttpUrl,
        context: ExtractionExecutionContext,
    ): HttpUrl {
        val resolved = base.resolve(rawTarget)
            ?: throw seraError(SeraErrorCode.INVALID_URL, detail = "instagram: malformed share redirect")
        if (resolved.scheme != "http" && resolved.scheme != "https") {
            throw seraError(SeraErrorCode.BLOCKED_ADDRESS, detail = "instagram: share redirect to ${resolved.scheme}:")
        }
        val parsed = parseUserUrl(
            resolved.toString(),
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
        ).url
        if (!hostMatchesAny(parsed.host, INSTAGRAM_HOSTS)) {
            throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                message = "That share link does not point to an Instagram post.",
                detail = "instagram: share redirect left instagram (${parsed.host})",
            )
        }
        return parsed
    }

    private suspend fun expandShareLink(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): HttpUrl {
        var current = url
        val hopTimeoutMs = minOf(context.resolveTimeoutMs, INSTAGRAM_SHARE_HOP_TIMEOUT_MS)
        for (hop in 0 until 4) {
            var location: String? = null
            for (userAgent in INSTAGRAM_SHARE_AGENTS) {
                val response = httpFetcher.fetchNoFollow(
                    url = current,
                    maxBytes = INSTAGRAM_SHARE_MAX_BYTES,
                    allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
                    timeoutMs = hopTimeoutMs,
                    userAgent = userAgent,
                    isCancelled = context.isCancelled,
                )
                location = response.headers["location"]
                if (location.isNullOrBlank() && response.status == 200) {
                    location = extractShareRedirectFromHtml(response.body)
                }
                if (!location.isNullOrBlank()) break
                if (response.status == 429) {
                    throw seraError(SeraErrorCode.RATE_LIMITED, detail = "instagram: share link returned GET 429")
                }
                if (response.status != 200) break
            }
            if (location.isNullOrBlank()) break

            val parsed = validateShareCandidate(location, current, context)
            if (parsed.encodedPath.lowercase().startsWith("/accounts/login")) {
                val nextParam = parsed.queryParameter("next")
                if (!nextParam.isNullOrBlank()) {
                    val fromNext = try {
                        validateShareCandidate(
                            nextParam,
                            "https://www.instagram.com/".toHttpUrl(),
                            context,
                        )
                    } catch (error: SeraException) {
                        if (error.code == SeraErrorCode.BLOCKED_ADDRESS) throw error
                        null
                    }
                    if (fromNext != null) {
                        if (shortcodeFrom(fromNext) != null || instagramStoryMediaId(fromNext) != null) {
                            return normalize(fromNext)
                        }
                        if (isInstagramSharePath(fromNext)) {
                            current = normalize(fromNext)
                            continue
                        }
                    }
                }
                break
            }
            if (shortcodeFrom(parsed) != null || instagramStoryMediaId(parsed) != null) {
                return normalize(parsed)
            }
            if (!isInstagramSharePath(parsed)) break
            current = normalize(parsed)
        }
        throw seraError(
            SeraErrorCode.UNSUPPORTED_SOURCE,
            message = "That Instagram share link did not resolve to a post.",
            detail = "instagram: share link did not redirect to a shortcode",
        )
    }

    private suspend fun viaSession(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia {
        val cleanSession = sanitizeInstagramSessionId(context.runtimeConfig.instagramSessionId.orEmpty())
        if (cleanSession.isEmpty()) {
            throw seraError(SeraErrorCode.PROVIDER_AUTH_REQUIRED, detail = "instagram: empty session id")
        }
        val shortcode = shortcodeFrom(url)
        val mediaId = if (shortcode != null) mediaIdFromShortcode(shortcode) else instagramStoryMediaId(url)
        if (mediaId == null) {
            throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "instagram: no shortcode")
        }
        val endpoint = "https://www.instagram.com/api/v1/media/$mediaId/info/".toHttpUrl()

        val igConfig = context.hotConfig?.instagram
        val appId = igConfig?.webApiAppId?.takeIf { it.isNotBlank() } ?: INSTAGRAM_APP_ID
        val userAgent = igConfig?.userAgent?.takeIf { it.isNotBlank() } ?: DEFAULT_INSTAGRAM_USER_AGENT
        val cdnHosts = igConfig?.cdnHosts?.takeIf { it.isNotEmpty() } ?: DEFAULT_INSTAGRAM_CDN_HOSTS

        val response = try {
            httpFetcher.fetchText(
                url = endpoint,
                maxBytes = 4L * 1024L * 1024L,
                headers = sessionHeaders(sessionId = cleanSession, appId = appId, userAgent = userAgent),
                keepCookies = true,
                allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
                timeoutMs = context.resolveTimeoutMs,
                userAgent = userAgent,
                isCancelled = context.isCancelled,
            )
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            val failure = SeraException.from(error)
            if (failure.detail == "GET 401" || failure.detail == "GET 403") {
                throw seraError(
                    SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                    message = "Instagram rejected the configured session.",
                    hint = "Refresh the Instagram session ID in Settings with an active web session.",
                    detail = "instagram: session endpoint returned ${failure.detail}",
                    cause = failure,
                )
            }
            if (failure.detail == "GET 429") {
                throw seraError(
                    SeraErrorCode.RATE_LIMITED,
                    detail = "instagram: session endpoint returned GET 429",
                    cause = failure,
                )
            }
            if (failure.code == SeraErrorCode.TOO_LARGE) {
                throw seraError(
                    SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                    message = "Instagram rejected the configured session.",
                    hint = "Refresh the Instagram session ID in Settings with an active web session.",
                    detail = "instagram: session endpoint returned oversized response",
                    cause = failure,
                )
            }
            throw failure
        }

        val parsed = try {
            SeraJson.decodeFromString(InstagramMediaInfoResponse.serializer(), response.body)
        } catch (cause: Exception) {
            if (cause is CancellationException) throw cause
            throw seraError(
                SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                detail = "instagram: session endpoint did not return JSON",
                cause = cause,
            )
        }

        if (parsed.require_login == true || parsed.requires_login == true || parsed.status == "fail") {
            val msg = nonEmpty(parsed.message) ?: "login_required"
            if (msg.contains("wait", ignoreCase = true) || msg.contains("rate", ignoreCase = true) || msg.contains("limit", ignoreCase = true)) {
                throw seraError(SeraErrorCode.RATE_LIMITED, detail = "instagram: $msg")
            }
            throw seraError(
                SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                message = "Instagram rejected the configured session.",
                hint = "Refresh the Instagram session ID in Settings with an active web session.",
                detail = "instagram: $msg",
            )
        }

        val node = parsed.items?.firstOrNull()
            ?: throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "instagram: no media in response")

        return resolvedMediaFromInstagramNode(
            node = node,
            url = url.toString(),
            maxItems = context.maxItemsPerJob,
            cdnHosts = cdnHosts,
        )
    }

    private suspend fun viaEmbed(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia {
        val shortcode = shortcodeFrom(url)
            ?: throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "instagram: no shortcode for embed")
        val igConfig = context.hotConfig?.instagram
        val cdnHosts = igConfig?.cdnHosts?.takeIf { it.isNotEmpty() } ?: DEFAULT_INSTAGRAM_CDN_HOSTS
        val endpoint = buildInstagramEmbedEndpoint(shortcode)

        val response = try {
            httpFetcher.fetchText(
                url = endpoint,
                maxBytes = 2L * 1024L * 1024L,
                headers = mapOf("user-agent" to INSTAGRAM_EMBED_AGENT),
                allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
                timeoutMs = context.resolveTimeoutMs,
                userAgent = INSTAGRAM_EMBED_AGENT,
                isCancelled = context.isCancelled,
            )
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            val failure = SeraException.from(error)
            if (failure.code == SeraErrorCode.TOO_LARGE) {
                throw seraError(
                    SeraErrorCode.MEDIA_UNAVAILABLE,
                    detail = "instagram: embed page exceeded size limit",
                    cause = failure,
                )
            }
            throw failure
        }

        return parseInstagramEmbedHtml(response.body, url, cdnHosts)
            ?: throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "instagram: embed carried no media")
    }

    private suspend fun viaOembed(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia {
        val igConfig = context.hotConfig?.instagram
        val userAgent = igConfig?.userAgent?.takeIf { it.isNotBlank() } ?: DEFAULT_INSTAGRAM_USER_AGENT
        val cdnHosts = igConfig?.cdnHosts?.takeIf { it.isNotEmpty() } ?: DEFAULT_INSTAGRAM_CDN_HOSTS
        val endpoint = buildInstagramOembedEndpoint(url)

        val response = try {
            httpFetcher.fetchText(
                url = endpoint,
                maxBytes = 256L * 1024L,
                allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
                timeoutMs = context.resolveTimeoutMs,
                userAgent = userAgent,
                isCancelled = context.isCancelled,
            )
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            val failure = SeraException.from(error)
            if (failure.code == SeraErrorCode.TOO_LARGE) {
                throw seraError(
                    SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                    detail = "instagram: oembed endpoint returned oversized response",
                    cause = failure,
                )
            }
            throw failure
        }

        val oembed = try {
            SeraJson.decodeFromString(InstagramOembed.serializer(), response.body)
        } catch (cause: Exception) {
            if (cause is CancellationException) throw cause
            throw seraError(
                SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                detail = "instagram: oembed endpoint did not return JSON",
                cause = cause,
            )
        }

        val item = coverItemFrom(oembed, cdnHosts)
            ?: throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "instagram: oembed carried no thumbnail")

        val author = nonEmpty(oembed.author_name)?.take(200)
        val authorUrl = validateProviderUrl(
            oembed.author_url,
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
        )
        val title = (nonEmpty(oembed.title) ?: "Post by ${author ?: "an Instagram account"}").take(500)

        return ResolvedMedia(
            provider = id,
            providerLabel = label,
            url = url.toString(),
            type = "single",
            title = title,
            author = author,
            authorUrl = authorUrl,
            thumbnailUrl = item.thumbnailUrl,
            items = listOf(item),
            metadata = mapOf(
                "source" to JsonPrimitive("oembed"),
                "degraded" to JsonPrimitive("cover-image"),
            ),
        )
    }

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val target = if (isInstagramSharePath(url)) expandShareLink(url, context) else url
        try {
            return super.resolve(target, context)
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            val failure = SeraException.from(error)
            val lowerDetail = failure.detail?.lowercase().orEmpty()
            val noVideoFormats = failure.code == SeraErrorCode.MEDIA_UNAVAILABLE &&
                (lowerDetail.contains("no video formats found") || lowerDetail.contains("no formats found"))
            if (failure.code != SeraErrorCode.UNSUPPORTED_SOURCE && !noVideoFormats) {
                throw failure
            }
            val hasSession = sanitizeInstagramSessionId(context.runtimeConfig.instagramSessionId.orEmpty()).isNotEmpty()
            if (hasSession) {
                throw seraError(
                    SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                    message = "Instagram could not load that post with the configured session.",
                    hint = "The post may be private, removed, or the Instagram session may need to be refreshed.",
                    detail = failure.detail ?: "instagram: no media in post",
                    cause = failure,
                )
            }
            throw seraError(
                SeraErrorCode.PROVIDER_AUTH_REQUIRED,
                message = "Instagram photo posts need an account, and this server does not have one.",
                hint = "Reels and video posts work. A photo post can still be sent to SERA from your own browser, where you are already signed in to Instagram.",
                detail = failure.detail ?: "instagram: no video in post",
                cause = failure,
            )
        }
    }
}
