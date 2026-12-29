package dev.sera.shared

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File
import java.io.FileInputStream
import java.math.BigInteger
import java.security.MessageDigest
import okhttp3.HttpUrl

object SharedSha256Verifier {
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

object SharedUpdateVersionComparator {
    fun isUpdateAvailable(
        currentVersionCode: Int,
        currentVersionName: String,
        candidateVersionCode: Int,
        candidateVersionName: String? = null,
    ): Boolean {
        if (candidateVersionCode > currentVersionCode) return true
        if (candidateVersionCode < currentVersionCode) return false
        if (!candidateVersionName.isNullOrBlank()) {
            return compareSemver(candidateVersionName, currentVersionName) > 0
        }
        return false
    }

    fun compareSemver(a: String, b: String): Int {
        val aClean = a.trim().removePrefix("v").substringBefore('+')
        val bClean = b.trim().removePrefix("v").substringBefore('+')
        val aCore = aClean.substringBefore('-')
        val bCore = bClean.substringBefore('-')
        val aParts = aCore.split('.').map { it.trim().toIntOrNull() ?: 0 }
        val bParts = bCore.split('.').map { it.trim().toIntOrNull() ?: 0 }
        val maxLen = maxOf(aParts.size, bParts.size)
        for (i in 0 until maxLen) {
            val diff = aParts.getOrElse(i) { 0 }.compareTo(bParts.getOrElse(i) { 0 })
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
            aPre != null && bPre != null -> comparePrerelease(aPre, bPre)
            else -> 0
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

object SharedApkInstallHelper {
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

    fun isSameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
        a.scheme.equals(b.scheme, ignoreCase = true) &&
            a.host.equals(b.host, ignoreCase = true) &&
            a.port == b.port

    fun isZipMagicBytes(header: ByteArray): Boolean =
        header.size >= 4 &&
            header[0] == 0x50.toByte() &&
            header[1] == 0x4B.toByte() &&
            header[2] == 0x03.toByte() &&
            header[3] == 0x04.toByte()

    fun hasZipMagicHeader(file: File): Boolean {
        if (!file.isFile || file.length() < 4L) return false
        val header = ByteArray(4)
        return runCatching {
            FileInputStream(file).use { input ->
                input.read(header) == 4 && isZipMagicBytes(header)
            }
        }.getOrDefault(false)
    }
}
