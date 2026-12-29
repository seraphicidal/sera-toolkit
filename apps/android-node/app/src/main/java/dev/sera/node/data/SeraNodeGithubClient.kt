package dev.sera.node.data

import android.os.Build
import dev.sera.node.model.AndroidAppUpdateInfo
import dev.sera.node.model.SeraJson
import dev.sera.node.model.YtdlpUpdateInfo
import kotlinx.serialization.Serializable
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request

@Serializable
private data class GithubReleaseResponse(
    val tag_name: String = "",
    val draft: Boolean = false,
    val prerelease: Boolean = false,
    val body: String? = null,
    val assets: List<GithubAsset> = emptyList(),
)

@Serializable
private data class GithubAndroidManifestAsset(
    val versionCode: Int,
    val versionName: String,
    val sha256: String,
    val apkUrl: String? = null,
    val assetName: String? = null,
    val releaseNotes: String? = null,
    val minVersionCode: Int? = null,
)

@Serializable
private data class GithubAsset(
    val name: String = "",
    val browser_download_url: String = "",
)

@Serializable
private data class ToolsManifestJson(
    val ytdlp: ToolsManifestYtdlp? = null,
)

@Serializable
private data class ToolsManifestYtdlp(
    val version: String = "",
    val repo: String = "yt-dlp/yt-dlp",
    val checksumAsset: String = "SHA2-256SUMS",
    val assets: Map<String, String> = emptyMap(),
)

internal class SeraNodeGithubClient(
    private val apiClient: OkHttpClient,
    private val githubApiBaseUrl: String,
    private val githubRawBaseUrl: String,
    private val githubWebBaseUrl: String,
) {
    suspend fun fetchLatestAndroidUpdate(repo: String): AndroidAppUpdateInfo? {
        val cleanRepo = sanitizeGithubRepo(repo) ?: return null

        val latestUrl = "${githubApiBaseUrl.trimEnd('/')}/repos/$cleanRepo/releases/latest"
        val latestRelease = executeOkHttpCall(
            apiClient.newCall(
                Request.Builder()
                    .url(latestUrl)
                    .header("Accept", "application/vnd.github+json")
                    .get()
                    .build(),
            ),
        ) { res ->
            if (!res.isSuccessful) return@executeOkHttpCall null
            val raw = res.body?.string().orEmpty()
            runCatching { SeraJson.decodeFromString<GithubReleaseResponse>(raw) }.getOrNull()
        }
        if (latestRelease != null && !latestRelease.draft && !latestRelease.prerelease) {
            extractAndroidUpdateFromRelease(latestRelease)?.let { return it }
        }

        val listUrl = "${githubApiBaseUrl.trimEnd('/')}/repos/$cleanRepo/releases?per_page=50"
        val releases = executeOkHttpCall(
            apiClient.newCall(
                Request.Builder()
                    .url(listUrl)
                    .header("Accept", "application/vnd.github+json")
                    .get()
                    .build(),
            ),
        ) { res ->
            if (!res.isSuccessful) return@executeOkHttpCall emptyList()
            val raw = res.body?.string().orEmpty()
            runCatching { SeraJson.decodeFromString<List<GithubReleaseResponse>>(raw) }.getOrDefault(emptyList())
        }
        for (release in releases) {
            if (release.draft || release.prerelease) continue
            extractAndroidUpdateFromRelease(release)?.let { return it }
        }
        return null
    }

    suspend fun fetchYtdlpManifest(repo: String): YtdlpUpdateInfo? {
        val cleanRepo = sanitizeGithubRepo(repo) ?: return null
        val url = "${githubRawBaseUrl.trimEnd('/')}/$cleanRepo/main/scripts/tools.manifest.json"
        val parsed = executeOkHttpCall(apiClient.newCall(Request.Builder().url(url).get().build())) { res ->
            if (!res.isSuccessful) return@executeOkHttpCall null
            val raw = res.body?.string().orEmpty()
            runCatching { SeraJson.decodeFromString<ToolsManifestJson>(raw) }.getOrNull()
        }?.ytdlp ?: return null

        val parsedRepo = sanitizeGithubRepo(parsed.repo) ?: return null
        val parsedVersion = sanitizeGithubSegment(parsed.version) ?: return null
        val parsedChecksumAsset = sanitizeGithubAssetName(parsed.checksumAsset) ?: return null
        val assetName = sanitizeGithubAssetName(parsed.assets["android-arm64"] ?: "yt-dlp") ?: return null
        val checksumUrl =
            "${githubWebBaseUrl.trimEnd('/')}/$parsedRepo/releases/download/$parsedVersion/$parsedChecksumAsset"
        val sha256 = fetchSha256ForAsset(checksumUrl, assetName) ?: return null
        val downloadUrl =
            "${githubWebBaseUrl.trimEnd('/')}/$parsedRepo/releases/download/$parsedVersion/$assetName"
        return YtdlpUpdateInfo(
            version = parsedVersion,
            assetName = assetName,
            sha256 = sha256,
            url = downloadUrl,
            proxyPath = "/internal/extraction/updates/ytdlp",
        )
    }

    fun isTrustedGithubUrl(rawUrl: String): Boolean {
        val parsed = rawUrl.trim().toHttpUrlOrNull() ?: return false
        if (parsed.encodedUsername.isNotEmpty() || parsed.encodedPassword.isNotEmpty()) return false
        if (parsed.scheme == "https") {
            val host = parsed.host.lowercase()
            if (parsed.port == 443 && host in TRUSTED_GITHUB_HOSTS) return true
            if (matchesBaseOrigin(parsed, githubWebBaseUrl) || matchesBaseOrigin(parsed, githubApiBaseUrl)) {
                return true
            }
            if (parsed.port == 443) {
                val webHost = githubWebBaseUrl.trim().toHttpUrlOrNull()?.host?.lowercase()
                val apiHost = githubApiBaseUrl.trim().toHttpUrlOrNull()?.host?.lowercase()
                return host == webHost || host == apiHost
            }
            return false
        }
        if (parsed.scheme != "http") return false
        return matchesBaseOrigin(parsed, githubWebBaseUrl) || matchesBaseOrigin(parsed, githubApiBaseUrl)
    }

    private fun isAndroidNodeApkName(name: String): Boolean {
        val lower = name.lowercase()
        return lower.endsWith(".apk") && (lower.contains("sera-node") || lower.contains("android-node"))
    }

    private fun supportsArm64Abi(): Boolean = runCatching {
        Build.SUPPORTED_ABIS?.any { it.equals("arm64-v8a", ignoreCase = true) } == true
    }.getOrDefault(false)

    private fun selectBestApkAsset(
        assets: List<GithubAsset>,
        preferArm64: Boolean,
        requireNodePrefix: Boolean,
    ): GithubAsset? {
        val candidates = assets.filter {
            if (requireNodePrefix) isAndroidNodeApkName(it.name) else it.name.endsWith(".apk", ignoreCase = true)
        }
        if (candidates.isEmpty()) return null
        return if (preferArm64) {
            candidates.firstOrNull { it.name.contains("arm64", ignoreCase = true) }
                ?: candidates.firstOrNull()
        } else {
            candidates.firstOrNull { it.name.contains("universal", ignoreCase = true) }
                ?: candidates.firstOrNull { !it.name.contains("arm64", ignoreCase = true) }
                ?: candidates.firstOrNull()
        }
    }

    private suspend fun extractAndroidUpdateFromRelease(release: GithubReleaseResponse): AndroidAppUpdateInfo? {
        val preferArm64 = supportsArm64Abi()
        val manifestAsset = release.assets.firstOrNull {
            it.name.equals("android-node-manifest.json", ignoreCase = true)
        }
        if (manifestAsset != null && isTrustedGithubUrl(manifestAsset.browser_download_url)) {
            val parsed = executeOkHttpCall(
                apiClient.newCall(Request.Builder().url(manifestAsset.browser_download_url).get().build()),
            ) { res ->
                if (!res.isSuccessful) return@executeOkHttpCall null
                val raw = res.body?.string().orEmpty()
                runCatching { SeraJson.decodeFromString<GithubAndroidManifestAsset>(raw) }.getOrNull()
            }
            if (parsed != null && parsed.versionCode > 0 && SHA256_REGEX.matches(parsed.sha256.trim())) {
                val apkAsset = (parsed.assetName?.let { target ->
                    release.assets.firstOrNull { it.name == target }
                }) ?: selectBestApkAsset(release.assets, preferArm64 = preferArm64, requireNodePrefix = true)
                    ?: selectBestApkAsset(release.assets, preferArm64 = preferArm64, requireNodePrefix = false)
                val resolvedApkUrl = parsed.apkUrl?.takeIf { it.isNotBlank() } ?: apkAsset?.browser_download_url
                if (!resolvedApkUrl.isNullOrBlank() && isTrustedGithubUrl(resolvedApkUrl)) {
                    return AndroidAppUpdateInfo(
                        versionCode = parsed.versionCode,
                        versionName = parsed.versionName,
                        sha256 = parsed.sha256.trim().lowercase(),
                        apkUrl = resolvedApkUrl,
                        proxyPath = "",
                        releaseNotes = parsed.releaseNotes ?: release.body?.take(1000),
                        minVersionCode = parsed.minVersionCode,
                    )
                }
            }
        }

        val apkAsset = selectBestApkAsset(
            release.assets,
            preferArm64 = preferArm64,
            requireNodePrefix = true,
        ) ?: return null
        if (!isTrustedGithubUrl(apkAsset.browser_download_url)) return null

        val checksumAsset = release.assets.firstOrNull {
            it.name.equals("${apkAsset.name}.sha256", ignoreCase = true) ||
                it.name.equals("SHA256SUMS", ignoreCase = true) ||
                it.name.equals("SHA2-256SUMS", ignoreCase = true)
        } ?: return null
        if (!isTrustedGithubUrl(checksumAsset.browser_download_url)) return null

        val sha256 = fetchSha256ForAsset(checksumAsset.browser_download_url, apkAsset.name) ?: return null
        val versionCode = SeraNodeApiClient.parseVersionCodeFromTag(release.tag_name) ?: return null
        val versionName = release.tag_name
            .removePrefix("android-node-v")
            .removePrefix("v")
            .substringBefore('+')
            .ifBlank { release.tag_name }
        return AndroidAppUpdateInfo(
            versionCode = versionCode,
            versionName = versionName,
            sha256 = sha256,
            apkUrl = apkAsset.browser_download_url,
            proxyPath = "",
            releaseNotes = release.body?.take(1000),
            minVersionCode = null,
        )
    }

    private fun matchesBaseOrigin(url: HttpUrl, baseUrl: String): Boolean {
        val base = baseUrl.trim().toHttpUrlOrNull() ?: return false
        return url.scheme == base.scheme &&
            url.host.equals(base.host, ignoreCase = true) &&
            url.port == base.port
    }

    private suspend fun fetchSha256ForAsset(checksumUrl: String, assetName: String): String? {
        val body = executeOkHttpCall(apiClient.newCall(Request.Builder().url(checksumUrl).get().build())) { res ->
            if (!res.isSuccessful) null else res.body?.string()
        } ?: return null
        return SeraNodeApiClient.parseChecksumLine(body, assetName)
    }

    companion object {
        private val TRUSTED_GITHUB_HOSTS = setOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "raw.githubusercontent.com",
        )
        private val VALID_GITHUB_REPO = Regex("^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$")
        private val VALID_GITHUB_SEGMENT = Regex("^[A-Za-z0-9._+-]{1,64}$")
        private val VALID_GITHUB_ASSET = Regex("^[A-Za-z0-9._-]{1,128}$")
        private val SHA256_REGEX = Regex("^[a-fA-F0-9]{64}$")

        private fun sanitizeGithubRepo(repo: String): String? {
            val clean = repo.trim().trim('/')
            if (!VALID_GITHUB_REPO.matches(clean)) return null
            val parts = clean.split('/')
            if (parts.any { it == "." || it == ".." }) return null
            return clean
        }

        private fun sanitizeGithubSegment(segment: String): String? {
            val clean = segment.trim()
            if (!VALID_GITHUB_SEGMENT.matches(clean) || clean == "." || clean == ".." || clean.contains("..")) {
                return null
            }
            return clean
        }

        private fun sanitizeGithubAssetName(name: String): String? {
            val clean = name.trim()
            if (!VALID_GITHUB_ASSET.matches(clean) || clean == "." || clean == ".." || clean.contains("..")) {
                return null
            }
            return clean
        }
    }
}
