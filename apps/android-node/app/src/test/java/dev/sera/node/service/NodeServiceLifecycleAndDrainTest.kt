package dev.sera.node.service

import dev.sera.node.SeraNodeApplication
import dev.sera.node.OrphanWorkReaper
import dev.sera.node.data.FatalAuthException
import dev.sera.node.data.SeraNodeApiClient
import dev.sera.node.extractor.ToolSwapDrainGate
import dev.sera.node.extractor.ToolSwapDrainTimeoutException
import dev.sera.node.extractor.ToolVersionCache
import dev.sera.node.extractor.resolveYtdlpVersionFast
import dev.sera.node.model.ClaimRequest
import dev.sera.node.model.TaskProgress
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class NodeServiceLifecycleAndDrainTest {

    @Test
    fun defersServerDisconnectWhileActiveTasksRunAndFlushesWhenLastTaskFinishes() {
        val controller = DisconnectDrainController()
        controller.markConnected()
        controller.onTaskStarted("task-1")
        controller.onTaskStarted("task-2")

        assertFalse(controller.shouldDisconnectNowOnPauseOrBlock())
        assertTrue(controller.hasPendingDisconnect())
        assertTrue(controller.isConnected())

        assertFalse(controller.onTaskFinished("task-1"))
        assertTrue(controller.hasPendingDisconnect())
        assertTrue(controller.isConnected())

        assertTrue(controller.onTaskFinished("task-2"))
        assertFalse(controller.hasPendingDisconnect())
        assertFalse(controller.isConnected())

        assertFalse(controller.shouldDisconnectNowOnPauseOrBlock())
    }

    @Test
    fun cancelsDeferredDisconnectIfResumedBeforeActiveTaskFinishes() {
        val controller = DisconnectDrainController()
        controller.markConnected()
        controller.onTaskStarted("task-1")

        assertFalse(controller.shouldDisconnectNowOnPauseOrBlock())
        assertTrue(controller.hasPendingDisconnect())

        controller.cancelDeferredDisconnect()
        assertFalse(controller.hasPendingDisconnect())

        assertFalse(controller.onTaskFinished("task-1"))
        assertTrue(controller.isConnected())
    }

    @Test
    fun disconnectsImmediatelyWhenIdleAndDoesNotDoubleDisconnect() {
        val controller = DisconnectDrainController()
        controller.markConnected()

        assertTrue(controller.shouldDisconnectNowOnPauseOrBlock())
        assertFalse(controller.isConnected())
        assertFalse(controller.shouldDisconnectNowOnPauseOrBlock())
    }

    @Test
    fun wakeLockRenewalTrackerRenewsPeriodicallyAcrossLongTasksAndStopsWhenIdle() {
        assertTrue(NodeForegroundService.WAKE_LOCK_RENEW_INTERVAL_MS > 0L)
        assertTrue(NodeForegroundService.WAKE_LOCK_RENEW_INTERVAL_MS < 30L * 60L * 1000L)

        val tracker = WakeLockRenewalTracker(renewIntervalMs = 10L * 60L * 1000L)
        var now = 1_000L
        tracker.recordSynced(hasActiveTasks = true, nowMs = now)

        var renewals = 0
        for (minute in 1..45) {
            now += 60L * 1000L
            if (tracker.shouldRenew(hasActiveTasks = true, nowMs = now)) {
                renewals += 1
                tracker.recordSynced(hasActiveTasks = true, nowMs = now)
            }
        }

        assertEquals(4, renewals)
        assertFalse(tracker.shouldRenew(hasActiveTasks = false, nowMs = now + 20L * 60L * 1000L))

        tracker.recordSynced(hasActiveTasks = false, nowMs = now)
        assertTrue(tracker.shouldRenew(hasActiveTasks = true, nowMs = now + 1_000L))
    }

    @Test
    fun serializesStartCommandsSequentiallyAndAbortsSupersededStop() = runTest {
        val stopEntered = CompletableDeferred<Unit>()
        val stopDisconnectHold = CompletableDeferred<Unit>()
        val stopCancelled = AtomicBoolean(false)
        val stopSelfIds = mutableListOf<Int>()
        val events = mutableListOf<String>()

        val serializer = ServiceCommandSerializer(this) { cmd, isStopSuperseded ->
            when (cmd.action) {
                NodeForegroundService.ACTION_STOP -> {
                    if (isStopSuperseded(cmd.startId)) return@ServiceCommandSerializer
                    events.add("stop-begin:${cmd.startId}")
                    stopEntered.complete(Unit)
                    try {
                        stopDisconnectHold.await()
                    } catch (cancelled: CancellationException) {
                        stopCancelled.set(true)
                        throw cancelled
                    }
                    if (!isStopSuperseded(cmd.startId)) {
                        stopSelfIds.add(cmd.startId)
                        events.add("stop-self:${cmd.startId}")
                    }
                }

                NodeForegroundService.ACTION_START -> {
                    events.add("start:${cmd.startId}")
                }
            }
        }

        serializer.enqueue(NodeForegroundService.ACTION_STOP, startId = 1)
        runCurrent()
        assertTrue(stopEntered.isCompleted)

        serializer.enqueue(NodeForegroundService.ACTION_START, startId = 2)
        advanceUntilIdle()

        assertTrue(stopCancelled.get())
        assertTrue(stopSelfIds.isEmpty())
        assertEquals(listOf("stop-begin:1", "start:2"), events)
        assertFalse(serializer.hasPendingStart())
        serializer.close()
    }

    @Test
    fun skipsQueuedStopAlreadySupersededByStartAndExecutesNonSupersededStopWithStartId() = runTest {
        val pauseGate = CompletableDeferred<Unit>()
        val stopSelfIds = mutableListOf<Int>()
        val events = mutableListOf<String>()

        val serializer = ServiceCommandSerializer(this) { cmd, isStopSuperseded ->
            when (cmd.action) {
                NodeForegroundService.ACTION_PAUSE -> {
                    events.add("pause-begin:${cmd.startId}")
                    pauseGate.await()
                    events.add("pause-end:${cmd.startId}")
                }

                NodeForegroundService.ACTION_STOP -> {
                    if (isStopSuperseded(cmd.startId)) return@ServiceCommandSerializer
                    events.add("stop:${cmd.startId}")
                    stopSelfIds.add(cmd.startId)
                }

                NodeForegroundService.ACTION_START -> {
                    events.add("start:${cmd.startId}")
                }

                else -> {
                    if (isStopSuperseded(cmd.startId)) return@ServiceCommandSerializer
                    events.add("sticky-stop:${cmd.startId}")
                    stopSelfIds.add(cmd.startId)
                }
            }
        }

        serializer.enqueue(NodeForegroundService.ACTION_PAUSE, startId = 1)
        runCurrent()
        serializer.enqueue(NodeForegroundService.ACTION_STOP, startId = 2)
        serializer.enqueue(null, startId = 3)
        serializer.enqueue(NodeForegroundService.ACTION_START, startId = 4)
        assertTrue(serializer.hasPendingStart())

        pauseGate.complete(Unit)
        advanceUntilIdle()

        assertEquals(listOf("pause-begin:1", "pause-end:1", "start:4"), events)
        assertTrue(stopSelfIds.isEmpty())
        assertFalse(serializer.hasPendingStart())

        serializer.enqueue(NodeForegroundService.ACTION_STOP, startId = 5)
        advanceUntilIdle()

        assertEquals(listOf(5), stopSelfIds)
        assertEquals(listOf("pause-begin:1", "pause-end:1", "start:4", "stop:5"), events)
        serializer.close()
    }

    @Test
    fun orphanWorkReaperRunsSinglePassGatingMainLoopAndSkipsActiveTaskDirs() = runTest {
        val tempRoot = Files.createTempDirectory("sera-orphan-reap-test").toFile()
        try {
            val workDir = File(tempRoot, "work").apply { mkdirs() }
            val seraWorkDir = File(tempRoot, "sera-work").apply { mkdirs() }
            val staleWork = File(workDir, "stale_task").apply {
                mkdirs()
                File(this, "file.bin").writeText("stale")
            }
            val activeWork = File(workDir, "active_task_1").apply {
                mkdirs()
                File(this, "part.mp4").writeText("active")
            }
            val staleRunner = File(seraWorkDir, "job-stale_task").apply {
                mkdirs()
                File(this, "tmp.bin").writeText("stale")
            }
            val activeRunner = File(seraWorkDir, "job-active_task_2").apply {
                mkdirs()
                File(this, "out.mp4").writeText("active")
            }

            val reapProceed = CompletableDeferred<Unit>()
            val reapInvocations = AtomicInteger(0)
            val mainLoopEntered = AtomicBoolean(false)
            val reaper = OrphanWorkReaper()
            val dispatcher = StandardTestDispatcher(testScheduler)

            val firstDeferred = reaper.ensureStarted(
                scope = this,
                cacheRoot = tempRoot,
                activeTaskIdsProvider = { setOf("active_task_1", "active_task_2") },
                dispatcher = dispatcher,
                reapBlock = { root, activeProvider ->
                    reapInvocations.incrementAndGet()
                    SeraNodeApplication.reapOrphanedWorkDirectories(root, activeProvider)
                },
            )
            val secondDeferred = reaper.ensureStarted(
                scope = this,
                cacheRoot = tempRoot,
                activeTaskIdsProvider = { setOf("active_task_1", "active_task_2") },
                dispatcher = dispatcher,
            )
            assertSame(firstDeferred, secondDeferred)

            val mainLoopJob = launch(dispatcher) {
                reapProceed.await()
                firstDeferred.await()
                mainLoopEntered.set(true)
            }

            assertFalse(mainLoopEntered.get())
            reapProceed.complete(Unit)
            advanceUntilIdle()
            mainLoopJob.join()

            assertTrue(mainLoopEntered.get())
            assertEquals(1, reapInvocations.get())
            assertFalse(staleWork.exists())
            assertFalse(staleRunner.exists())
            assertTrue(activeWork.exists())
            assertTrue(File(activeWork, "part.mp4").isFile)
            assertTrue(activeRunner.exists())
            assertTrue(File(activeRunner, "out.mp4").isFile)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun toolSwapDrainGatePausesClaimsWaitsForActiveTasksAndResumesAfterSwap() = runTest {
        val gate = ToolSwapDrainGate()
        val listenerCalls = AtomicInteger(0)
        gate.setStateChangeListener { listenerCalls.incrementAndGet() }

        assertTrue(gate.tryBeginClaim())
        gate.promoteClaimToTask("task-1")
        assertTrue(gate.tryBeginClaim())

        val swapStarted = AtomicBoolean(false)
        val swapCompleted = AtomicBoolean(false)
        val swapJob = async {
            gate.withDrainedTasks {
                swapStarted.set(true)
                assertEquals(0, gate.activeTaskCount())
                assertFalse(gate.tryBeginClaim())
                swapCompleted.set(true)
                "swapped"
            }
        }

        runCurrent()
        assertTrue(gate.isDrainRequested())
        assertFalse(gate.tryBeginClaim())
        assertFalse(swapStarted.get())
        assertTrue(listenerCalls.get() >= 1)

        gate.endClaim()
        runCurrent()
        assertFalse(swapStarted.get())

        gate.onTaskFinished("task-1")
        assertEquals("swapped", swapJob.await())
        assertTrue(swapCompleted.get())
        assertFalse(gate.isDrainRequested())
        assertTrue(gate.tryBeginClaim())
        gate.endClaim()
    }

    @Test
    fun toolSwapDrainGateResumesClaimsOnCancellationOrSwapFailure() = runTest {
        val gate = ToolSwapDrainGate()
        gate.onTaskStarted("task-1")

        val waitingSwap = launch {
            gate.withDrainedTasks {
                throw AssertionError("Swap must not execute while task-1 is active")
            }
        }
        runCurrent()
        assertTrue(gate.isDrainRequested())
        assertFalse(gate.tryBeginClaim())

        waitingSwap.cancel()
        waitingSwap.join()
        assertFalse(gate.isDrainRequested())
        assertTrue(gate.tryBeginClaim())
        gate.endClaim()

        gate.onTaskFinished("task-1")
        var failed = false
        try {
            gate.withDrainedTasks<Unit> {
                throw IOException("swap failed")
            }
        } catch (_: IOException) {
            failed = true
        }
        assertTrue(failed)
        assertFalse(gate.isDrainRequested())
        assertTrue(gate.tryBeginClaim())
        gate.endClaim()
    }

    @Test
    fun toolSwapDrainGateTimesOutDecrementsDrainRequestsAndAbortsSwap() = runTest {
        val gate = ToolSwapDrainGate()
        gate.onTaskStarted("stuck-task")
        val swapInvoked = AtomicBoolean(false)

        var timedOut = false
        try {
            gate.withDrainedTasks(timeoutMs = 50L) {
                swapInvoked.set(true)
            }
        } catch (_: ToolSwapDrainTimeoutException) {
            timedOut = true
        }

        assertTrue(timedOut)
        assertFalse(swapInvoked.get())
        assertFalse(gate.isDrainRequested())
        assertTrue(gate.tryBeginClaim())
        gate.endClaim()
        gate.onTaskFinished("stuck-task")
    }

    @Test
    fun resumableUploadOffsetAtFileSizeFinalizesCleanlyAndIntentionalClaimCancelClassifiesCorrectly() = runTest {
        assertEquals(20L, NodeServicePolicy.resolveResumeUploadOffset(exists = true, sizeBytes = 20L, fileSize = 20L))
        assertEquals(10L, NodeServicePolicy.resolveResumeUploadOffset(exists = true, sizeBytes = 10L, fileSize = 20L))
        assertEquals(0L, NodeServicePolicy.resolveResumeUploadOffset(exists = false, sizeBytes = 20L, fileSize = 20L))
        assertEquals(0L, NodeServicePolicy.resolveResumeUploadOffset(exists = true, sizeBytes = 0L, fileSize = 20L))
        assertEquals(0L, NodeServicePolicy.resolveResumeUploadOffset(exists = true, sizeBytes = 21L, fileSize = 20L))

        assertTrue(NodeServicePolicy.isIntentionalClaimCancel(true, IOException("Canceled")))
        assertFalse(NodeServicePolicy.isIntentionalClaimCancel(false, IOException("Socket reset")))
        assertFalse(NodeServicePolicy.isIntentionalClaimCancel(true, FatalAuthException(401)))

        val server = MockWebServer()
        val tempDir = Files.createTempDirectory("sera-resume-finalize-test").toFile()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val client = SeraNodeApiClient(OkHttpClient())
            val file = File(tempDir, "clip.mp4").apply { writeBytes("0123456789abcdefghij".toByteArray()) }

            server.enqueue(MockResponse().setResponseCode(200).setBody("""{"accepted":true,"sizeBytes":20,"complete":true}"""))
            val finalized = client.uploadFile(
                baseUrl = baseUrl,
                token = "tok_123",
                taskId = "0123456789abcdef",
                file = file,
                fileName = "clip.mp4",
                mimeType = "video/mp4",
                offsetBytes = file.length(),
            )
            assertTrue(finalized.accepted)
            val finalizeReq = server.takeRequest()
            assertEquals("/internal/extraction/0123456789abcdef/file?name=clip.mp4&mime=video%2Fmp4&offset=20", finalizeReq.path)
            assertNull(finalizeReq.getHeader("Content-Range"))
            assertEquals(0L, finalizeReq.bodySize)

            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
            val intentionalFlag = AtomicBoolean(false)
            var caughtError: Throwable? = null
            try {
                client.claim(
                    baseUrl = baseUrl,
                    token = "tok_123",
                    requestPayload = ClaimRequest(
                        nodeId = "pixel-1",
                        providers = listOf("youtube"),
                        capacity = 2,
                        features = listOf("trim"),
                    ),
                    onActiveCall = { call ->
                        if (call != null) {
                            intentionalFlag.set(true)
                            call.cancel()
                        }
                    },
                )
            } catch (error: Throwable) {
                caughtError = error
            }
            assertTrue(caughtError != null)
            assertTrue(NodeServicePolicy.isIntentionalClaimCancel(intentionalFlag.getAndSet(false), caughtError!!))
        } finally {
            server.shutdown()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun taskProgressDispatcherIsNonBlockingAndSignalsUrgentPhaseChanges() = runTest {
        val firstPushEntered = CompletableDeferred<Unit>()
        val releaseFirstPush = CompletableDeferred<Unit>()
        val remoteCalls = mutableListOf<TaskProgress>()
        val localUpdates = mutableListOf<TaskProgress>()
        val backoffUntil = java.util.concurrent.atomic.AtomicLong(0L)
        var shouldReturnCancelled = false

        val dispatcher = TaskProgressDispatcher(
            scope = this,
            activeTaskCountProvider = { 1 },
            progressBackoffUntilMs = backoffUntil,
            nowMsProvider = { testScheduler.currentTime },
            onLocalUpdate = { localUpdates.add(it) },
            pushRemote = { progress ->
                remoteCalls.add(progress)
                if (remoteCalls.size == 1) {
                    firstPushEntered.complete(Unit)
                    releaseFirstPush.await()
                }
                !shouldReturnCancelled
            },
        )
        dispatcher.start()

        assertTrue(dispatcher.onProgress(TaskProgress(0.0, "Reading the link")))
        runCurrent()
        assertTrue(firstPushEntered.isCompleted)

        assertTrue(dispatcher.onProgress(TaskProgress(25.0, "Downloading")))
        assertTrue(dispatcher.onProgress(TaskProgress(65.0, "Converting")))
        assertTrue(dispatcher.onProgress(TaskProgress(85.0, "Uploading")))
        assertEquals(4, localUpdates.size)
        assertEquals("Uploading", localUpdates.last().step)

        releaseFirstPush.complete(Unit)
        runCurrent()
        assertEquals(2, remoteCalls.size)
        assertEquals("Reading the link", remoteCalls[0].step)
        assertEquals("Uploading", remoteCalls[1].step)

        shouldReturnCancelled = true
        assertTrue(dispatcher.onProgress(TaskProgress(99.0, "Finalizing")))
        runCurrent()
        assertTrue(dispatcher.isCancelledByServer())
        assertFalse(dispatcher.onProgress(TaskProgress(100.0, "Done")))
        dispatcher.stop()
    }

    @Test
    fun toolVersionCachePersistsVersionsUntilInvalidatedAndPrefersMarkerAndUpdater() = runTest {
        var now = 1_000L
        var resolveCalls = 0
        var nextVersion: String? = "7.1.0"
        val cache = ToolVersionCache(negativeTtlMs = 60_000L, nowMs = { now })

        assertEquals("7.1.0", cache.getOrResolve {
            resolveCalls += 1
            nextVersion
        })
        now += 2L * 60L * 60L * 1000L
        assertEquals("7.1.0", cache.getOrResolve {
            resolveCalls += 1
            "7.2.0"
        })
        assertEquals(1, resolveCalls)

        cache.invalidate()
        nextVersion = "7.2.0"
        assertEquals("7.2.0", cache.getOrResolve {
            resolveCalls += 1
            nextVersion
        })
        assertEquals(2, resolveCalls)

        val negativeCache = ToolVersionCache(negativeTtlMs = 60_000L, nowMs = { now })
        var negCalls = 0
        assertNull(negativeCache.getOrResolve {
            negCalls += 1
            null
        })
        now += 30_000L
        assertNull(negativeCache.getOrResolve {
            negCalls += 1
            "1.0"
        })
        assertEquals(1, negCalls)
        now += 40_000L
        assertEquals("1.0", negativeCache.getOrResolve {
            negCalls += 1
            "1.0"
        })
        assertEquals(2, negCalls)

        val tempDir = Files.createTempDirectory("sera-tools-version-test").toFile()
        try {
            val marker = File(tempDir, "yt-dlp.sera-version").apply { writeText("2026.11.01\n") }
            var subprocessCalls = 0
            val fromMarker = resolveYtdlpVersionFast(
                markerFile = marker,
                readInstalledVersion = { "2026.10.01" },
                probeViaSubprocess = {
                    subprocessCalls += 1
                    "2026.09.01"
                },
            )
            assertEquals("2026.11.01", fromMarker)
            assertEquals(0, subprocessCalls)

            marker.delete()
            val fromUpdater = resolveYtdlpVersionFast(
                markerFile = marker,
                readInstalledVersion = { "2026.10.01" },
                probeViaSubprocess = {
                    subprocessCalls += 1
                    "2026.09.01"
                },
            )
            assertEquals("2026.10.01", fromUpdater)
            assertEquals(0, subprocessCalls)

            val fromSubprocess = resolveYtdlpVersionFast(
                markerFile = marker,
                readInstalledVersion = { null },
                probeViaSubprocess = {
                    subprocessCalls += 1
                    "2026.09.01"
                },
            )
            assertEquals("2026.09.01", fromSubprocess)
            assertEquals(1, subprocessCalls)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun taskProgressDispatcherMarksCancelledByServerBeforeCallbackRuns() = runTest {
        val backoffUntil = java.util.concurrent.atomic.AtomicLong(0L)
        val callbackSawCancelled = CompletableDeferred<Boolean>()
        lateinit var dispatcher: TaskProgressDispatcher
        dispatcher = TaskProgressDispatcher(
            scope = this,
            activeTaskCountProvider = { 1 },
            progressBackoffUntilMs = backoffUntil,
            nowMsProvider = { 10_000L },
            onServerCancelled = {
                callbackSawCancelled.complete(dispatcher.isCancelledByServer())
            },
            pushRemote = { false },
        )
        dispatcher.start()
        dispatcher.onProgress(dev.sera.node.model.TaskProgress(percent = 10.0, step = "Downloading"))
        val observed = kotlinx.coroutines.withTimeout(2_000L) { callbackSawCancelled.await() }
        assertTrue(observed)
        assertTrue(dispatcher.isCancelledByServer())
        dispatcher.stop()
    }
}
