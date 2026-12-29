package dev.sera.node.data

import dev.sera.node.model.RemoteTask
import dev.sera.node.model.isValidTaskId
import dev.sera.shared.awaitResponse
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Response
import java.io.IOException

class FatalAuthException(val statusCode: Int) :
    IOException("Extraction node authentication rejected ($statusCode)")

class ApiStatusException(
    val statusCode: Int,
    val bodyText: String,
    val retryAfterSeconds: Long? = null,
) : IOException("API returned HTTP $statusCode${if (bodyText.isNotBlank()) ": $bodyText" else ""}")

class TaskCancelledException : IOException("Task cancelled by server")

class NonRetryableUploadException(val statusCode: Int, message: String) : IOException(message)

class UploadOffsetMismatchException(val receivedBytes: Long) :
    IOException("Upload offset exceeded server received bytes ($receivedBytes)")

class ActivityEndpointUnavailableException :
    IOException("Server does not expose /internal/extraction/activity yet")

sealed interface ClaimOutcome {
    data class Task(val task: RemoteTask, val manifestHash: String?) : ClaimOutcome
    data class NoTask(val elapsedMs: Long, val manifestHash: String?) : ClaimOutcome
}

sealed interface ConnectionTestResult {
    data class Success(
        val latencyMs: Long,
        val message: String,
        val manifestHash: String? = null,
    ) : ConnectionTestResult

    data class AuthRejected(
        val statusCode: Int,
        val message: String,
    ) : ConnectionTestResult

    data class Failure(
        val message: String,
    ) : ConnectionTestResult
}

internal suspend inline fun <T> executeOkHttpCall(
    call: Call,
    crossinline block: suspend (Response) -> T,
): T = withContext(Dispatchers.IO) {
    val cancelHandle = coroutineContext[Job]?.invokeOnCompletion { cause ->
        if (cause != null) {
            call.cancel()
        }
    }
    try {
        call.awaitResponse().use { res ->
            block(res)
        }
    } finally {
        cancelHandle?.dispose()
    }
}

internal fun requireValidNodeTaskId(taskId: String): String {
    val cleaned = taskId.trim()
    if (!isValidTaskId(cleaned)) {
        throw IllegalArgumentException("Invalid task id")
    }
    return cleaned
}

internal fun formatBearerHeader(token: String): String {
    val trimmed = token.trim()
    if (trimmed.isEmpty() || trimmed.any { it.code < 0x21 || it.code > 0x7E }) {
        throw IllegalArgumentException("Invalid authorization token")
    }
    return "Bearer $trimmed"
}
