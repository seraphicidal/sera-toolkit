package dev.sera.toolkit

import android.app.Application
import coil.ImageLoader
import coil.ImageLoaderFactory
import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.data.GitHubUpdateChecker
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraPreferences
import dev.sera.toolkit.worker.DownloadCoordinator

class SeraApplication : Application(), ImageLoaderFactory {
    val preferences: SeraPreferences by lazy { SeraPreferences(this) }
    val apiClient: SeraApiClient by lazy { SeraApiClient() }
    val downloadManager: DeviceDownloadManager by lazy { DeviceDownloadManager(this, apiClient.httpClient) }
    val downloadCoordinator: DownloadCoordinator by lazy { DownloadCoordinator(this, preferences, apiClient) }
    val updateChecker: GitHubUpdateChecker by lazy { GitHubUpdateChecker(apiClient.httpClient) }

    override fun newImageLoader(): ImageLoader {
        return ImageLoader.Builder(this)
            .okHttpClient(apiClient.httpClient)
            .crossfade(true)
            .build()
    }
}
