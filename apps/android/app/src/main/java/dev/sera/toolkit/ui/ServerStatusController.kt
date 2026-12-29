package dev.sera.toolkit.ui

import dev.sera.toolkit.R
import dev.sera.toolkit.data.DEFAULT_SERVER_URL
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraApiException
import dev.sera.toolkit.domain.HealthModel
import dev.sera.toolkit.domain.HealthObservation
import dev.sera.toolkit.domain.HealthState
import dev.sera.toolkit.domain.runCatchingCancellable
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.MAX_SELECTED_ITEMS
import dev.sera.toolkit.model.ServiceInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

internal class ServerStatusController(
    private val scope: CoroutineScope,
    private val preferences: MainViewModelPreferences,
    private val apiClient: SeraApiClient,
    private val resolveString: (Int, Array<out Any>) -> String,
    private val emitSnackbar: (String, Boolean) -> Unit,
    private val onMaxItemsLoaded: (Int) -> Unit,
) {
    private val _healthState = MutableStateFlow(HealthState())
    val healthState: StateFlow<HealthState> = _healthState.asStateFlow()

    private val _serviceInfo = MutableStateFlow<ServiceInfo?>(null)
    val serviceInfo: StateFlow<ServiceInfo?> = _serviceInfo.asStateFlow()

    private val _connectionTestState = MutableStateFlow<ConnectionTestState>(ConnectionTestState.Idle)
    val connectionTestState: StateFlow<ConnectionTestState> = _connectionTestState.asStateFlow()

    private var statusJob: Job? = null
    private var connectionTestJob: Job? = null

    val maxItemsPerJob: Int
        get() = _serviceInfo.value?.limits?.maxItemsPerJob?.coerceIn(1, 200) ?: MAX_SELECTED_ITEMS

    fun resetStatus() {
        _healthState.value = HealthState()
        _serviceInfo.value = null
    }

    fun refreshServerStatus(serverUrl: String? = null, manual: Boolean = false) {
        statusJob?.cancel()
        statusJob = scope.launch {
            val resolvedServerUrl = serverUrl ?: preferences.settings.first().serverUrl
            val healthDeferred = async {
                runCatchingCancellable { apiClient.fetchHealth(resolvedServerUrl) }
            }
            val infoDeferred = async {
                runCatchingCancellable { apiClient.fetchServiceInfo(resolvedServerUrl, forceRefresh = manual) }
            }
            val healthResult = healthDeferred.await()
            val infoResult = infoDeferred.await()

            _healthState.update { current ->
                healthResult.fold(
                    onSuccess = { HealthModel.nextHealth(current, HealthObservation.Ok(it)) },
                    onFailure = {
                        val next = HealthModel.nextHealth(current, HealthObservation.Failed)
                        if (manual && next.failures < HealthModel.FAILURES_BEFORE_DOWN) {
                            HealthModel.nextHealth(next, HealthObservation.Failed)
                        } else {
                            next
                        }
                    },
                )
            }
            infoResult.onSuccess { loaded ->
                _serviceInfo.value = loaded
                onMaxItemsLoaded(loaded.limits.maxItemsPerJob)
            }
            val updated = _healthState.value
            if (!manual && healthResult.isFailure && updated.failures in 1 until HealthModel.FAILURES_BEFORE_DOWN) {
                delay(3_000L)
                val retryResult = runCatchingCancellable { apiClient.fetchHealth(resolvedServerUrl) }
                _healthState.update { current ->
                    retryResult.fold(
                        onSuccess = { HealthModel.nextHealth(current, HealthObservation.Ok(it)) },
                        onFailure = { HealthModel.nextHealth(current, HealthObservation.Failed) },
                    )
                }
                if (_serviceInfo.value == null) {
                    runCatchingCancellable { apiClient.fetchServiceInfo(resolvedServerUrl) }
                        .onSuccess { loaded ->
                            _serviceInfo.value = loaded
                            onMaxItemsLoaded(loaded.limits.maxItemsPerJob)
                        }
                }
            }
        }
    }

    fun saveServerUrl(rawUrl: String) {
        connectionTestJob?.cancel()
        connectionTestJob = null
        when (val resolved = MainViewModel.resolveServerUrlInput(rawUrl)) {
            is ServerUrlResolution.BlankDefault -> {
                scope.launch {
                    preferences.resetServerUrl()
                    _connectionTestState.value = ConnectionTestState.Idle
                    emitSnackbar(resolveString(R.string.settings_reset_url, emptyArray()), false)
                }
            }
            is ServerUrlResolution.Valid -> {
                scope.launch {
                    preferences.setServerUrl(resolved.normalizedUrl)
                    _connectionTestState.value = ConnectionTestState.Idle
                    emitSnackbar(resolveString(R.string.settings_saved_url, emptyArray()), false)
                }
            }
            is ServerUrlResolution.Invalid -> {
                _connectionTestState.value = ConnectionTestState.Failure(resolved.error)
            }
        }
    }

    fun resetServerUrl() {
        connectionTestJob?.cancel()
        connectionTestJob = null
        scope.launch {
            preferences.resetServerUrl()
            _connectionTestState.value = ConnectionTestState.Idle
            emitSnackbar(resolveString(R.string.settings_reset_url, emptyArray()), false)
        }
    }

    fun testConnection(rawUrl: String) {
        connectionTestJob?.cancel()
        connectionTestJob = null
        val target = when (val resolved = MainViewModel.resolveServerUrlInput(rawUrl)) {
            is ServerUrlResolution.BlankDefault -> DEFAULT_SERVER_URL
            is ServerUrlResolution.Valid -> resolved.normalizedUrl
            is ServerUrlResolution.Invalid -> {
                _connectionTestState.value = ConnectionTestState.Failure(resolved.error)
                return
            }
        }
        connectionTestJob = scope.launch {
            _connectionTestState.value = ConnectionTestState.Testing
            try {
                val (health, info) = coroutineScope {
                    val healthDeferred = async { apiClient.fetchHealth(target) }
                    val infoDeferred = async { apiClient.fetchServiceInfo(target, forceRefresh = true) }
                    healthDeferred.await() to infoDeferred.await()
                }
                _connectionTestState.value = ConnectionTestState.Success(health, info)
            } catch (e: CancellationException) {
                throw e
            } catch (e: SeraApiException) {
                _connectionTestState.value = ConnectionTestState.Failure(e.apiError)
            } catch (_: Exception) {
                _connectionTestState.value = ConnectionTestState.Failure(
                    JobError(
                        code = ErrorCodes.NETWORK_ERROR,
                        message = "Could not connect to server.",
                        hint = "Check the URL and try again.",
                        retryable = true,
                    ),
                )
            }
        }
    }
}
