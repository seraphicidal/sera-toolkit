package dev.sera.toolkit.data

import dev.sera.toolkit.model.SeraJson
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadModelsSerializationTest {
    @Test
    fun sameMillisecondSerializationAlwaysEncodesTimestamps() {
        for (i in 0 until 50) {
            val now = System.currentTimeMillis()
            val record = DownloadTaskRecord(
                id = "task-$i",
                sourceUrl = "https://example.com/video/$i",
                serverUrl = "https://sera.example.com",
                title = "Video $i",
                createdAtEpochMs = now,
                updatedAtEpochMs = now,
            )
            val encoded = SeraJson.encodeToString(record)
            assertTrue("Missing createdAtEpochMs on attempt $i: $encoded", encoded.contains("\"createdAtEpochMs\":$now"))
            assertTrue("Missing updatedAtEpochMs on attempt $i: $encoded", encoded.contains("\"updatedAtEpochMs\":$now"))
        }
    }

    @Test
    fun defaultConstructorTimestampsSerializeAndPreserveFifoOrderAcrossRoundTrip() {
        val base = System.currentTimeMillis()
        val tasks = listOf(
            DownloadTaskRecord(
                id = "task-first",
                sourceUrl = "https://example.com/1",
                serverUrl = "https://sera.example.com",
                title = "First",
                createdAtEpochMs = base,
                updatedAtEpochMs = base,
            ),
            DownloadTaskRecord(
                id = "task-second",
                sourceUrl = "https://example.com/2",
                serverUrl = "https://sera.example.com",
                title = "Second",
                createdAtEpochMs = base + 1L,
                updatedAtEpochMs = base + 1L,
            ),
            DownloadTaskRecord(
                id = "task-third",
                sourceUrl = "https://example.com/3",
                serverUrl = "https://sera.example.com",
                title = "Third",
                createdAtEpochMs = base + 2L,
                updatedAtEpochMs = base + 2L,
            ),
        )
        val encoded = SeraJson.encodeToString(tasks.reversed())
        Thread.sleep(10L)
        val decoded = SeraJson.decodeFromString<List<DownloadTaskRecord>>(encoded)
        val orderedIds = decoded.sortedBy { it.createdAtEpochMs }.map { it.id }
        assertEquals(listOf("task-first", "task-second", "task-third"), orderedIds)
        assertEquals(base, decoded.first { it.id == "task-first" }.createdAtEpochMs)

        val defaultTask = DownloadTaskRecord(
            id = "task-default",
            sourceUrl = "https://example.com/default",
            serverUrl = "https://sera.example.com",
            title = "Default",
        )
        val defaultEncoded = SeraJson.encodeToString(defaultTask)
        assertTrue(defaultEncoded.contains("\"createdAtEpochMs\":"))
        assertTrue(defaultEncoded.contains("\"updatedAtEpochMs\":"))
    }
}
