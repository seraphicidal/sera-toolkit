package dev.sera.toolkit.data

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class AppSelfUpdaterTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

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

    private fun fakeApkPayload(extra: String = "sera-toolkit-test-apk"): ByteArray {
        val header = byteArrayOf(0x50, 0x4B, 0x03, 0x04)
        return header + extra.toByteArray(Charsets.UTF_8)
    }

    @Test
    fun sha256VerifierNormalizesAndValidatesDigests() {
        val payload = fakeApkPayload("digest-check")
        val hex = Sha256Verifier.computeHex(payload)
        assertEquals(64, hex.length)
        assertEquals(hex, Sha256Verifier.normalizeExpected("  SHA256:${hex.uppercase()}  "))
        assertTrue(Sha256Verifier.isValidSha256("sha256:$hex"))
        assertFalse(Sha256Verifier.isValidSha256("not-a-hash"))

        val file = tempFolder.newFile("sample.apk")
        file.writeBytes(payload)
        assertTrue(Sha256Verifier.matches(file, "sha256:$hex"))
        assertFalse(Sha256Verifier.matches(file, "0".repeat(64)))
    }

    @Test(timeout = 15_000)
    fun downloadsVerifiesAndReusesCachedApkAndCleansOlderBuilds() = runBlocking {
        val payload = fakeApkPayload("build-7-content")
        val sha256 = Sha256Verifier.computeHex(payload)
        val updatesDir = tempFolder.newFolder("updates")
        val oldApk = File(updatesDir, "sera-toolkit-v6.apk").apply { writeBytes(fakeApkPayload("old")) }
        assertTrue(oldApk.exists())

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(payload)),
        )

        val updater = AppSelfUpdater(
            baseHttpClient = OkHttpClient(),
            allowedHttpOrigin = server.url("/"),
        )
        val progressEvents = mutableListOf<Pair<Long, Long?>>()
        var verifyingCalled = false

        val first = updater.downloadAndVerifyApk(
            apkUrl = server.url("/sera-toolkit-2.0.1-universal.apk").toString(),
            expectedSha256 = "sha256:$sha256",
            versionCode = 7,
            updatesDir = updatesDir,
            userAgentVersion = "2.0.0",
            onProgress = { downloaded, total -> progressEvents += downloaded to total },
            onVerifying = { verifyingCalled = true },
        )

        assertTrue(first is ApkDownloadOutcome.Verified)
        val verified = first as ApkDownloadOutcome.Verified
        assertEquals(sha256, verified.sha256)
        assertEquals(payload.size.toLong(), verified.sizeBytes)
        assertTrue(verified.file.isFile)
        assertFalse(oldApk.exists())
        assertTrue(verifyingCalled)
        assertTrue(progressEvents.isNotEmpty())
        assertEquals(1, server.requestCount)

        // Second call should hit cache without making an HTTP request.
        val cached = updater.downloadAndVerifyApk(
            apkUrl = server.url("/sera-toolkit-2.0.1-universal.apk").toString(),
            expectedSha256 = sha256,
            versionCode = 7,
            updatesDir = updatesDir,
        )
        assertTrue(cached is ApkDownloadOutcome.Verified)
        assertEquals(1, server.requestCount)
    }

    @Test(timeout = 15_000)
    fun rejectsChecksumMismatchAndDeletesPartialFile() = runBlocking {
        val payload = fakeApkPayload("tampered-apk")
        val updatesDir = tempFolder.newFolder("updates-bad-sha")
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(payload)),
        )

        val updater = AppSelfUpdater(
            baseHttpClient = OkHttpClient(),
            allowedHttpOrigin = server.url("/"),
        )
        val outcome = updater.downloadAndVerifyApk(
            apkUrl = server.url("/apk").toString(),
            expectedSha256 = "f".repeat(64),
            versionCode = 8,
            updatesDir = updatesDir,
        )

        assertTrue(outcome is ApkDownloadOutcome.Failed)
        assertTrue((outcome as ApkDownloadOutcome.Failed).reason.contains("SHA-256"))
        assertFalse(File(updatesDir, "sera-toolkit-v8.apk").exists())
        assertFalse(File(updatesDir, "sera-toolkit-v8.apk.part").exists())
    }

    @Test(timeout = 15_000)
    fun rejectsNonZipPayloadEvenIfSha256Matches() = runBlocking {
        val htmlBytes = "<html><body>Not an APK</body></html>".toByteArray(Charsets.UTF_8)
        val sha256 = Sha256Verifier.computeHex(htmlBytes)
        val updatesDir = tempFolder.newFolder("updates-non-zip")
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(htmlBytes)),
        )

        val updater = AppSelfUpdater(
            baseHttpClient = OkHttpClient(),
            allowedHttpOrigin = server.url("/"),
        )
        val outcome = updater.downloadAndVerifyApk(
            apkUrl = server.url("/not-an-apk").toString(),
            expectedSha256 = sha256,
            versionCode = 9,
            updatesDir = updatesDir,
        )

        assertTrue(outcome is ApkDownloadOutcome.Failed)
        assertTrue((outcome as ApkDownloadOutcome.Failed).reason.contains("not a valid Android APK"))
        assertFalse(File(updatesDir, "sera-toolkit-v9.apk").exists())
    }

    @Test(timeout = 15_000)
    fun rejectsPayloadsExceedingMaxSizeCap() = runBlocking {
        val payload = fakeApkPayload("0123456789abcdefghijklmnopqrstuvwxyz")
        val sha256 = Sha256Verifier.computeHex(payload)
        val updatesDir = tempFolder.newFolder("updates-too-large")
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(payload)),
        )

        val updater = AppSelfUpdater(
            baseHttpClient = OkHttpClient(),
            maxApkBytes = 16L,
            allowedHttpOrigin = server.url("/"),
        )
        val outcome = updater.downloadAndVerifyApk(
            apkUrl = server.url("/oversized.apk").toString(),
            expectedSha256 = sha256,
            versionCode = 10,
            updatesDir = updatesDir,
        )

        assertTrue(outcome is ApkDownloadOutcome.Failed)
        assertTrue((outcome as ApkDownloadOutcome.Failed).reason.contains("maximum allowed size"))
    }

    @Test(timeout = 15_000)
    fun rejectsHttpUrlWhenOriginIsNotExplicitlyAllowed() = runBlocking {
        val payload = fakeApkPayload("plain-http")
        val sha256 = Sha256Verifier.computeHex(payload)
        val updatesDir = tempFolder.newFolder("updates-http-reject")

        val updater = AppSelfUpdater(baseHttpClient = OkHttpClient())
        val outcome = updater.downloadAndVerifyApk(
            apkUrl = server.url("/apk").toString(),
            expectedSha256 = sha256,
            versionCode = 11,
            updatesDir = updatesDir,
        )

        assertTrue(outcome is ApkDownloadOutcome.Failed)
        assertTrue((outcome as ApkDownloadOutcome.Failed).reason.contains("HTTPS"))
        assertEquals(0, server.requestCount)
    }
}
