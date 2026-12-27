package dev.sera.toolkit.worker

import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.HistoryEntry
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal class InMemoryDownloadTaskStore(
    initialSettings: UserSettings = UserSettings(),
    initialTasks: List<DownloadTaskRecord> = emptyList(),
) : DownloadTaskStore {
    private val mutex = Mutex()
    private val settingsFlow = MutableStateFlow(initialSettings)
    private val tasksFlow = MutableStateFlow(initialTasks)
    private val historyEntries = mutableListOf<HistoryEntry>()

    override val tasks: Flow<List<DownloadTaskRecord>> = tasksFlow

    override suspend fun currentSettings(): UserSettings = settingsFlow.value

    override suspend fun currentDownloadTasks(): List<DownloadTaskRecord> = tasksFlow.value

    override suspend fun updateDownloadTasks(
        transform: (List<DownloadTaskRecord>) -> List<DownloadTaskRecord>,
    ) {
        mutex.withLock {
            tasksFlow.value = transform(tasksFlow.value)
        }
    }

    override suspend fun addHistoryEntry(entry: HistoryEntry) {
        mutex.withLock {
            historyEntries.add(entry)
        }
    }

    override suspend fun completeTaskWithHistory(taskId: String, entry: HistoryEntry) {
        mutex.withLock {
            historyEntries.add(entry)
            tasksFlow.value = tasksFlow.value.filterNot { it.id == taskId }
        }
    }

    fun snapshotTasks(): List<DownloadTaskRecord> = tasksFlow.value

    fun snapshotHistory(): List<HistoryEntry> = historyEntries.toList()
}
