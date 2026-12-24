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
    fun safeViewMimeTypeNormalizesImageJpgAndBlocksSvg() {
        assertEquals("image/jpeg", DeviceDownloadManager.safeViewMimeType("image/jpg"))
        assertEquals("image/jpeg", DeviceDownloadManager.safeViewMimeType("image/jpeg; charset=binary"))
        assertEquals("image/webp", DeviceDownloadManager.safeViewMimeType("image/webp"))
        assertEquals("application/zip", DeviceDownloadManager.safeViewMimeType("application/zip"))
        assertEquals("application/octet-stream", DeviceDownloadManager.safeViewMimeType("image/svg+xml"))
    }
}
