package dev.sera.toolkit.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SeraPreferencesTaskCapTest {
    @Test
    fun capDownloadTasksPreservesActiveTasksPastOneHundredEntries() {
        val failedTasks = (1..105).map { idx ->
            sampleTask(
                id = "failed-$idx",
                status = DownloadTaskStatus.FAILED,
                timestamp = idx.toLong(),
            )
        }
        val activeTasks = listOf(
            sampleTask(id = "running-1", status = DownloadTaskStatus.RUNNING, timestamp = 200L),
            sampleTask(id = "queued-1", status = DownloadTaskStatus.QUEUED, timestamp = 201L),
            sampleTask(id = "queued-2", status = DownloadTaskStatus.QUEUED, timestamp = 202L),
        )

        val capped = SeraPreferences.capDownloadTasks(failedTasks + activeTasks)

        assertEquals(SeraPreferences.MAX_TRACKED_TASKS, capped.size)
        val ids = capped.map { it.id }
        assertTrue(ids.contains("running-1"))
        assertTrue(ids.contains("queued-1"))
        assertTrue(ids.contains("queued-2"))
        assertEquals(97, capped.count { it.status == DownloadTaskStatus.FAILED })
        assertEquals("failed-1", capped.first().id)
        assertEquals("failed-97", capped.last { it.status == DownloadTaskStatus.FAILED }.id)
    }

    @Test
    fun capDownloadTasksNeverDropsActiveTasksWhenActiveCountExceedsCap() {
        val activeTasks = (1..105).map { idx ->
            sampleTask(
                id = "active-$idx",
                status = if (idx == 1) DownloadTaskStatus.RUNNING else DownloadTaskStatus.QUEUED,
                timestamp = idx.toLong(),
            )
        }
        val failedTasks = (1..5).map { idx ->
            sampleTask(
                id = "failed-$idx",
                status = DownloadTaskStatus.FAILED,
                timestamp = 500L + idx,
            )
        }

        val capped = SeraPreferences.capDownloadTasks(failedTasks + activeTasks)

        assertEquals(105, capped.size)
        assertTrue(capped.all { it.status == DownloadTaskStatus.RUNNING || it.status == DownloadTaskStatus.QUEUED })
    }

    @Test
    fun capDownloadTasksReturnsListUnchangedWhenWithinCap() {
        val tasks = (1..50).map { idx ->
            sampleTask(
                id = "task-$idx",
                status = if (idx % 2 == 0) DownloadTaskStatus.FAILED else DownloadTaskStatus.QUEUED,
                timestamp = idx.toLong(),
            )
        }

        val capped = SeraPreferences.capDownloadTasks(tasks)

        assertEquals(tasks, capped)
    }

    private fun sampleTask(
        id: String,
        status: DownloadTaskStatus,
        timestamp: Long,
    ): DownloadTaskRecord {
        return DownloadTaskRecord(
            id = id,
            sourceUrl = "https://example.com/video/$id",
            serverUrl = "https://sera.example.com",
            title = "Task $id",
            status = status,
            createdAtEpochMs = timestamp,
            updatedAtEpochMs = timestamp,
        )
    }
}
