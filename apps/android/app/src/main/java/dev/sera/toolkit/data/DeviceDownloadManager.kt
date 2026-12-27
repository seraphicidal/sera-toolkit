package dev.sera.toolkit.data

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import dev.sera.toolkit.MainActivity
import dev.sera.toolkit.R
import dev.sera.toolkit.worker.DownloadActionReceiver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.util.concurrent.TimeUnit

data class SavedDownloadFile(
    val uri: Uri,
    val filename: String,
    val mimeType: String,
    val sizeBytes: Long,
    val savedToPublicDownloads: Boolean,
)

class DeviceDownloadManager(
    private val context: Context,
    httpClient: OkHttpClient = SeraApiClient.defaultHttpClient(),
) {
    private val connectivityManager: ConnectivityManager? =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val transferClient = httpClient.newBuilder()
        .dispatcher(
            Dispatcher().apply {
                maxRequests = 32
                maxRequestsPerHost = 12
            },
        )
        .readTimeout(10, TimeUnit.MINUTES)
        .build()

    private val parallelRangeClient = httpClient.newBuilder()
        .protocols(listOf(Protocol.HTTP_1_1))
        .dispatcher(
            Dispatcher().apply {
                maxRequests = 32
                maxRequestsPerHost = 12
            },
        )
        .connectionPool(ConnectionPool(16, 5, TimeUnit.MINUTES))
        .readTimeout(10, TimeUnit.MINUTES)
        .build()

    private val resumableDownloader = ResumableDownloader(
        httpClient = transferClient,
        parallelHttpClient = parallelRangeClient,
    )

    init {
        ensureNotificationChannels()
    }

    private fun resolveParallelConnections(expectedSizeBytes: Long?): Int {
        val size = expectedSizeBytes ?: return 1
        if (size < ResumableDownloader.DEFAULT_PARALLEL_MIN_SIZE_BYTES) return 1
        val isMetered = connectivityManager?.isActiveNetworkMetered == true
        return if (size >= ResumableDownloader.DEFAULT_PARALLEL_FOUR_WAY_MIN_SIZE_BYTES && !isMetered) {
            4
        } else {
            2
        }
    }

    suspend fun downloadAndSave(
        baseUrl: String,
        downloadPath: String,
        filename: String,
        mimeType: String,
        expectedSizeBytes: Long? = null,
        onProgress: suspend (TransferProgress) -> Unit = {},
    ): SavedDownloadFile {
        val resolvedUrl = SeraApiClient.resolveApiPath(baseUrl, downloadPath)
            ?: throw IllegalArgumentException("Unsafe download path.")
        val cleanName = sanitizeFilename(filename)
        val effectiveMime = safeViewMimeType(mimeType)

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveViaMediaStore(
                resolvedUrl = resolvedUrl,
                filename = cleanName,
                mimeType = effectiveMime,
                expectedSizeBytes = expectedSizeBytes,
                onProgress = onProgress,
            )
        } else {
            saveViaLegacyStorage(
                resolvedUrl = resolvedUrl,
                filename = cleanName,
                mimeType = effectiveMime,
                expectedSizeBytes = expectedSizeBytes,
                onProgress = onProgress,
            )
        }
    }

    suspend fun cleanupOrphanedPendingMediaStoreDownloads(
        canContinue: () -> Boolean = { true },
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        if (!canContinue()) return
        withContext(Dispatchers.IO) {
            currentCoroutineContext().ensureActive()
            if (!canContinue()) return@withContext
            val cutoffSeconds = (System.currentTimeMillis() / 1_000L) - ORPHAN_PENDING_AGE_SECONDS
            val resolver = context.contentResolver
            val pendingUri = MediaStore.setIncludePending(MediaStore.Downloads.EXTERNAL_CONTENT_URI)
            val relativeDir = "${Environment.DIRECTORY_DOWNLOADS}/SERA"
            val projection = arrayOf(MediaStore.Downloads._ID)
            val selection = "${MediaStore.Downloads.IS_PENDING} = 1 AND " +
                "${MediaStore.MediaColumns.OWNER_PACKAGE_NAME} = ? AND " +
                "(${MediaStore.Downloads.RELATIVE_PATH} = ? OR ${MediaStore.Downloads.RELATIVE_PATH} = ?) AND " +
                "${MediaStore.Downloads.DATE_MODIFIED} < ?"
            val selectionArgs = arrayOf(
                context.packageName,
                relativeDir,
                "$relativeDir/",
                cutoffSeconds.toString(),
            )
            val idsToDelete = mutableListOf<Long>()
            try {
                resolver.query(pendingUri, projection, selection, selectionArgs, null)?.use { cursor ->
                    val idColumn = cursor.getColumnIndex(MediaStore.Downloads._ID)
                    if (idColumn >= 0) {
                        while (cursor.moveToNext()) {
                            currentCoroutineContext().ensureActive()
                            if (!canContinue()) return@withContext
                            idsToDelete.add(cursor.getLong(idColumn))
                        }
                    }
                }
                for (id in idsToDelete) {
                    currentCoroutineContext().ensureActive()
                    if (!canContinue()) return@withContext
                    val itemUri = ContentUris.withAppendedId(MediaStore.Downloads.EXTERNAL_CONTENT_URI, id)
                    runCatching { resolver.delete(itemUri, null, null) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private suspend fun saveViaMediaStore(
        resolvedUrl: String,
        filename: String,
        mimeType: String,
        expectedSizeBytes: Long?,
        onProgress: suspend (TransferProgress) -> Unit,
    ): SavedDownloadFile {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, filename)
            if (mimeType != "application/octet-stream") {
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
            }
            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/SERA")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val itemUri = withContext(Dispatchers.IO) {
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        } ?: throw IllegalStateException("Could not create MediaStore entry.")

        try {
            val writtenBytes = withContext(Dispatchers.IO) {
                val rwPfd = runCatching { resolver.openFileDescriptor(itemUri, "rw") }.getOrNull()
                val pfd = rwPfd
                    ?: resolver.openFileDescriptor(itemUri, "w")
                    ?: throw IllegalStateException("Could not open MediaStore file descriptor.")
                val canSeekWrite = rwPfd != null
                pfd.use { descriptor ->
                    FileOutputStream(descriptor.fileDescriptor).use { fos ->
                        val sink = FileChannelSink(fos.channel, supportsPositionalWrite = canSeekWrite)
                        val connections = if (canSeekWrite) resolveParallelConnections(expectedSizeBytes) else 1
                        val written = resumableDownloader.downloadToSink(
                            url = resolvedUrl,
                            sink = sink,
                            expectedSizeBytes = expectedSizeBytes,
                            parallelConnections = connections,
                            onProgress = onProgress,
                        )
                        fos.flush()
                        written
                    }
                }
            }

            val actualFilename = withContext(Dispatchers.IO) {
                val finalizeValues = ContentValues().apply {
                    put(MediaStore.Downloads.IS_PENDING, 0)
                }
                resolver.update(itemUri, finalizeValues, null, null)
                runCatching {
                    resolver.query(
                        itemUri,
                        arrayOf(MediaStore.Downloads.DISPLAY_NAME),
                        null,
                        null,
                        null,
                    )?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val col = cursor.getColumnIndex(MediaStore.Downloads.DISPLAY_NAME)
                            if (col >= 0) cursor.getString(col)?.takeIf { it.isNotBlank() } else null
                        } else {
                            null
                        }
                    }
                }.getOrNull() ?: filename
            }
            return SavedDownloadFile(
                uri = itemUri,
                filename = actualFilename,
                mimeType = mimeType,
                sizeBytes = writtenBytes,
                savedToPublicDownloads = true,
            )
        } catch (t: Throwable) {
            withContext(NonCancellable + Dispatchers.IO) {
                runCatching { resolver.delete(itemUri, null, null) }
            }
            throw t
        }
    }

    private suspend fun saveViaLegacyStorage(
        resolvedUrl: String,
        filename: String,
        mimeType: String,
        expectedSizeBytes: Long?,
        onProgress: suspend (TransferProgress) -> Unit,
    ): SavedDownloadFile {
        val (targetDir, isPublic) = withContext(Dispatchers.IO) {
            val canWritePublic = hasLegacyStoragePermission(context)
            if (canWritePublic) {
                @Suppress("DEPRECATION")
                val publicDownloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                val seraPublic = File(publicDownloads, "SERA")
                if (seraPublic.exists() || seraPublic.mkdirs()) {
                    seraPublic to true
                } else {
                    File(context.filesDir, "SERA").apply { mkdirs() } to false
                }
            } else {
                File(context.filesDir, "SERA").apply { mkdirs() } to false
            }
        }
        val destFile = withContext(Dispatchers.IO) { uniqueFile(targetDir, filename) }
        var raf: RandomAccessFile? = null
        try {
            val writtenBytes = withContext(Dispatchers.IO) {
                val file = RandomAccessFile(destFile, "rw")
                raf = file
                file.setLength(0L)
                val sink = FileChannelSink(file.channel, supportsPositionalWrite = true)
                val written = resumableDownloader.downloadToSink(
                    url = resolvedUrl,
                    sink = sink,
                    expectedSizeBytes = expectedSizeBytes,
                    parallelConnections = resolveParallelConnections(expectedSizeBytes),
                    onProgress = onProgress,
                )
                file.close()
                raf = null
                written
            }
            MediaScannerConnection.scanFile(
                context,
                arrayOf(destFile.absolutePath),
                arrayOf(mimeType),
                null,
            )
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", destFile)
            return SavedDownloadFile(
                uri = uri,
                filename = destFile.name,
                mimeType = mimeType,
                sizeBytes = writtenBytes,
                savedToPublicDownloads = isPublic,
            )
        } catch (t: Throwable) {
            withContext(NonCancellable + Dispatchers.IO) {
                runCatching { raf?.close() }
                runCatching { if (destFile.exists()) destFile.delete() }
            }
            throw t
        }
    }

    fun buildProgressNotification(
        taskId: String,
        title: String,
        statusText: String,
        percent: Int,
        indeterminate: Boolean,
    ): Notification {
        val openDownloadsIntent = Intent(context, MainActivity::class.java).apply {
            putExtra(MainActivity.EXTRA_INITIAL_TAB, MainActivity.TAB_DOWNLOADS)
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val contentPending = PendingIntent.getActivity(
            context,
            PROGRESS_NOTIFICATION_ID,
            openDownloadsIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val cancelIntent = Intent(context, DownloadActionReceiver::class.java).apply {
            action = DownloadActionReceiver.ACTION_CANCEL_DOWNLOAD
            putExtra(DownloadActionReceiver.EXTRA_TASK_ID, taskId)
        }
        val cancelPending = PendingIntent.getBroadcast(
            context,
            taskId.hashCode(),
            cancelIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(context, PROGRESS_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title.ifBlank { context.getString(R.string.app_name) })
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setProgress(100, percent.coerceIn(0, 100), indeterminate)
            .setContentIntent(contentPending)
            .addAction(
                android.R.drawable.ic_menu_close_clear_cancel,
                context.getString(R.string.action_cancel),
                cancelPending,
            )
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    fun postProgressNotification(
        taskId: String,
        title: String,
        statusText: String,
        percent: Int,
        indeterminate: Boolean,
    ) {
        if (!canPostNotifications(context)) return
        val notification = buildProgressNotification(
            taskId = taskId,
            title = title,
            statusText = statusText,
            percent = percent,
            indeterminate = indeterminate,
        )
        try {
            NotificationManagerCompat.from(context).notify(PROGRESS_NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
            Unit
        }
    }

    fun postCompletionNotification(
        taskId: String,
        title: String,
        fileCount: Int,
        uri: Uri,
        mimeType: String,
    ) {
        if (!canPostNotifications(context)) return
        val notifId = completionNotificationId(taskId)
        val safeMime = safeViewMimeType(mimeType)
        val openIntent = buildOpenIntent(context, uri, safeMime)
        val shareIntent = buildShareIntent(context, uri, safeMime)

        val openPending = PendingIntent.getActivity(
            context,
            notifId * 2,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val sharePending = PendingIntent.getActivity(
            context,
            notifId * 2 + 1,
            shareIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val message = if (fileCount > 1) {
            context.getString(R.string.notification_saved_multiple, fileCount)
        } else {
            context.getString(R.string.notification_saved_single)
        }

        val notification = NotificationCompat.Builder(context, COMPLETE_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(message)
            .setAutoCancel(true)
            .setContentIntent(openPending)
            .addAction(
                android.R.drawable.ic_menu_view,
                context.getString(R.string.action_open),
                openPending,
            )
            .addAction(
                android.R.drawable.ic_menu_share,
                context.getString(R.string.action_share),
                sharePending,
            )
            .build()
        try {
            NotificationManagerCompat.from(context).notify(notifId, notification)
        } catch (_: SecurityException) {
            Unit
        }
    }

    fun postFailureNotification(
        taskId: String,
        title: String,
        message: String,
        hint: String?,
    ) {
        if (!canPostNotifications(context)) return
        val notifId = completionNotificationId(taskId)
        val openDownloadsIntent = Intent(context, MainActivity::class.java).apply {
            putExtra(MainActivity.EXTRA_INITIAL_TAB, MainActivity.TAB_DOWNLOADS)
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val contentPending = PendingIntent.getActivity(
            context,
            -notifId,
            openDownloadsIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val fullText = if (!hint.isNullOrBlank()) "$message\n$hint" else message
        val notification = NotificationCompat.Builder(context, COMPLETE_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle(title.ifBlank { context.getString(R.string.download_failed_title) })
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(fullText))
            .setAutoCancel(true)
            .setContentIntent(contentPending)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(notifId, notification)
        } catch (_: SecurityException) {
            Unit
        }
    }

    private fun completionNotificationId(taskId: String): Int {
        return 10_000 + ((taskId.hashCode() and 0x7FFFFFFF) % 50_000)
    }

    private fun uniqueFile(dir: File, filename: String): File {
        var candidate = File(dir, filename)
        if (!candidate.exists()) return candidate
        val dot = filename.lastIndexOf('.')
        val stem = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        var counter = 1
        while (candidate.exists() && counter < 1000) {
            candidate = File(dir, "$stem ($counter)$ext")
            counter++
        }
        if (candidate.exists()) {
            candidate = File(dir, "$stem (${System.currentTimeMillis()})$ext")
        }
        return candidate
    }

    private fun ensureNotificationChannels() {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val progressChannel = NotificationChannel(
            PROGRESS_CHANNEL_ID,
            context.getString(R.string.notification_channel_progress),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = context.getString(R.string.notification_channel_progress_desc)
            setShowBadge(false)
        }
        val completeChannel = NotificationChannel(
            COMPLETE_CHANNEL_ID,
            context.getString(R.string.notification_channel_complete),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = context.getString(R.string.notification_channel_complete_desc)
        }
        manager.createNotificationChannel(progressChannel)
        manager.createNotificationChannel(completeChannel)
    }

    companion object {
        const val PROGRESS_NOTIFICATION_ID = 4_001
        private const val PROGRESS_CHANNEL_ID = "sera_downloads_progress"
        private const val COMPLETE_CHANNEL_ID = "sera_downloads_complete"
        private const val ORPHAN_PENDING_AGE_SECONDS = 300L

        fun canPostNotifications(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                true
            }
        }

        fun needsLegacyStoragePermission(context: Context): Boolean {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                !hasLegacyStoragePermission(context)
        }

        fun hasLegacyStoragePermission(context: Context): Boolean {
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ||
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.WRITE_EXTERNAL_STORAGE,
                ) == PackageManager.PERMISSION_GRANTED
        }

        private const val MAX_FILENAME_UTF8_BYTES = 220
        private const val MAX_EXTENSION_UTF8_BYTES = 32
        private val DECEPTIVE_OR_DEL_CHARS = Regex("[\\u007F\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]")
        private val INVALID_FILENAME_CHARS = Regex("[\\\\/:*?\"<>|\\u0000-\\u001F]")

        private fun utf8ByteLength(text: String): Int = text.toByteArray(Charsets.UTF_8).size

        private fun truncateUtf8ByCodePoints(text: String, maxBytes: Int): String {
            if (maxBytes <= 0 || text.isEmpty()) return ""
            var usedBytes = 0
            var index = 0
            while (index < text.length) {
                val cp = text.codePointAt(index)
                val charCount = Character.charCount(cp)
                val cpBytes = when {
                    cp <= 0x7F -> 1
                    cp <= 0x7FF -> 2
                    cp <= 0xFFFF -> 3
                    else -> 4
                }
                if (usedBytes + cpBytes > maxBytes) {
                    break
                }
                usedBytes += cpBytes
                index += charCount
            }
            return text.substring(0, index)
        }

        fun sanitizeFilename(raw: String): String {
            val cleaned = raw
                .replace(DECEPTIVE_OR_DEL_CHARS, "")
                .trim()
                .replace(INVALID_FILENAME_CHARS, "_")
                .trimStart('.')
                .trimEnd('.', ' ')
            if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
                return "sera-download"
            }
            if (utf8ByteLength(cleaned) <= MAX_FILENAME_UTF8_BYTES) return cleaned
            val dot = cleaned.lastIndexOf('.')
            if (dot in 1 until cleaned.length - 1) {
                val rawExt = cleaned.substring(dot)
                val ext = truncateUtf8ByCodePoints(rawExt, MAX_EXTENSION_UTF8_BYTES).trimEnd('.', ' ')
                if (ext.length > 1 && ext.startsWith('.')) {
                    val extBytes = utf8ByteLength(ext)
                    val stemBudget = (MAX_FILENAME_UTF8_BYTES - extBytes).coerceAtLeast(0)
                    val stem = truncateUtf8ByCodePoints(cleaned.substring(0, dot), stemBudget)
                        .trimEnd('.', ' ')
                    return if (stem.isNotEmpty()) {
                        "$stem$ext"
                    } else {
                        "sera-download$ext"
                    }
                }
            }
            return truncateUtf8ByCodePoints(cleaned, MAX_FILENAME_UTF8_BYTES)
                .trimEnd('.', ' ')
                .ifEmpty { "sera-download" }
        }

        fun safeViewMimeType(rawMime: String?): String {
            val normalized = rawMime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
            return when {
                normalized == "image/jpg" -> "image/jpeg"
                normalized.startsWith("video/") -> normalized
                normalized.startsWith("audio/") -> normalized
                normalized.startsWith("image/") && normalized != "image/svg+xml" -> normalized
                normalized == "application/zip" ||
                    normalized == "application/pdf" ||
                    normalized == "text/plain" ||
                    normalized == "text/vtt" ||
                    normalized == "application/x-subrip" ||
                    normalized == "application/epub+zip" ||
                    normalized == "application/x-7z-compressed" ||
                    normalized == "application/x-tar" -> normalized
                else -> "application/octet-stream"
            }
        }

        fun buildOpenIntent(context: Context, uri: Uri, mimeType: String?): Intent {
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, safeViewMimeType(mimeType))
                clipData = ClipData.newRawUri(null, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            return Intent.createChooser(viewIntent, context.getString(R.string.action_open_file)).apply {
                clipData = ClipData.newRawUri(null, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }

        fun buildShareIntent(context: Context, uri: Uri, mimeType: String?): Intent {
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType?.ifBlank { "*/*" } ?: "*/*"
                putExtra(Intent.EXTRA_STREAM, uri)
                clipData = ClipData.newRawUri(null, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            return Intent.createChooser(sendIntent, context.getString(R.string.action_share_media)).apply {
                clipData = ClipData.newRawUri(null, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }

        fun openFile(context: Context, uri: Uri, mimeType: String?): Boolean {
            return runCatching { context.startActivity(buildOpenIntent(context, uri, mimeType)) }.isSuccess
        }

        fun shareFile(context: Context, uri: Uri, mimeType: String?): Boolean {
            return runCatching { context.startActivity(buildShareIntent(context, uri, mimeType)) }.isSuccess
        }
    }
}
