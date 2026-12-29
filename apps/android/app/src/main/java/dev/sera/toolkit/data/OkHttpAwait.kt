package dev.sera.toolkit.data

import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Response
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal suspend fun Call.awaitResponse(): Response {
    return suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (cont.isActive) {
                        cont.resumeWithException(e)
                    }
                }

                override fun onResponse(call: Call, response: Response) {
                    if (cont.isActive) {
                        cont.resume(response) { _, value, _ ->
                            value.close()
                        }
                    } else {
                        response.close()
                    }
                }
            },
        )
    }
}

internal suspend inline fun <T> withCallCancellation(
    call: Call,
    block: () -> T,
): T {
    val cancelHook = Job(currentCoroutineContext()[Job])
    val handle = cancelHook.invokeOnCompletion { cause ->
        if (cause != null) {
            call.cancel()
        }
    }
    return try {
        block()
    } finally {
        handle.dispose()
        cancelHook.complete()
    }
}
