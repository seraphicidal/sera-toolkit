package dev.sera.toolkit.data

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

private data class DownloadOriginTag(
    val scheme: String,
    val host: String,
    val port: Int,
)

object Sha256Verifier {
    private val HEX_64_REGEX = Regex("^[a-f0-9]{64}$")

    fun normalizeExpected(raw: String): String {
        return raw.trim()
            .removePrefix("sha256:")
            .removePrefix("SHA256:")
            .trim()
            .lowercase()
    }

    fun isValidSha256(raw: String): Boolean {
        return HEX_64_REGEX.matches(normalizeExpected(raw))
    }

    fun computeHex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun computeHex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(65_536)
        FileInputStream(file).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun matches(file: File, expectedHex: String): Boolean {
        val expected = normalizeExpected(expectedHex)
        if (!HEX_64_REGEX.matches(expected)) return false
        if (!file.isFile) return false
        return computeHex(file) == expected
    }
}

sealed interface ApkDownloadOutcome {
    data class Verified(
        val file: File,
        val sha256: String,
        val sizeBytes: Long,
    ) : ApkDownloadOutcome

    data class Failed(
        val reason: String,
    ) : ApkDownloadOutcome
}

class AppSelfUpdater(
    baseHttpClient: OkHttpClient,
    private val maxApkBytes: Long = MAX_APK_BYTES,
    private val allowedHttpOrigin: HttpUrl? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private val downloadClient: OkHttpClient = baseHttpClient.newBuilder()
        .followRedirects(true)
        .followSslRedirects(false)
        .addInterceptor { chain ->
            val req = chain.request()
            val origin = DownloadOriginTag(req.url.scheme, req.url.host, req.url.port)
            chain.proceed(req.newBuilder().tag(DownloadOriginTag::class.java, origin).build())
        }
        .addNetworkInterceptor { chain ->
            val req = chain.request()
            val origin = req.tag(DownloadOriginTag::class.java)
            val cleaned = if (
                origin != null &&
                req.header("Authorization") != null &&
                (
                    !req.url.scheme.equals(origin.scheme, ignoreCase = true) ||
                        !req.url.host.equals(origin.host, ignoreCase = true) ||
                        req.url.port != origin.port
                    )
            ) {
                req.newBuilder().removeHeader("Authorization").build()
            } else {
                req
            }
            chain.proceed(cleaned)
        }
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.MINUTES)
        .writeTimeout(60, TimeUnit.SECONDS)
        .callTimeout(10, TimeUnit.MINUTES)
        .build()

    fun canInstallPackages(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    }

    fun createInstallUnknownAppsIntent(context: Context): Intent {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        } else {
            Intent(Settings.ACTION_SECURITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    fun updatesDirectory(context: Context): File =
        File(context.applicationContext.filesDir, UPDATES_DIR_NAME)

    suspend fun downloadAndVerifyApk(
        apkUrl: String,
        expectedSha256: String,
        versionCode: Int,
        updatesDir: File,
        userAgentVersion: String = "android",
        onProgress: (bytesDownloaded: Long, totalBytes: Long?) -> Unit = { _, _ -> },
        onVerifying: () -> Unit = {},
    ): ApkDownloadOutcome = withContext(ioDispatcher) {
        if (versionCode <= 0) {
            return@withContext ApkDownloadOutcome.Failed("Invalid update build number.")
        }
        val expectedSha = Sha256Verifier.normalizeExpected(expectedSha256)
        if (!Sha256Verifier.isValidSha256(expectedSha)) {
            return@withContext ApkDownloadOutcome.Failed("Update checksum is missing or invalid.")
        }
        val parsedUrl = apkUrl.trim().toHttpUrlOrNull()
            ?: return@withContext ApkDownloadOutcome.Failed("Invalid update download URL.")
        val allowedUrl = parsedUrl.scheme.equals("https", ignoreCase = true) ||
            (
                parsedUrl.scheme.equals("http", ignoreCase = true) &&
                    allowedHttpOrigin != null &&
                    isSameOrigin(parsedUrl, allowedHttpOrigin)
                )
        if (!allowedUrl) {
            return@withContext ApkDownloadOutcome.Failed("Update download URL must use HTTPS.")
        }
        if (!updatesDir.exists() && !updatesDir.mkdirs()) {
            return@withContext ApkDownloadOutcome.Failed("Could not prepare update storage directory.")
        }

        val finalFile = File(updatesDir, "sera-toolkit-v$versionCode.apk")
        if (
            finalFile.isFile &&
            finalFile.length() in 4L..maxApkBytes &&
            hasZipMagicHeader(finalFile) &&
            Sha256Verifier.matches(finalFile, expectedSha)
        ) {
            onProgress(finalFile.length(), finalFile.length())
            return@withContext ApkDownloadOutcome.Verified(
                file = finalFile,
                sha256 = expectedSha,
                sizeBytes = finalFile.length(),
            )
        }

        val partFile = File(updatesDir, "sera-toolkit-v$versionCode.apk.part")
        partFile.delete()

        val request = Request.Builder()
            .url(parsedUrl)
            .header("User-Agent", "SERA.toolkit-Android/$userAgentVersion")
            .get()
            .build()

        val call = downloadClient.newCall(request)
        try {
            withCallCancellation(call) {
                call.awaitResponse().use { response ->
                    if (!response.isSuccessful) {
                        return@withContext ApkDownloadOutcome.Failed(
                            "Download failed (HTTP ${response.code}).",
                        )
                    }
                    val body = response.body
                        ?: return@withContext ApkDownloadOutcome.Failed("Empty APK response.")

                    val declaredBytes = maxOf(
                        body.contentLength(),
                        response.header("Content-Length")?.trim()?.toLongOrNull() ?: -1L,
                    )
                    if (declaredBytes > maxApkBytes) {
                        call.cancel()
                        return@withContext ApkDownloadOutcome.Failed(
                            "Update APK exceeds the maximum allowed size.",
                        )
                    }

                    val totalBytes = declaredBytes.takeIf { it > 0L }
                    var downloaded = 0L
                    val digest = MessageDigest.getInstance("SHA-256")
                    val buffer = ByteArray(65_536)
                    val magicHeader = ByteArray(4)
                    var magicCollected = 0
                    var lastProgressEmitAt = 0L

                    body.byteStream().use { input ->
                        FileOutputStream(partFile).use { output ->
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                val read = input.read(buffer)
                                if (read <= 0) break

                                if (downloaded + read > maxApkBytes) {
                                    call.cancel()
                                    throw IOException("Update APK exceeds the maximum allowed size.")
                                }

                                if (magicCollected < 4) {
                                    val copyCount = minOf(4 - magicCollected, read)
                                    System.arraycopy(buffer, 0, magicHeader, magicCollected, copyCount)
                                    magicCollected += copyCount
                                    if (magicCollected == 4 && !isZipMagicBytes(magicHeader)) {
                                        call.cancel()
                                        throw IOException("Downloaded file is not a valid Android APK.")
                                    }
                                }

                                output.write(buffer, 0, read)
                                digest.update(buffer, 0, read)
                                downloaded += read

                                val now = System.currentTimeMillis()
                                if (now - lastProgressEmitAt >= PROGRESS_THROTTLE_MS ||
                                    (totalBytes != null && downloaded >= totalBytes)
                                ) {
                                    lastProgressEmitAt = now
                                    onProgress(downloaded, totalBytes)
                                }
                            }
                            output.fd.sync()
                        }
                    }

                    onProgress(downloaded, totalBytes ?: downloaded)

                    if (magicCollected < 4 || !isZipMagicBytes(magicHeader)) {
                        partFile.delete()
                        return@withContext ApkDownloadOutcome.Failed(
                            "Downloaded file is not a valid Android APK.",
                        )
                    }

                    onVerifying()
                    val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                    if (actualSha != expectedSha) {
                        partFile.delete()
                        return@withContext ApkDownloadOutcome.Failed(
                            "Update integrity check failed (SHA-256 mismatch).",
                        )
                    }

                    if (finalFile.exists()) {
                        finalFile.delete()
                    }
                    if (!partFile.renameTo(finalFile)) {
                        partFile.copyTo(finalFile, overwrite = true)
                        partFile.delete()
                    }
                    cleanupOldApks(updatesDir, keepName = finalFile.name)

                    ApkDownloadOutcome.Verified(
                        file = finalFile,
                        sha256 = actualSha,
                        sizeBytes = finalFile.length(),
                    )
                }
            }
        } catch (cancelled: CancellationException) {
            partFile.delete()
            throw cancelled
        } catch (error: IOException) {
            currentCoroutineContext().ensureActive()
            partFile.delete()
            ApkDownloadOutcome.Failed(
                error.message?.takeIf { it.isNotBlank() } ?: "Could not download the update.",
            )
        }
    }

    suspend fun installApkWithPackageInstaller(
        context: Context,
        apkFile: File,
        expectedVersionCode: Int,
        versionName: String,
    ): Boolean = withContext(ioDispatcher) {
        if (!apkFile.isFile || !hasZipMagicHeader(apkFile)) {
            return@withContext false
        }
        val appContext = context.applicationContext
        val installer = appContext.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(appContext.packageName)
            setSize(apkFile.length())
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                setPackageSource(PackageInstaller.PACKAGE_SOURCE_OTHER)
            }
        }

        var sessionId = -1
        try {
            sessionId = installer.createSession(params)
            installer.openSession(sessionId).use { session ->
                FileInputStream(apkFile).use { input ->
                    session.openWrite("sera-toolkit.apk", 0, apkFile.length()).use { output ->
                        val buffer = ByteArray(65_536)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                        }
                        session.fsync(output)
                    }
                }

                val callbackIntent = Intent(appContext, AppUpdateResultReceiver::class.java).apply {
                    putExtra(AppUpdateResultReceiver.EXTRA_APK_PATH, apkFile.absolutePath)
                    putExtra(AppUpdateResultReceiver.EXTRA_VERSION_CODE, expectedVersionCode)
                    putExtra(AppUpdateResultReceiver.EXTRA_VERSION_NAME, versionName)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
                val statusIntent = PendingIntent.getBroadcast(
                    appContext,
                    expectedVersionCode,
                    callbackIntent,
                    flags,
                )
                session.commit(statusIntent.intentSender)
            }
            true
        } catch (cancelled: CancellationException) {
            if (sessionId != -1) {
                runCatching { installer.abandonSession(sessionId) }
            }
            throw cancelled
        } catch (_: Exception) {
            if (sessionId != -1) {
                runCatching { installer.abandonSession(sessionId) }
            }
            false
        }
    }

    private fun cleanupOldApks(updatesDir: File, keepName: String) {
        updatesDir.listFiles()?.forEach { child ->
            if (
                child.isFile &&
                child.name != keepName &&
                (child.name.endsWith(".apk") || child.name.endsWith(".apk.part"))
            ) {
                child.delete()
            }
        }
    }

    companion object {
        const val MAX_APK_BYTES: Long = 256L * 1024L * 1024L
        const val UPDATES_DIR_NAME: String = "updates"
        private const val PROGRESS_THROTTLE_MS = 80L

        internal fun isSameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
            a.scheme.equals(b.scheme, ignoreCase = true) &&
                a.host.equals(b.host, ignoreCase = true) &&
                a.port == b.port

        internal fun isZipMagicBytes(header: ByteArray): Boolean =
            header.size >= 4 &&
                header[0] == 0x50.toByte() &&
                header[1] == 0x4B.toByte() &&
                header[2] == 0x03.toByte() &&
                header[3] == 0x04.toByte()

        internal fun hasZipMagicHeader(file: File): Boolean {
            if (!file.isFile || file.length() < 4L) return false
            val header = ByteArray(4)
            return runCatching {
                FileInputStream(file).use { input ->
                    input.read(header) == 4 && isZipMagicBytes(header)
                }
            }.getOrDefault(false)
        }
    }
}
