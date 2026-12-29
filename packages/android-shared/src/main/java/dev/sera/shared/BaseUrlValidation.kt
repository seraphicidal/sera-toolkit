package dev.sera.shared

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object SharedServerUrlValidator {
    private val SCHEME_PREFIX_PATTERN = Regex("^[A-Za-z][A-Za-z0-9+.-]*:")
    private val HOST_LABEL_PATTERN = Regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
    private val DIGITS_ONLY_PATTERN = Regex("^\\d+$")

    fun parseBaseUrlOrNull(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) return null
        if (trimmed.contains('\\')) return null

        val hasHttpScheme = trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true)

        val candidate = if (hasHttpScheme) {
            val afterScheme = trimmed.substring(trimmed.indexOf("://") + 3)
            if (afterScheme.isEmpty() || afterScheme.startsWith('/')) return null
            val authority = afterScheme.substringBefore('/').substringBefore('?').substringBefore('#')
            if (authority.isEmpty() || authority.contains('@')) return null
            trimmed
        } else {
            if (trimmed.contains("://") || trimmed.startsWith('/')) return null
            val beforeQuery = trimmed.substringBefore('?').substringBefore('#')
            if (beforeQuery.contains("//")) return null
            val authority = beforeQuery.substringBefore('/')
            if (authority.isEmpty() || authority.contains('@')) return null
            if (SCHEME_PREFIX_PATTERN.containsMatchIn(trimmed) && !authority.startsWith('[')) {
                val colonIdx = authority.indexOf(':')
                val afterColon = if (colonIdx >= 0) authority.substring(colonIdx + 1) else ""
                if (!DIGITS_ONLY_PATTERN.matches(afterColon)) return null
            }
            "https://$trimmed"
        }

        val parsed = candidate.toHttpUrlOrNull() ?: return null
        if (parsed.scheme != "http" && parsed.scheme != "https") return null
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
        if (!isValidHost(parsed.host, allowSingleLabel = hasHttpScheme)) return null

        return parsed.newBuilder()
            .query(null)
            .fragment(null)
            .build()
            .toString()
            .trimEnd('/')
    }

    private fun isLocalHostPrefix(lower: String): Boolean {
        return lower.startsWith("localhost") ||
            lower.startsWith("127.0.0.1") ||
            lower.startsWith("10.0.2.2") ||
            lower.startsWith("[::1]")
    }

    fun normalizeUrlWithDefaultScheme(raw: String, stripApiSuffix: Boolean = false): String {
        var cleaned = raw.trim().trimEnd('/')
        if (cleaned.isEmpty()) return ""
        if (!cleaned.startsWith("http://", ignoreCase = true) &&
            !cleaned.startsWith("https://", ignoreCase = true)
        ) {
            val lower = cleaned.lowercase()
            cleaned = if (isLocalHostPrefix(lower)) "http://$cleaned" else "https://$cleaned"
        }
        if (stripApiSuffix && cleaned.endsWith("/api", ignoreCase = true)) {
            cleaned = cleaned.dropLast(4).trimEnd('/')
        }
        return cleaned
    }

    private fun isValidHost(host: String, allowSingleLabel: Boolean): Boolean {
        if (host.isEmpty() || host.length > 253) return false
        if (host.contains(':')) return true
        if (host.startsWith('.') || host.endsWith('.') || host.contains("..")) return false
        val labels = host.split('.')
        if (labels.any { !HOST_LABEL_PATTERN.matches(it) }) return false
        val lastLabel = labels.last()
        if (DIGITS_ONLY_PATTERN.matches(lastLabel)) {
            if (labels.size != 4) return false
            if (labels.any { (it.toIntOrNull() ?: -1) !in 0..255 }) return false
            return true
        }
        if (!allowSingleLabel && labels.size < 2 && !host.equals("localhost", ignoreCase = true)) {
            return false
        }
        return true
    }
}
