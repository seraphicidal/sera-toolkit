package dev.sera.toolkit.domain

import dev.sera.toolkit.data.DeviceDownloadManager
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
}
