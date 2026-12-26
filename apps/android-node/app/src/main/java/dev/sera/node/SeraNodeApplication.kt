package dev.sera.node

import android.app.Application
import dev.sera.node.extractor.ToolSwapDrainGate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

internal class OrphanWorkReaper {
    private val started = AtomicBoolean(false)
    private val completed = CompletableDeferred<Unit>()

    fun ensureStarted(
        scope: CoroutineScope,
        cacheRoot: File,
        activeTaskIdsProvider: () -> Set<String> = { emptySet() },
        dispatcher: CoroutineDispatcher = Dispatchers.IO,
        reapBlock: (File, () -> Set<String>) -> Unit = { root, activeProvider ->
            SeraNodeApplication.reapOrphanedWorkDirectories(root, activeProvider)
        },
    ): CompletableDeferred<Unit> {
        if (started.compareAndSet(false, true)) {
            scope.launch(dispatcher) {
                try {
                    reapBlock(cacheRoot, activeTaskIdsProvider)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Throwable) {
                } finally {
                    completed.complete(Unit)
                }
            }
        }
        return completed
    }
}

class SeraNodeApplication : Application() {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        ServiceLocator.notificationManager(this).ensureChannels()
        ServiceLocator.connectivityMonitor(this).start()
        ServiceLocator.logStore(this).info(
            "SERVICE",
            "SERA Node v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) initialized",
        )
        appScope.launch {
            try {
                ServiceLocator.preferences(this@SeraNodeApplication).migratePlaintextSecretsIfNeeded()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
            }
        }
        ensureOrphanReapStarted(
            scope = appScope,
            cacheRoot = cacheDir,
            activeTaskIdsProvider = { ToolSwapDrainGate.shared.activeTaskIdsSnapshot() },
        )
    }

    companion object {
        private val orphanReaper = OrphanWorkReaper()

        internal fun ensureOrphanReapStarted(
            scope: CoroutineScope,
            cacheRoot: File,
            activeTaskIdsProvider: () -> Set<String> = { ToolSwapDrainGate.shared.activeTaskIdsSnapshot() },
        ): CompletableDeferred<Unit> =
            orphanReaper.ensureStarted(
                scope = scope,
                cacheRoot = cacheRoot,
                activeTaskIdsProvider = activeTaskIdsProvider,
            )

        internal fun isActiveWorkDirectoryName(dirName: String, activeTaskIds: Set<String>): Boolean {
            if (activeTaskIds.isEmpty()) return false
            if (dirName in activeTaskIds) return true
            return dirName.startsWith("job-") && dirName.removePrefix("job-") in activeTaskIds
        }

        fun reapOrphanedWorkDirectories(
            cacheRoot: File,
            activeTaskIdsProvider: () -> Set<String> = { emptySet() },
        ) {
            for (dirName in listOf("work", "sera-work")) {
                val base = File(cacheRoot, dirName)
                if (!base.isDirectory) continue
                val baseCanonical = runCatching { base.canonicalPath }.getOrNull() ?: continue
                base.listFiles()?.forEach { child ->
                    if (isActiveWorkDirectoryName(child.name, activeTaskIdsProvider())) {
                        return@forEach
                    }
                    runCatching {
                        val childCanonical = child.canonicalPath
                        if (childCanonical.startsWith(baseCanonical + File.separator)) {
                            if (!isActiveWorkDirectoryName(child.name, activeTaskIdsProvider())) {
                                child.deleteRecursively()
                            }
                        }
                    }
                }
            }
        }
    }
}
