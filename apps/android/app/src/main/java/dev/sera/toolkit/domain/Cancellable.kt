package dev.sera.toolkit.domain

inline fun <R> runCatchingCancellable(block: () -> R): Result<R> =
    dev.sera.shared.runCatchingCancellable(block)
