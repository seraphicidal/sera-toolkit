package dev.sera.node.extractor

inline fun <T> runCatchingCancellable(block: () -> T): Result<T> =
    dev.sera.shared.runCatchingCancellable(block)
