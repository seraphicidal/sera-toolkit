package dev.sera.toolkit.data

import android.os.Build
import dev.sera.toolkit.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.math.BigInteger

@Serializable
data class GitHubReleaseAssetDto(
    val name: String,
    @SerialName("browser_download_url")
    val browserDownloadUrl: String,
    val size: Long? = null,
    val digest: String? = null,
)

@Serializable
data class AndroidAppManifestDto(
    val versionCode: Int,
    val versionName: String,
    val sha256: String,
    val assetName: String? = null,
    val apkUrl: String? = null,
    val releaseNotes: String? = null,
)

@Serializable
data class GitHubReleaseDto(
    @SerialName("tag_name")
    val tagName: String,
    val name: String? = null,
    @SerialName("html_url")
    val htmlUrl: String,
    val body: String? = null,
    val draft: Boolean = false,
    val prerelease: Boolean = false,
    val assets: List<GitHubReleaseAssetDto> = emptyList(),
)

sealed interface UpdateCheckResult {
    data class UpToDate(val currentVersionName: String) : UpdateCheckResult
    data class UpdateAvailable(
        val tagName: String,
        val versionName: String,
        val versionCode: Int?,
        val htmlUrl: String,
        val apkUrl: String? = null,
        val apkSha256: String? = null,
        val apkSizeBytes: Long? = null,
        val releaseNotes: String? = null,
    ) : UpdateCheckResult {
        val canInstallInApp: Boolean
            get() = !apkUrl.isNullOrBlank() &&
                !apkSha256.isNullOrBlank() &&
                (versionCode ?: 0) > 0
    }
    data class Error(val message: String) : UpdateCheckResult
}

class GitHubUpdateChecker(
    httpClient: OkHttpClient,
    private val releasesUrl: String = DEFAULT_RELEASES_URL,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val supportedAbis: List<String> = defaultSupportedAbis(),
) {
    private val client: OkHttpClient = if (httpClient.followRedirects && !httpClient.followSslRedirects) {
        httpClient
    } else {
        httpClient.newBuilder()
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    suspend fun checkForUpdates(
        currentVersionName: String,
        currentVersionCode: Int,
    ): UpdateCheckResult {
        val request = Request.Builder()
            .url(releasesUrl)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "SERA.toolkit-Android/$currentVersionName")
            .get()
            .build()

        return try {
            withContext(ioDispatcher) {
                val latest = fetchLatestCandidate(request) ?: return@withContext UpdateCheckResult.UpToDate(
                    currentVersionName,
                )

                val candidate = when (latest) {
                    is FetchOutcome.Error -> return@withContext latest.error
                    is FetchOutcome.Candidate -> latest.value
                }

                if (!isNewer(candidate.versionName, candidate.versionCode, currentVersionName, currentVersionCode)) {
                    return@withContext UpdateCheckResult.UpToDate(currentVersionName)
                }

                val manifest = fetchManifestIfPresent(candidate.release.assets, currentVersionName)
                val apkAsset = selectBestApkAsset(
                    assets = candidate.release.assets,
                    preferredAssetName = manifest?.assetName,
                    supportedAbis = supportedAbis,
                    releasesUrl = releasesUrl,
                )

                val resolvedApkUrl = apkAsset?.browserDownloadUrl
                    ?: manifest?.apkUrl?.takeIf { isAllowedAssetUrl(it, releasesUrl) }

                val manifestMatchesAsset = manifest != null && (
                    manifest.assetName.isNullOrBlank() ||
                        apkAsset == null ||
                        apkAsset.name.equals(manifest.assetName, ignoreCase = true)
                    )
                val resolvedSha256 = (
                    if (manifestMatchesAsset) {
                        manifest?.sha256?.let { Sha256Verifier.normalizeExpected(it) }
                    } else {
                        null
                    } ?: apkAsset?.digest?.let { Sha256Verifier.normalizeExpected(it) }
                    )?.takeIf { Sha256Verifier.isValidSha256(it) }

                val resolvedVersionCode = candidate.versionCode
                    ?: manifest?.versionCode?.takeIf { it > 0 }

                val resolvedNotes = manifest?.releaseNotes?.trim()?.takeIf { it.isNotEmpty() }
                    ?: candidate.release.body?.trim()?.takeIf { it.isNotEmpty() }

                UpdateCheckResult.UpdateAvailable(
                    tagName = candidate.release.tagName,
                    versionName = candidate.versionName,
                    versionCode = resolvedVersionCode,
                    htmlUrl = candidate.htmlUrl,
                    apkUrl = resolvedApkUrl,
                    apkSha256 = resolvedSha256,
                    apkSizeBytes = apkAsset?.size?.takeIf { it > 0L },
                    releaseNotes = resolvedNotes,
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: ResponseBodyTooLargeException) {
            UpdateCheckResult.Error("Unexpected response from GitHub Releases.")
        } catch (_: IOException) {
            currentCoroutineContext().ensureActive()
            UpdateCheckResult.Error("Could not reach GitHub to check for updates.")
        }
    }

    private sealed interface FetchOutcome {
        data class Candidate(val value: CandidateRelease) : FetchOutcome
        data class Error(val error: UpdateCheckResult.Error) : FetchOutcome
    }

    private suspend fun fetchLatestCandidate(request: Request): FetchOutcome? {
        val call = client.newCall(request)
        return withCallCancellation(call) {
            call.awaitResponse().use { res ->
                if (!res.isSuccessful) {
                    val isRateLimited = (res.code == 403 || res.code == 429) &&
                        res.header("X-RateLimit-Remaining")?.trim() == "0"
                    val message = if (isRateLimited || res.code == 429) {
                        "GitHub API rate limit exceeded. Try again later."
                    } else {
                        "Update check failed (HTTP ${res.code})."
                    }
                    return@withCallCancellation FetchOutcome.Error(UpdateCheckResult.Error(message))
                }
                val body = readBoundedUtf8Body(res.body)
                val releases = try {
                    SeraJson.decodeFromString<List<GitHubReleaseDto>>(body)
                } catch (_: Exception) {
                    return@withCallCancellation FetchOutcome.Error(
                        UpdateCheckResult.Error("Unexpected response from GitHub Releases."),
                    )
                }

                val latest = releases
                    .asSequence()
                    .filter { !it.draft && !it.prerelease && it.tagName.startsWith(ANDROID_TAG_PREFIX) }
                    .mapNotNull { release ->
                        val parsed = parseTag(release.tagName) ?: return@mapNotNull null
                        val safeUrl = release.htmlUrl.takeIf {
                            it.startsWith("https://", ignoreCase = true)
                        } ?: return@mapNotNull null
                        CandidateRelease(release, parsed.first, parsed.second, safeUrl)
                    }
                    .maxWithOrNull(candidateComparator)
                    ?: return@withCallCancellation null

                FetchOutcome.Candidate(latest)
            }
        }
    }

    private suspend fun fetchManifestIfPresent(
        assets: List<GitHubReleaseAssetDto>,
        currentVersionName: String,
    ): AndroidAppManifestDto? {
        val manifestAsset = assets.firstOrNull { asset ->
            asset.name.equals(MANIFEST_ASSET_NAME, ignoreCase = true) &&
                isAllowedAssetUrl(asset.browserDownloadUrl, releasesUrl)
        } ?: return null

        val request = Request.Builder()
            .url(manifestAsset.browserDownloadUrl)
            .header("Accept", "application/json")
            .header("User-Agent", "SERA.toolkit-Android/$currentVersionName")
            .get()
            .build()

        return try {
            val call = client.newCall(request)
            withCallCancellation(call) {
                call.awaitResponse().use { res ->
                    if (!res.isSuccessful) return@withCallCancellation null
                    val raw = readBoundedUtf8Body(res.body, maxBytes = MAX_MANIFEST_BYTES)
                    val parsed = SeraJson.decodeFromString<AndroidAppManifestDto>(raw)
                    parsed.takeIf {
                        it.versionCode > 0 &&
                            it.versionName.isNotBlank() &&
                            Sha256Verifier.isValidSha256(it.sha256)
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    private data class CandidateRelease(
        val release: GitHubReleaseDto,
        val versionName: String,
        val versionCode: Int?,
        val htmlUrl: String,
    )

    companion object {
        const val ANDROID_TAG_PREFIX = "android-v"
        const val MANIFEST_ASSET_NAME = "android-app-manifest.json"
        const val DEFAULT_RELEASES_URL =
            "https://api.github.com/repos/seraphicidal/sera-toolkit/releases?per_page=50"
        const val SOURCE_REPO_URL = "https://github.com/seraphicidal/sera-toolkit"
        private const val MAX_MANIFEST_BYTES = 64L * 1024L

        private val candidateComparator = Comparator<CandidateRelease> { a, b ->
            compareReleaseVersions(a.versionName, a.versionCode, b.versionName, b.versionCode)
        }

        private fun defaultSupportedAbis(): List<String> =
            runCatching { Build.SUPPORTED_ABIS?.toList().orEmpty() }.getOrDefault(emptyList())

        internal fun isAllowedAssetUrl(rawUrl: String, releasesUrl: String): Boolean {
            val candidate = rawUrl.trim().toHttpUrlOrNull() ?: return false
            if (candidate.scheme.equals("https", ignoreCase = true)) return true
            if (candidate.scheme.equals("http", ignoreCase = true)) {
                val base = releasesUrl.trim().toHttpUrlOrNull() ?: return false
                return AppSelfUpdater.isSameOrigin(candidate, base)
            }
            return false
        }

        internal fun selectBestApkAsset(
            assets: List<GitHubReleaseAssetDto>,
            preferredAssetName: String?,
            supportedAbis: List<String>,
            releasesUrl: String,
        ): GitHubReleaseAssetDto? {
            val validApks = assets.filter { asset ->
                asset.name.endsWith(".apk", ignoreCase = true) &&
                    isAllowedAssetUrl(asset.browserDownloadUrl, releasesUrl)
            }
            if (validApks.isEmpty()) return null

            if (!preferredAssetName.isNullOrBlank()) {
                validApks.firstOrNull { it.name.equals(preferredAssetName, ignoreCase = true) }
                    ?.let { return it }
            }

            for (abi in supportedAbis) {
                if (abi.isBlank()) continue
                validApks.firstOrNull { it.name.contains(abi, ignoreCase = true) }
                    ?.let { return it }
            }

            validApks.firstOrNull { it.name.contains("universal", ignoreCase = true) }
                ?.let { return it }

            validApks.firstOrNull { it.name.startsWith("sera-toolkit", ignoreCase = true) }
                ?.let { return it }

            return validApks.first()
        }

        fun compareReleaseVersions(
            aName: String,
            aCode: Int?,
            bName: String,
            bCode: Int?,
        ): Int {
            val semver = compareVersions(aName, bName)
            if (semver != 0) return semver
            return (aCode ?: 0).compareTo(bCode ?: 0)
        }

        fun parseTag(tagName: String): Pair<String, Int?>? {
            if (!tagName.startsWith(ANDROID_TAG_PREFIX)) return null
            val remainder = tagName.removePrefix(ANDROID_TAG_PREFIX).trim()
            if (remainder.isEmpty()) return null
            val plusIdx = remainder.lastIndexOf('+')
            return if (plusIdx > 0) {
                val version = remainder.substring(0, plusIdx)
                val code = remainder.substring(plusIdx + 1).toIntOrNull()
                version to code
            } else {
                remainder to null
            }
        }

        fun isNewer(
            candidateName: String,
            candidateCode: Int?,
            currentName: String,
            currentCode: Int,
        ): Boolean {
            return compareReleaseVersions(candidateName, candidateCode, currentName, currentCode) > 0
        }

        fun compareVersions(a: String, b: String): Int {
            val aClean = a.substringBefore('+')
            val bClean = b.substringBefore('+')
            val aCore = aClean.substringBefore('-')
            val bCore = bClean.substringBefore('-')
            val aParts = aCore.split('.').map { it.toIntOrNull() ?: 0 }
            val bParts = bCore.split('.').map { it.toIntOrNull() ?: 0 }
            val maxLen = maxOf(aParts.size, bParts.size)
            for (i in 0 until maxLen) {
                val diff = (aParts.getOrElse(i) { 0 }).compareTo(bParts.getOrElse(i) { 0 })
                if (diff != 0) return diff
            }
            val aDash = aClean.indexOf('-')
            val bDash = bClean.indexOf('-')
            val aPre = if (aDash >= 0) aClean.substring(aDash + 1).takeIf { it.isNotEmpty() } else null
            val bPre = if (bDash >= 0) bClean.substring(bDash + 1).takeIf { it.isNotEmpty() } else null
            return when {
                aPre == null && bPre == null -> 0
                aPre != null && bPre == null -> -1
                aPre == null && bPre != null -> 1
                else -> comparePrerelease(aPre!!, bPre!!)
            }
        }

        private fun comparePrerelease(a: String, b: String): Int {
            val aParts = a.split('.')
            val bParts = b.split('.')
            val minLen = minOf(aParts.size, bParts.size)
            for (i in 0 until minLen) {
                val ai = aParts[i]
                val bi = bParts[i]
                if (ai == bi) continue
                val aNum = parseUnsignedInt(ai)
                val bNum = parseUnsignedInt(bi)
                val diff = when {
                    aNum != null && bNum != null -> aNum.compareTo(bNum)
                    aNum != null && bNum == null -> -1
                    aNum == null && bNum != null -> 1
                    else -> ai.compareTo(bi)
                }
                if (diff != 0) return diff
            }
            return aParts.size.compareTo(bParts.size)
        }

        private fun parseUnsignedInt(token: String): BigInteger? {
            if (token.isEmpty() || !token.all { it in '0'..'9' }) return null
            return token.toBigIntegerOrNull()
        }
    }
}
