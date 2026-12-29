package dev.sera.toolkit.data

import dev.sera.shared.SharedServerUrlValidator
import dev.sera.toolkit.domain.Formatters

internal object ServerUrlValidator {
    fun parseBaseUrlOrNull(raw: String): String? = SharedServerUrlValidator.parseBaseUrlOrNull(raw)

    fun normalizeBaseUrl(raw: String): String {
        if (raw.isBlank()) return DEFAULT_SERVER_URL
        return parseBaseUrlOrNull(raw) ?: DEFAULT_SERVER_URL
    }

    fun resolveApiPath(baseUrl: String, path: String?): String? {
        if (!Formatters.isSafeDownloadPath(path)) return null
        val resolvedBase = if (baseUrl.isBlank()) {
            DEFAULT_SERVER_URL
        } else {
            parseBaseUrlOrNull(baseUrl) ?: return null
        }
        return "$resolvedBase$path"
    }
}
