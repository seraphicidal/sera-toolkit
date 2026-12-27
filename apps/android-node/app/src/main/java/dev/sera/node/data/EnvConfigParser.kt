package dev.sera.node.data

import dev.sera.node.model.NodeRole
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

data class ParsedEnvConfig(
    val apiBaseUrl: String? = null,
    val nodeToken: String? = null,
    val nodeId: String? = null,
    val nodeRole: NodeRole? = null,
    val enableYoutube: Boolean? = null,
    val enableInstagram: Boolean? = null,
    val enableAllProviders: Boolean? = null,
    val instagramSessionId: String? = null,
    val youtubePlayerClients: String? = null,
    val youtubePotProviderUrl: String? = null,
    val redditClientId: String? = null,
    val redditClientSecret: String? = null,
    val preferredCapacity: Int? = null,
    val allowCellular: Boolean? = null,
    val allowWifi: Boolean? = null,
    val onlyWhileCharging: Boolean? = null,
    val githubReleasesRepo: String? = null,
    val importedFields: List<String> = emptyList(),
)

object EnvConfigParser {
    private val INTERNAL_API_HOSTS = setOf("127.0.0.1", "localhost", "api", "::1")

    fun parse(rawText: String): ParsedEnvConfig {
        val values = linkedMapOf<String, String>()
        for (rawLine in rawText.lineSequence()) {
            val trimmed = rawLine.trim()
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue
            val line = if (trimmed.startsWith("export ")) {
                trimmed.removePrefix("export ").trimStart()
            } else {
                trimmed
            }
            val eqIndex = line.indexOf('=')
            if (eqIndex <= 0) continue
            val key = line.substring(0, eqIndex).trim()
            if (key.isEmpty()) continue
            val rawVal = line.substring(eqIndex + 1).trim()
            values[key] = unquoteValue(rawVal)
        }

        val imported = mutableListOf<String>()

        val rawApiUrl = values["SERA_API_URL"]?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        val rawDomain = values["SERA_DOMAIN"]?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        val parsedRawApiUrl = rawApiUrl?.let { NodeSettings.normalizeBaseUrl(it).toHttpUrlOrNull() }
        val isInternalApiUrl = parsedRawApiUrl != null &&
            parsedRawApiUrl.host.lowercase() in INTERNAL_API_HOSTS
        val apiBaseUrl = when {
            rawDomain != null && (rawApiUrl == null || isInternalApiUrl) ->
                NodeSettings.normalizeBaseUrl(rawDomain).also { imported += "Server URL" }
            rawApiUrl != null ->
                NodeSettings.normalizeBaseUrl(rawApiUrl).also { imported += "Server URL" }
            else -> null
        }

        val explicitNodeId = values["SERA_NODE_ID"]?.trim()?.takeIf { it.isNotEmpty() }
        val explicitToken = values["SERA_EXTRACTION_NODE_TOKEN"]?.trim()?.takeIf { it.isNotEmpty() }
        val multiTokens = values["SERA_EXTRACTION_NODE_TOKENS"]?.trim()?.takeIf { it.isNotEmpty() }
            ?.split(',')
            ?.mapNotNull { entry ->
                val colon = entry.indexOf(':')
                if (colon > 0) {
                    val id = entry.substring(0, colon).trim()
                    val tok = entry.substring(colon + 1).trim()
                    if (id.isNotEmpty() && tok.isNotEmpty()) id to tok else null
                } else {
                    null
                }
            }
            .orEmpty()

        val matchedPair = if (explicitNodeId != null) {
            multiTokens.firstOrNull { it.first == explicitNodeId }
        } else {
            multiTokens.firstOrNull()
        }

        val nodeToken = (explicitToken ?: matchedPair?.second)
            ?.also { imported += "Node Token" }
        val nodeId = (explicitNodeId ?: matchedPair?.first)
            ?.also { imported += "Node ID" }

        val rawNodeRole = values["SERA_EXTRACTION_NODE_ROLE"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: values["SERA_NODE_ROLE"]?.trim()?.takeIf { it.isNotEmpty() }
        val nodeRole = NodeRole.fromWireValue(rawNodeRole)
            ?.also { imported += "Node Role" }

        var enableYoutube: Boolean? = null
        var enableInstagram: Boolean? = null
        var enableAllProviders: Boolean? = null
        if (values.containsKey("SERA_NODE_PROVIDERS")) {
            val rawProviders = values["SERA_NODE_PROVIDERS"].orEmpty()
                .split(',')
                .map { it.trim().lowercase() }
                .filter { it.isNotEmpty() }
            if (rawProviders.isNotEmpty()) {
                val wildcard = rawProviders.contains("all") || rawProviders.contains("*")
                enableYoutube = wildcard || rawProviders.contains("youtube")
                enableInstagram = wildcard || rawProviders.contains("instagram")
                enableAllProviders = wildcard || rawProviders.any { it != "youtube" && it != "instagram" }
                imported += "Providers"
            }
        }

        val instagramSessionId = values["SERA_INSTAGRAM_SESSION_ID"]
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?.also { imported += "Instagram Session ID" }

        val youtubePlayerClients = values["SERA_YOUTUBE_PLAYER_CLIENTS"]
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?.also { imported += "YouTube Player Clients" }

        val youtubePotProviderUrl = values["SERA_YOUTUBE_POT_PROVIDER_URL"]
            ?.trim()
            ?.trimEnd('/')
            ?.takeIf { it.isNotEmpty() }
            ?.also { imported += "YouTube PO Token URL" }

        val redditClientId = values["SERA_REDDIT_CLIENT_ID"]
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?.also { imported += "Reddit Client ID" }

        val redditClientSecret = values["SERA_REDDIT_CLIENT_SECRET"]
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?.also { imported += "Reddit Client Secret" }

        val preferredCapacity = values["SERA_NODE_CAPACITY"]?.trim()?.toIntOrNull()?.coerceIn(1, 8)
            ?.also { imported += "Capacity" }

        val allowCellular = parseBool(values["SERA_ALLOW_CELLULAR"])
            ?.also { imported += "Mobile Data" }
        val allowWifi = parseBool(values["SERA_ALLOW_WIFI"])
            ?.also { imported += "Wi-Fi" }
        val onlyWhileCharging = parseBool(values["SERA_ONLY_WHILE_CHARGING"])
            ?.also { imported += "Charging Only" }
        val githubReleasesRepo = values["SERA_GITHUB_REPO"]?.trim()?.takeIf { it.isNotEmpty() }
            ?.also { imported += "GitHub Repo" }

        return ParsedEnvConfig(
            apiBaseUrl = apiBaseUrl,
            nodeToken = nodeToken,
            nodeId = nodeId,
            nodeRole = nodeRole,
            enableYoutube = enableYoutube,
            enableInstagram = enableInstagram,
            enableAllProviders = enableAllProviders,
            instagramSessionId = instagramSessionId,
            youtubePlayerClients = youtubePlayerClients,
            youtubePotProviderUrl = youtubePotProviderUrl,
            redditClientId = redditClientId,
            redditClientSecret = redditClientSecret,
            preferredCapacity = preferredCapacity,
            allowCellular = allowCellular,
            allowWifi = allowWifi,
            onlyWhileCharging = onlyWhileCharging,
            githubReleasesRepo = githubReleasesRepo,
            importedFields = imported,
        )
    }

    private fun unquoteValue(raw: String): String {
        if (raw.isEmpty()) return ""
        val first = raw[0]
        if (first == '"') {
            val sb = StringBuilder(raw.length)
            var i = 1
            while (i < raw.length) {
                val c = raw[i]
                if (c == '\\' && i + 1 < raw.length) {
                    when (val next = raw[i + 1]) {
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        '"' -> sb.append('"')
                        '\\' -> sb.append('\\')
                        else -> sb.append('\\').append(next)
                    }
                    i += 2
                } else if (c == '"') {
                    val trailing = raw.substring(i + 1).trim()
                    if (trailing.isEmpty() || trailing.startsWith("#")) {
                        return sb.toString()
                    }
                    break
                } else {
                    sb.append(c)
                    i += 1
                }
            }
        } else if (first == '\'') {
            val closeIdx = raw.indexOf('\'', startIndex = 1)
            if (closeIdx >= 1) {
                val trailing = raw.substring(closeIdx + 1).trim()
                if (trailing.isEmpty() || trailing.startsWith("#")) {
                    return raw.substring(1, closeIdx)
                }
            }
        }
        for (i in raw.indices) {
            if (raw[i] == '#' && (i == 0 || raw[i - 1].isWhitespace())) {
                return raw.substring(0, i).trim()
            }
        }
        return raw.trim()
    }

    private fun parseBool(raw: String?): Boolean? {
        return when (raw?.trim()?.lowercase()) {
            "1", "true", "yes", "on" -> true
            "0", "false", "no", "off" -> false
            else -> null
        }
    }
}
