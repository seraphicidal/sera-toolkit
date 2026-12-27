package dev.sera.node.data

import dev.sera.node.model.ClaimRequest
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.TaskActivityEntry
import dev.sera.node.model.TaskRequester
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

class TaskActivityStoreAndClientTest {
    private lateinit var tempDir: File
    private lateinit var server: MockWebServer
    private lateinit var client: SeraNodeApiClient
    private lateinit var baseUrl: String

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("sera-activity-test").toFile()
        server = MockWebServer()
        server.start()
        baseUrl = server.url("/").toString().trimEnd('/')
        client = SeraNodeApiClient(OkHttpClient())
    }

    @After
    fun tearDown() {
        server.shutdown()
        tempDir.deleteRecursively()
    }

    @Test
    fun recordsMergesPersistsAndLabelsActivityEntries() {
        val store = TaskActivityStore(storageDir = tempDir, maxEntries = 5, persistAsync = false)
        val task = RemoteTask(
            id = "task1234567890abcdef",
            kind = "job",
            url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            providerId = "youtube",
            activityId = "job_shared_1",
            requester = TaskRequester(
                ip = "8.8.8.8",
                place = "Slovakia",
                countryCode = "SK",
            ),
            createdAt = 1_000L,
        )

        store.recordLocalStarted(task, nodeId = "phone-node", nowMs = 1_050L)
        assertEquals(1, store.entries.value.size)
        assertEquals(TaskActivityStore.STATUS_RUNNING, store.entries.value.first().status)
        assertEquals("job_shared_1", store.entries.value.first().id)

        store.recordLocalFinished(
            task = task,
            nodeId = "phone-node",
            status = TaskActivityStore.STATUS_SUCCEEDED,
            durationMs = 1_200L,
            nowMs = 2_250L,
        )

        store.mergeRemoteEntries(
            listOf(
                TaskActivityEntry(
                    id = "job_shared_1",
                    kind = "job",
                    status = TaskActivityStore.STATUS_RUNNING,
                    provider = "youtube",
                    targetHost = "www.youtube.com",
                    ip = "8.8.8.8",
                    place = "Bratislava, Slovakia",
                    countryCode = "SK",
                    handledBy = "phone-node",
                    createdAt = 950L,
                    updatedAt = 2_300L,
                ),
                TaskActivityEntry(
                    id = "req_failed_2",
                    kind = "resolve",
                    status = TaskActivityStore.STATUS_FAILED,
                    provider = "instagram",
                    targetHost = "www.instagram.com",
                    ip = "1.1.1.1",
                    place = "Vienna, Austria",
                    countryCode = "AT",
                    handledBy = "pc-node",
                    errorCode = "SOURCE_BLOCKED",
                    errorMessage = "Login required",
                    durationMs = 450L,
                    createdAt = 3_000L,
                    updatedAt = 3_450L,
                ),
            ),
        )

        assertEquals(2, store.entries.value.size)
        assertEquals("req_failed_2", store.entries.value[0].id)
        val mergedJob = store.entries.value[1]
        assertEquals("job_shared_1", mergedJob.id)
        assertEquals(TaskActivityStore.STATUS_SUCCEEDED, mergedJob.status)
        assertEquals("Bratislava, Slovakia", mergedJob.place)
        assertEquals("SK", mergedJob.countryCode)

        store.setIpLabel("8.8.8.8", "Alex")
        assertEquals("Alex", store.ipLabels.value["8.8.8.8"])

        val reloaded = TaskActivityStore(storageDir = tempDir, maxEntries = 5, persistAsync = false)
        assertEquals(2, reloaded.entries.value.size)
        assertEquals("Alex", reloaded.ipLabels.value["8.8.8.8"])

        val summary = TaskActivityStore.formatOriginSummary(
            ip = "8.8.8.8",
            place = "Bratislava, Slovakia",
            countryCode = "SK",
            ipLabels = reloaded.ipLabels.value,
        )
        assertTrue(summary!!.contains("Alex"))
        assertTrue(summary.contains("Bratislava, Slovakia"))
        assertTrue(summary.contains("8.8.8.8"))

        val exported = TaskActivityStore.exportText(reloaded.entries.value, reloaded.ipLabels.value)
        assertTrue(exported.contains("SOURCE_BLOCKED"))
        assertTrue(exported.contains("Vienna, Austria"))
        assertTrue(exported.contains("Alex"))

        reloaded.setIpLabel("8.8.8.8", "")
        assertNull(reloaded.ipLabels.value["8.8.8.8"])

        reloaded.clearAll()
        assertTrue(reloaded.entries.value.isEmpty())
    }

    @Test
    fun apiClientDecodesRequesterOnClaimAndFetchesAndClearsActivity() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "id": "abcdef1234567890abcdef1234567890",
                      "kind": "resolve",
                      "url": "https://www.youtube.com/watch?v=test",
                      "providerId": "youtube",
                      "activityId": "req_abc123",
                      "requester": {
                        "ip": "8.8.8.8",
                        "place": "Bratislava, Slovakia",
                        "countryCode": "SK"
                      },
                      "createdAt": 1700000000000
                    }
                    """.trimIndent(),
                ),
        )

        val claimOutcome = client.claim(
            baseUrl = baseUrl,
            token = "tok_secret",
            requestPayload = ClaimRequest(
                nodeId = "phone-node",
                providers = listOf("youtube"),
                capacity = 2,
                features = listOf("trim"),
            ),
        )
        assertTrue(claimOutcome is ClaimOutcome.Task)
        val task = (claimOutcome as ClaimOutcome.Task).task
        assertEquals("req_abc123", task.activityId)
        assertEquals("8.8.8.8", task.requester?.ip)
        assertEquals("Bratislava, Slovakia", task.requester?.place)
        assertEquals("SK", task.requester?.countryCode)
        server.takeRequest()

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "entries": [
                        {
                          "id": "req_1",
                          "kind": "resolve",
                          "status": "succeeded",
                          "provider": "youtube",
                          "targetHost": "www.youtube.com",
                          "ip": "1.1.1.1",
                          "place": "Vienna, Austria",
                          "countryCode": "AT",
                          "handledBy": "pc-node",
                          "durationMs": 320,
                          "createdAt": 1700000001000,
                          "updatedAt": 1700000001320
                        }
                      ]
                    }
                    """.trimIndent(),
                ),
        )

        val entries = client.fetchActivity(baseUrl, "tok_secret", limit = 50)
        assertEquals(1, entries.size)
        assertEquals("Vienna, Austria", entries.first().place)
        val fetchReq = server.takeRequest()
        assertEquals("/internal/extraction/activity?limit=50", fetchReq.path)
        assertEquals("Bearer tok_secret", fetchReq.getHeader("Authorization"))

        server.enqueue(MockResponse().setResponseCode(404))
        var sawUnavailable = false
        try {
            client.fetchActivity(baseUrl, "tok_secret")
        } catch (_: ActivityEndpointUnavailableException) {
            sawUnavailable = true
        }
        assertTrue(sawUnavailable)
        server.takeRequest()

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"cleared":true}"""))
        assertTrue(client.clearServerActivity(baseUrl, "tok_secret"))
        val deleteReq = server.takeRequest()
        assertEquals("DELETE", deleteReq.method)
        assertEquals("/internal/extraction/activity", deleteReq.path)

        server.enqueue(MockResponse().setResponseCode(404))
        assertFalse(client.clearServerActivity(baseUrl, "tok_secret"))
    }

    @Test
    fun asyncLoadMergesDiskAndInMemoryUpdatesAndCoalescesWrites() = kotlinx.coroutines.runBlocking {
        val seed = TaskActivityStore(storageDir = tempDir, maxEntries = 10, persistAsync = false)
        seed.mergeRemoteEntries(
            listOf(
                TaskActivityEntry(
                    id = "disk_1",
                    kind = "resolve",
                    status = TaskActivityStore.STATUS_SUCCEEDED,
                    provider = "youtube",
                    ip = "9.9.9.9",
                    createdAt = 1_000L,
                    updatedAt = 1_100L,
                ),
            ),
        )
        seed.setIpLabel("9.9.9.9", "Office")

        val asyncStore = TaskActivityStore(storageDir = tempDir, maxEntries = 10, persistAsync = true)
        asyncStore.mergeRemoteEntries(
            listOf(
                TaskActivityEntry(
                    id = "mem_2",
                    kind = "job",
                    status = TaskActivityStore.STATUS_RUNNING,
                    provider = "twitter",
                    ip = "4.4.4.4",
                    createdAt = 2_000L,
                    updatedAt = 2_100L,
                ),
            ),
        )
        asyncStore.setIpLabel("4.4.4.4", "Home")

        var merged = false
        repeat(60) {
            if (
                asyncStore.entries.value.map { it.id }.toSet() == setOf("disk_1", "mem_2") &&
                asyncStore.ipLabels.value["9.9.9.9"] == "Office" &&
                asyncStore.ipLabels.value["4.4.4.4"] == "Home"
            ) {
                merged = true
                return@repeat
            }
            kotlinx.coroutines.delay(25L)
        }
        assertTrue(merged)

        var persisted = false
        repeat(60) {
            val reloaded = TaskActivityStore(storageDir = tempDir, maxEntries = 10, persistAsync = false)
            if (
                reloaded.entries.value.map { it.id }.toSet() == setOf("disk_1", "mem_2") &&
                reloaded.ipLabels.value["9.9.9.9"] == "Office" &&
                reloaded.ipLabels.value["4.4.4.4"] == "Home"
            ) {
                persisted = true
                return@repeat
            }
            kotlinx.coroutines.delay(25L)
        }
        assertTrue(persisted)
    }
}
