package dev.sera.toolkit

import android.app.Application
import android.graphics.Bitmap
import coil.ImageLoader
import coil.ImageLoaderFactory
import coil.disk.DiskCache
import coil.memory.MemoryCache
import dev.sera.toolkit.data.AppSelfUpdater
import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.data.GitHubUpdateChecker
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraPreferences
import dev.sera.toolkit.worker.DownloadCoordinator
import okhttp3.Dispatcher
import java.io.File

class SeraApplication : Application(), ImageLoaderFactory {
    val preferences: SeraPreferences by lazy { SeraPreferences(this) }
    val apiClient: SeraApiClient by lazy {
        SeraApiClient(
            httpClientProvider = {
                SeraApiClient.defaultHttpClient(File(cacheDir, "http_cache"))
            },
        )
    }
    val downloadManager: DeviceDownloadManager by lazy { DeviceDownloadManager(this, apiClient.httpClient) }
    val downloadCoordinator: DownloadCoordinator by lazy { DownloadCoordinator(this, preferences, apiClient) }
    val updateChecker: GitHubUpdateChecker by lazy {
        val githubClient = apiClient.httpClient.newBuilder()
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
        GitHubUpdateChecker(githubClient)
    }
    val appSelfUpdater: AppSelfUpdater by lazy {
        AppSelfUpdater(apiClient.httpClient)
    }

    override fun newImageLoader(): ImageLoader {
        return ImageLoader.Builder(this)
            .okHttpClient {
                apiClient.httpClient.newBuilder()
                    .cache(null)
                    .dispatcher(
                        Dispatcher().apply {
                            maxRequests = 16
                            maxRequestsPerHost = 4
                        },
                    )
                    .build()
            }
            .bitmapConfig(Bitmap.Config.RGB_565)
            .memoryCache {
                MemoryCache.Builder(this)
                    .maxSizePercent(0.20)
                    .build()
            }
            .diskCache {
                DiskCache.Builder()
                    .directory(File(cacheDir, "image_cache"))
                    .maxSizeBytes(IMAGE_CACHE_MAX_BYTES)
                    .build()
            }
            .crossfade(true)
            .build()
    }

    companion object {
        private const val IMAGE_CACHE_MAX_BYTES = 50L * 1024L * 1024L
    }
}
