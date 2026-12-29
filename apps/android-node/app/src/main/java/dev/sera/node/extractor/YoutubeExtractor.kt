package dev.sera.node.extractor

import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private val ALTERNATE_CLIENTS = listOf("web_safari", "android")
private val THUMBNAIL_EXT_REGEX = Regex("""\.(jpg|jpeg|png|webp)(?:[?#]|$)""", RegexOption.IGNORE_CASE)
private val VALID_PLAYER_CLIENT_TOKEN = Regex("""^[A-Za-z0-9_+-]{1,32}$""")
private val VALID_PLAYER_CLIENTS = Regex("""^[A-Za-z0-9_,+-]{1,128}$""")

class YoutubeExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher? = null,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "youtube"
    override val label: String = "YouTube"
    override val hosts: List<String> = YOUTUBE_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(normalizeYoutubeUrl(url))

    override fun multiItemType(url: HttpUrl): String =
        if (wantsPlaylist(url)) "playlist" else "collection"

    override fun wantsPlaylist(url: HttpUrl): Boolean =
        url.encodedPath.startsWith("/playlist") && url.queryParameter("list") != null

    override fun wantsFlatPlaylist(url: HttpUrl): Boolean = wantsPlaylist(url)

    private fun sanitizePlayerClients(raw: String?): String? {
        val cleaned = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val tokens = cleaned.split(',')
            .map { it.trim() }
            .filter { it.isNotEmpty() && VALID_PLAYER_CLIENT_TOKEN.matches(it) }
        if (tokens.isEmpty()) return null
        val joined = tokens.joinToString(",")
        return joined.takeIf { VALID_PLAYER_CLIENTS.matches(it) }
    }

    private fun configuredPotProviderUrl(context: ExtractionExecutionContext): String? =
        configuredPotProviderUrl(context.runtimeConfig, context.hotConfig)

    override fun extractorArgs(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> {
        val args = ArrayList<String>()
        val clients = configuredPlayerClients(context)
        if (clients != null) args.add("youtube:player_client=$clients")
        return args
    }

    override fun localOnlyExtractorArgs(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> {
        val provider = configuredPotProviderUrl(context) ?: return emptyList()
        return listOf("youtubepot-bgutilhttp:base_url=$provider")
    }

    override fun extraYtdlpArgs(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> = context.hotConfig?.youtube?.extraArgs.orEmpty()

    override fun remoteComponents(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> = context.hotConfig?.youtube?.remoteComponents.orEmpty()
        .map { it.trim() }
        .filter { it.isNotEmpty() }

    override fun strategiesWithRawCapture(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: (String?) -> Unit,
    ): List<ExtractionStrategy> {
        val configured = configuredPlayerClients(context)
        val ladder = ArrayList<ExtractionStrategy>()
        val fastNoJs = configured == null
        ladder.add(
            ExtractionStrategy(
                id = "ytdlp",
                label = if (configured != null) "the extractor ($configured)" else "the extractor",
                run = {
                    runExtractor(
                        url = url,
                        context = context,
                        onRawJson = onRawJson,
                        enableJsRuntime = !fastNoJs,
                        skipManifests = fastNoJs,
                    ).media
                },
            ),
        )
        if (fastNoJs) {
            ladder.add(
                ExtractionStrategy(
                    id = "ytdlp:ejs",
                    label = "the extractor (js runtime)",
                    answers = setOf(
                        FailureClass.FORMAT_UNAVAILABLE,
                        FailureClass.PO_TOKEN_REQUIRED,
                        FailureClass.BOT_DETECTION,
                        FailureClass.DATACENTER_BLOCKED,
                    ),
                    run = {
                        runExtractor(
                            url = url,
                            context = context,
                            onRawJson = onRawJson,
                            enableJsRuntime = true,
                            skipManifests = false,
                        ).media
                    },
                ),
            )
        }
        for (client in ALTERNATE_CLIENTS) {
            if (configured == client) continue
            ladder.add(
                ExtractionStrategy(
                    id = "ytdlp:$client",
                    label = "the extractor, asking as $client",
                    answers = setOf(
                        FailureClass.FORMAT_UNAVAILABLE,
                        FailureClass.PO_TOKEN_REQUIRED,
                        FailureClass.BOT_DETECTION,
                        FailureClass.DATACENTER_BLOCKED,
                    ),
                    run = {
                        val overridden = context.copy(
                            runtimeConfig = context.runtimeConfig.copy(youtubePlayerClients = client),
                            hotConfig = context.hotConfig?.copy(
                                youtube = context.hotConfig.youtube.copy(playerClients = listOf(client)),
                            ),
                        )
                        runExtractor(
                            url = url,
                            context = overridden,
                            onRawJson = onRawJson,
                            enableJsRuntime = true,
                            skipManifests = false,
                        ).media
                    },
                ),
            )
        }
        return ladder
    }

    private suspend fun resolveStandard(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val result = super.resolve(url, context)
        return result.copy(media = withThumbnailOption(result.media))
    }

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val potStatus = if (configuredPotProviderUrl(context) != null) "configured" else "not-configured"
        val communityTarget = parseYoutubeCommunityUrl(url)
        val result = if (communityTarget != null && httpFetcher != null) {
            resolveYoutubeCommunity(url, communityTarget, httpFetcher, context) { targetUrl, targetContext ->
                resolveStandard(targetUrl, targetContext)
            }
        } else {
            resolveStandard(url, context)
        }
        val meta = LinkedHashMap<String, JsonPrimitive>()
        result.media.metadata?.let { meta.putAll(it) }
        meta["extractionPath"] = JsonPrimitive(if (communityTarget != null && httpFetcher != null) "community" else "direct")
        meta["poTokenStatus"] = JsonPrimitive(potStatus)
        return result.copy(media = result.media.copy(metadata = meta))
    }

    private fun configuredPlayerClients(context: ExtractionExecutionContext): String? {
        val localClients = sanitizePlayerClients(context.runtimeConfig.youtubePlayerClients)
        if (localClients != null) {
            return localClients
        }
        val hotClients = context.hotConfig?.youtube?.playerClients.orEmpty()
            .map { it.trim() }
            .filter { it.isNotEmpty() && VALID_PLAYER_CLIENT_TOKEN.matches(it) }
        if (hotClients.isNotEmpty()) {
            return sanitizePlayerClients(hotClients.joinToString(","))
        }
        return null
    }

    companion object {
        fun sanitizePotProviderUrl(raw: String?): String? {
            val cleaned = raw?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() } ?: return null
            if (hasForbiddenUrlChar(cleaned) || cleaned.contains(';')) return null
            val parsed = cleaned.toHttpUrlOrNull() ?: return null
            if (parsed.scheme != "http" && parsed.scheme != "https") return null
            if (parsed.encodedUsername.isNotEmpty() || parsed.encodedPassword.isNotEmpty()) return null
            return cleaned.takeIf { it.length <= 160 }
        }

        fun sanitizeRemotePotProviderUrl(raw: String?): String? {
            val cleaned = sanitizePotProviderUrl(raw) ?: return null
            val validated = validateProviderUrl(cleaned, allowPrivateAddresses = false) ?: return null
            return validated.trimEnd('/').takeIf { it.length <= 160 }
        }

        fun configuredPotProviderUrl(
            config: NodeRuntimeConfig,
            hotConfig: ProviderHotConfig?,
        ): String? {
            val localPot = sanitizePotProviderUrl(config.youtubePotProviderUrl)
            if (localPot != null) return localPot
            return sanitizeRemotePotProviderUrl(hotConfig?.youtube?.potProviderUrl)
        }

        fun potExtractorArg(
            config: NodeRuntimeConfig,
            hotConfig: ProviderHotConfig?,
        ): String? {
            val provider = configuredPotProviderUrl(config, hotConfig) ?: return null
            return "youtubepot-bgutilhttp:base_url=$provider"
        }
    }
}

fun withThumbnailOption(media: ResolvedMedia): ResolvedMedia =
    media.copy(
        items = media.items.map { item ->
            val thumbnail = item.thumbnailUrl
            if (thumbnail == null || item.kind != "video") {
                item
            } else {
                val extension = THUMBNAIL_EXT_REGEX.find(thumbnail)?.groupValues?.get(1)?.lowercase()
                val container = if (extension == "jpeg") "jpg" else (extension ?: "jpg")
                item.copy(
                    plans = ensureRecommendations(
                        item.plans + ResolvedPlan(
                            kind = "image",
                            container = container,
                            label = "Thumbnail",
                            detail = "${container.uppercase()} \u00b7 cover image",
                            requiresConversion = false,
                            recommended = false,
                            fetch = FetchPlan.Direct(url = thumbnail),
                        ),
                    ).take(64),
                )
            }
        },
    )
