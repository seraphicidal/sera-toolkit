package dev.sera.toolkit.data

import dev.sera.shared.awaitResponse as sharedAwaitResponse
import dev.sera.shared.withCallCancellation as sharedWithCallCancellation
import okhttp3.Call
import okhttp3.Response

internal suspend fun Call.awaitResponse(): Response = sharedAwaitResponse()

internal suspend inline fun <T> withCallCancellation(
    call: Call,
    block: () -> T,
): T = sharedWithCallCancellation(call, block)
