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
}
