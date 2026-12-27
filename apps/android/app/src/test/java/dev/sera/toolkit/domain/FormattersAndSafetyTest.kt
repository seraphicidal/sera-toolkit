package dev.sera.toolkit.domain

import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.model.DownloadOption
import dev.sera.toolkit.model.MediaKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FormattersAndSafetyTest {
    @Test
    fun safeDownloadPathAllowsEllipsisInFilenamesAndBlocksTraversal() {
        assertTrue(Formatters.isSafeDownloadPath("/api/jobs/abc123/download"))
        assertTrue(Formatters.isSafeDownloadPath("/api/thumb/tok123"))
        assertTrue(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/nasa%20-%20hello...world.jpg"))
        assertTrue(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/photo..2.jpg"))

        assertFalse(Formatters.isSafeDownloadPath(null))
        assertFalse(Formatters.isSafeDownloadPath(""))
        assertFalse(Formatters.isSafeDownloadPath("//evil.example/api/x"))
        assertFalse(Formatters.isSafeDownloadPath("https://evil.example/api/x"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/../secret"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/.."))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/."))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/%2e%2e"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/%2E%2E/secret"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/foo%2fbar.jpg"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/files/foo%5cbar.jpg"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc\\def"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/user@host/download"))
    }

    @Test
    fun safeDownloadPathSupportsLongSignedThumbTokensAndRejectsQueryAndFragment() {
        val prefix = "/api/thumb/"
        val longToken3000 = prefix + "a".repeat(3_000 - prefix.length)
        val maxToken4200 = prefix + "b".repeat(4_200 - prefix.length)
        val overLimit4201 = prefix + "c".repeat(4_201 - prefix.length)

        assertTrue(Formatters.isSafeDownloadPath(longToken3000))
        assertTrue(Formatters.isSafeDownloadPath(maxToken4200))
        assertFalse(Formatters.isSafeDownloadPath(overLimit4201))

        assertFalse(Formatters.isSafeDownloadPath("/api/thumb/tok123?foo=bar"))
        assertFalse(Formatters.isSafeDownloadPath("/api/thumb/tok123#section"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/download?extra=1"))
        assertFalse(Formatters.isSafeDownloadPath("/api/jobs/abc123/download#frag"))
    }

    @Test
    fun safeViewMimeTypeNormalizesImageJpgAndBlocksSvg() {
        assertEquals("image/jpeg", DeviceDownloadManager.safeViewMimeType("image/jpg"))
        assertEquals("image/jpeg", DeviceDownloadManager.safeViewMimeType("image/jpeg; charset=binary"))
        assertEquals("image/webp", DeviceDownloadManager.safeViewMimeType("image/webp"))
        assertEquals("application/zip", DeviceDownloadManager.safeViewMimeType("application/zip"))
        assertEquals("text/vtt", DeviceDownloadManager.safeViewMimeType("text/vtt"))
        assertEquals("application/x-subrip", DeviceDownloadManager.safeViewMimeType("application/x-subrip"))
        assertEquals("application/epub+zip", DeviceDownloadManager.safeViewMimeType("application/epub+zip"))
        assertEquals("application/x-7z-compressed", DeviceDownloadManager.safeViewMimeType("application/x-7z-compressed"))
        assertEquals("application/x-tar", DeviceDownloadManager.safeViewMimeType("application/x-tar"))
        assertEquals("application/octet-stream", DeviceDownloadManager.safeViewMimeType("image/svg+xml"))
    }

    @Test
    fun sanitizeFilenameEnforcesUtf8ByteBudgetForCjkAndSurrogatePairBoundaries() {
        val cjkRaw = "漢".repeat(100) + ".mp4"
        assertTrue(cjkRaw.toByteArray(Charsets.UTF_8).size > 255)
        val cjkSanitized = DeviceDownloadManager.sanitizeFilename(cjkRaw)
        assertTrue(cjkSanitized.toByteArray(Charsets.UTF_8).size <= 220)
        assertTrue(cjkSanitized.endsWith(".mp4"))
        assertEquals(cjkSanitized, String(cjkSanitized.toByteArray(Charsets.UTF_8), Charsets.UTF_8))

        val clapperEmoji = "\uD83C\uDFAC"
        for (prefix in listOf("", "a", "ab", "abc")) {
            val emojiRaw = prefix + clapperEmoji.repeat(80) + ".mp4"
            assertTrue(emojiRaw.toByteArray(Charsets.UTF_8).size > 255)
            val sanitized = DeviceDownloadManager.sanitizeFilename(emojiRaw)
            val utf8Bytes = sanitized.toByteArray(Charsets.UTF_8)
            assertTrue("Expected <= 220 UTF-8 bytes for prefix '$prefix', got ${utf8Bytes.size}", utf8Bytes.size <= 220)
            assertTrue(sanitized.endsWith(".mp4"))
            assertEquals(sanitized, String(utf8Bytes, Charsets.UTF_8))
            assertNoUnpairedSurrogates(sanitized)
        }

        val longExtRaw = "clip." + clapperEmoji.repeat(12)
        val longExtSanitized = DeviceDownloadManager.sanitizeFilename(longExtRaw)
        assertTrue(longExtSanitized.toByteArray(Charsets.UTF_8).size <= 220)
        assertNoUnpairedSurrogates(longExtSanitized)
    }

    @Test
    fun sanitizeFilenameStripsBidiOverridesZeroWidthAndDelCharacters() {
        assertEquals(
            "video4pm.exe",
            DeviceDownloadManager.sanitizeFilename("video\u202E4pm.exe"),
        )
        assertEquals(
            "clip.mp4",
            DeviceDownloadManager.sanitizeFilename(
                "\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u200B\u200E\u200F\uFEFF\u007Fclip.mp4",
            ),
        )
        assertEquals(
            "sera-download",
            DeviceDownloadManager.sanitizeFilename("\u202E\u200B..."),
        )
    }

    @Test
    fun optionBadgesIgnoresNonFiniteFpsAndAcceptsFiniteHighFps() {
        val base = DownloadOption(
            id = "opt-1",
            itemId = "item-1",
            kind = MediaKind.VIDEO,
            container = "mp4",
            label = "1080p",
        )
        assertFalse(Formatters.optionBadges(base.copy(fps = Double.POSITIVE_INFINITY)).any { it.endsWith("fps") })
        assertFalse(Formatters.optionBadges(base.copy(fps = Double.NaN)).any { it.endsWith("fps") })
        assertTrue(Formatters.optionBadges(base.copy(fps = 60.0)).contains("60fps"))
    }

    private fun assertNoUnpairedSurrogates(value: String) {
        var i = 0
        while (i < value.length) {
            val ch = value[i]
            if (Character.isHighSurrogate(ch)) {
                assertTrue("Unpaired high surrogate at index $i", i + 1 < value.length && Character.isLowSurrogate(value[i + 1]))
                i += 2
            } else {
                assertFalse("Unpaired low surrogate at index $i", Character.isLowSurrogate(ch))
                i += 1
            }
        }
    }
}
