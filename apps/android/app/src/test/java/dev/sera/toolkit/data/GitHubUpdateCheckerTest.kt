package dev.sera.toolkit.data

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class GitHubUpdateCheckerTest {
    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test(timeout = 15_000)
    fun ignoresNonAndroidPrefixTagsAndDraftsAndFindsNewerAndroidRelease() = runBlocking {
        val body = """
            [
              {
                "tag_name": "android-node-v2.0.0+99",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-node-v2.0.0+99",
                "draft": false
              },
              {
                "tag_name": "android-v2.5.0+50",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v2.5.0+50",
                "draft": true
              },
              {
                "tag_name": "android-v1.9.0+2",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v1.9.0+2",
                "draft": false
              },
              {
                "tag_name": "1.9.5",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/1.9.5",
                "draft": false
              }
            ]
        """.trimIndent()
        server.enqueue(MockResponse().setResponseCode(200).setBody(body))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
        )
        val result = checker.checkForUpdates(currentVersionName = "1.8.0", currentVersionCode = 1)
        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val available = result as UpdateCheckResult.UpdateAvailable
        assertEquals("android-v1.9.0+2", available.tagName)
        assertEquals("1.9.0", available.versionName)
        assertEquals(2, available.versionCode)
    }

    @Test(timeout = 15_000)
    fun returnsUpToDateWhenCurrentMatchesLatest() = runBlocking {
        val body = """
            [
              {
                "tag_name": "android-v1.8.0+1",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v1.8.0+1",
                "draft": false
              }
            ]
        """.trimIndent()
        server.enqueue(MockResponse().setResponseCode(200).setBody(body))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
        )
        val result = checker.checkForUpdates(currentVersionName = "1.8.0", currentVersionCode = 1)
        assertTrue(result is UpdateCheckResult.UpToDate)
    }

    @Test(timeout = 15_000)
    fun returnsErrorInsteadOfThrowingOnMidBodyIoFailure() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Length", 4096)
                .setBody("""[{"tag_name":"android-v2.0.0+2"""")
                .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
        )

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
        )
        val result = checker.checkForUpdates(currentVersionName = "1.8.0", currentVersionCode = 1)
        assertTrue(result is UpdateCheckResult.Error)
    }

    @Test(timeout = 15_000)
    fun ignoresPrereleaseEntries() = runBlocking {
        val body = """
            [
              {
                "tag_name": "android-v3.0.0-rc.1+99",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v3.0.0-rc.1+99",
                "draft": false,
                "prerelease": true
              },
              {
                "tag_name": "android-v2.1.0+4",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v2.1.0+4",
                "draft": false,
                "prerelease": false
              }
            ]
        """.trimIndent()
        server.enqueue(MockResponse().setResponseCode(200).setBody(body))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
        )
        val result = checker.checkForUpdates(currentVersionName = "2.0.0", currentVersionCode = 1)
        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val available = result as UpdateCheckResult.UpdateAvailable
        assertEquals("android-v2.1.0+4", available.tagName)
        assertEquals("2.1.0", available.versionName)
        assertEquals(4, available.versionCode)
    }

    @Test(timeout = 15_000)
    fun alignsCandidateComparatorAndIsNewerPrecedence() = runBlocking {
        val body = """
            [
              {
                "tag_name": "android-v2.0.0+1",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v2.0.0+1",
                "draft": false,
                "prerelease": false
              },
              {
                "tag_name": "android-v1.9.0+5",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v1.9.0+5",
                "draft": false,
                "prerelease": false
              }
            ]
        """.trimIndent()
        server.enqueue(MockResponse().setResponseCode(200).setBody(body))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
        )
        val result = checker.checkForUpdates(currentVersionName = "1.9.0", currentVersionCode = 3)
        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val available = result as UpdateCheckResult.UpdateAvailable
        assertEquals("android-v2.0.0+1", available.tagName)
        assertTrue(GitHubUpdateChecker.isNewer("2.0.0", 1, "1.9.0", 3))
        assertTrue(GitHubUpdateChecker.isNewer("1.9.0", 5, "1.9.0", 3))
        assertFalse(GitHubUpdateChecker.isNewer("1.9.0", 3, "1.9.0", 3))
        assertFalse(GitHubUpdateChecker.isNewer("1.9.0", null, "1.9.0", 3))
    }

    @Test
    fun compareVersionsHandlesEquivalentCoresAndNumericPrereleases() {
        assertEquals(0, GitHubUpdateChecker.compareVersions("2.0", "2.0.0"))
        assertEquals(0, GitHubUpdateChecker.compareVersions("2.0.0", "2.0"))
        assertFalse(GitHubUpdateChecker.isNewer("2.0.0", 1, "2.0", 1))
        assertFalse(GitHubUpdateChecker.isNewer("2.0", 1, "2.0.0", 1))

        assertTrue(GitHubUpdateChecker.compareVersions("2.0.0-rc.10", "2.0.0-rc.2") > 0)
        assertTrue(GitHubUpdateChecker.compareVersions("2.0.0-rc.2", "2.0.0-rc.10") < 0)
        assertTrue(GitHubUpdateChecker.compareVersions("2.0.0-rc.10", "2.0.0") < 0)
        assertTrue(GitHubUpdateChecker.compareVersions("2.0.0-alpha.1", "2.0.0-alpha.beta") < 0)
        assertTrue(GitHubUpdateChecker.compareVersions("2.0.0-alpha", "2.0.0-alpha.1") < 0)
        assertEquals(0, GitHubUpdateChecker.compareVersions("2.0-rc.2", "2.0.0-rc.2"))
    }

    @Test(timeout = 15_000)
    fun resolvesApkAndSha256FromReleaseManifestWhenPresent() = runBlocking {
        val expectedSha = "a".repeat(64)
        val apkUrl = server.url("/downloads/sera-toolkit-2.0.1-universal.apk").toString()
        val manifestUrl = server.url("/downloads/android-app-manifest.json").toString()

        val releasesBody = """
            [
              {
                "tag_name": "android-v2.0.1+7",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v2.0.1%2B7",
                "body": "Fallback release notes",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {
                    "name": "sera-toolkit-2.0.1-universal.apk",
                    "browser_download_url": "$apkUrl",
                    "size": 2400000
                  },
                  {
                    "name": "android-app-manifest.json",
                    "browser_download_url": "$manifestUrl",
                    "size": 256
                  }
                ]
              }
            ]
        """.trimIndent()
        val manifestBody = """
            {
              "versionCode": 7,
              "versionName": "2.0.1",
              "sha256": "$expectedSha",
              "assetName": "sera-toolkit-2.0.1-universal.apk",
              "apkUrl": "$apkUrl",
              "releaseNotes": "Added in-app updater and instant tab switching."
            }
        """.trimIndent()

        server.enqueue(MockResponse().setResponseCode(200).setBody(releasesBody))
        server.enqueue(MockResponse().setResponseCode(200).setBody(manifestBody))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
            supportedAbis = listOf("arm64-v8a"),
        )
        val result = checker.checkForUpdates(currentVersionName = "2.0.0", currentVersionCode = 6)
        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val available = result as UpdateCheckResult.UpdateAvailable
        assertEquals("2.0.1", available.versionName)
        assertEquals(7, available.versionCode)
        assertEquals(apkUrl, available.apkUrl)
        assertEquals(expectedSha, available.apkSha256)
        assertEquals(2_400_000L, available.apkSizeBytes)
        assertEquals("Added in-app updater and instant tab switching.", available.releaseNotes)
        assertTrue(available.canInstallInApp)
    }

    @Test(timeout = 15_000)
    fun fallsBackToGitHubAssetDigestAndPrefersMatchingAbi() = runBlocking {
        val digestHex = "b".repeat(64)
        val armUrl = server.url("/downloads/sera-toolkit-2.0.1-arm64-v8a.apk").toString()
        val universalUrl = server.url("/downloads/sera-toolkit-2.0.1-universal.apk").toString()

        val releasesBody = """
            [
              {
                "tag_name": "android-v2.0.1+7",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v2.0.1%2B7",
                "body": "Release body",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {
                    "name": "sera-toolkit-2.0.1-universal.apk",
                    "browser_download_url": "$universalUrl",
                    "size": 3000000,
                    "digest": "sha256:${"c".repeat(64)}"
                  },
                  {
                    "name": "sera-toolkit-2.0.1-arm64-v8a.apk",
                    "browser_download_url": "$armUrl",
                    "size": 2100000,
                    "digest": "sha256:$digestHex"
                  }
                ]
              }
            ]
        """.trimIndent()
        server.enqueue(MockResponse().setResponseCode(200).setBody(releasesBody))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
            supportedAbis = listOf("arm64-v8a", "armeabi-v7a"),
        )
        val result = checker.checkForUpdates(currentVersionName = "2.0.0", currentVersionCode = 6)
        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val available = result as UpdateCheckResult.UpdateAvailable
        assertEquals(armUrl, available.apkUrl)
        assertEquals(digestHex, available.apkSha256)
        assertEquals(2_100_000L, available.apkSizeBytes)
        assertEquals("Release body", available.releaseNotes)
        assertTrue(available.canInstallInApp)
    }

    @Test(timeout = 15_000)
    fun rejectsCrossOriginHttpAssetUrls() = runBlocking {
        val releasesBody = """
            [
              {
                "tag_name": "android-v2.0.1+7",
                "html_url": "https://github.com/seraphicidal/sera-toolkit/releases/tag/android-v2.0.1%2B7",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {
                    "name": "sera-toolkit-2.0.1-universal.apk",
                    "browser_download_url": "http://evil.example/sera-toolkit-2.0.1-universal.apk",
                    "size": 2100000,
                    "digest": "sha256:${"d".repeat(64)}"
                  }
                ]
              }
            ]
        """.trimIndent()
        server.enqueue(MockResponse().setResponseCode(200).setBody(releasesBody))

        val checker = GitHubUpdateChecker(
            httpClient = OkHttpClient(),
            releasesUrl = server.url("/releases").toString(),
        )
        val result = checker.checkForUpdates(currentVersionName = "2.0.0", currentVersionCode = 6)
        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val available = result as UpdateCheckResult.UpdateAvailable
        assertFalse(available.canInstallInApp)
        assertEquals(null, available.apkUrl)
    }
}
