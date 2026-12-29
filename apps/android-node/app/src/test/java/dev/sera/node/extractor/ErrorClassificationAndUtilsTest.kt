package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.RemoteTrimRange
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ErrorClassificationAndUtilsTest {
    @Test
    fun classifiesYtdlpStderrAcrossAllFailureBuckets() {
        val cases = listOf(
            "ERROR: [youtube] abc: Private video. Sign in if you have been granted access." to SeraErrorCode.PRIVATE_CONTENT,
            "ERROR: [youtube] abc: Sign in to confirm your age." to SeraErrorCode.AGE_RESTRICTED,
            "ERROR: Protected by FairPlay DRM" to SeraErrorCode.DRM_PROTECTED,
            "ERROR: This content is behind a paywall; subscription required" to SeraErrorCode.PROVIDER_AUTH_REQUIRED,
            "ERROR: [youtube] Xz3UMZvhgeY: Sign in to confirm you\u2019re not a bot." to SeraErrorCode.SOURCE_BLOCKED,
            """ERROR: [vimeo] 22439234: Got HTTP Error 403 when using impersonate target "chrome-152:windows-10"""" to SeraErrorCode.SOURCE_BLOCKED,
            "ERROR: [vimeo] 22439234: HTTP Error 403: Your IP may be blocked" to SeraErrorCode.SOURCE_BLOCKED,
            "ERROR: [vimeo] 123: The web client only works when logged-in. Use --cookies" to SeraErrorCode.LOGIN_REQUIRED,
            "ERROR: [youtube] abc: The uploader has not made this video available in your country" to SeraErrorCode.GEO_RESTRICTED,
            "ERROR: [youtube] abc: This live event will begin in 3 hours." to SeraErrorCode.LIVE_IN_PROGRESS,
            "ERROR: Unable to download webpage: HTTP Error 429: Too Many Requests" to SeraErrorCode.RATE_LIMITED,
            "ERROR: Unsupported URL: https://example.com/page" to SeraErrorCode.UNSUPPORTED_SOURCE,
            "ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader" to SeraErrorCode.MEDIA_UNAVAILABLE,
            "ERROR: unable to download video data: HTTP Error 404: Not Found" to SeraErrorCode.MEDIA_UNAVAILABLE,
            "ERROR: [generic] abc: No video formats found" to SeraErrorCode.MEDIA_UNAVAILABLE,
            "ERROR: File is larger than max-filesize (900MB)" to SeraErrorCode.TOO_LARGE,
            "ERROR: Unable to download webpage: timed out" to SeraErrorCode.NETWORK_ERROR,
            "ERROR: [tiktok] Unable to extract webpage video data" to SeraErrorCode.PROVIDER_UNAVAILABLE,
        )
        for ((stderr, expected) in cases) {
            assertEquals(stderr, expected, classifyYtdlpFailure(stderr, 1).code)
        }
    }

    @Test
    fun classifiesFailuresAndEgressPredicates() {
        assertEquals(FailureClass.DATACENTER_BLOCKED, classifyFailure(seraError(SeraErrorCode.SOURCE_BLOCKED)))
        assertEquals(
            FailureClass.BOT_DETECTION,
            classifyFailure(seraError(SeraErrorCode.LOGIN_REQUIRED, detail = "Sign in to confirm you're not a bot")),
        )
        assertEquals(
            FailureClass.PO_TOKEN_REQUIRED,
            classifyFailure(seraError(SeraErrorCode.PROVIDER_UNAVAILABLE, detail = "Missing a GVS PO Token")),
        )
        assertEquals(
            FailureClass.FORMAT_UNAVAILABLE,
            classifyFailure(seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "Requested format is not available")),
        )
        assertEquals(
            FailureClass.STREAM_403,
            classifyFailure(seraError(SeraErrorCode.NETWORK_ERROR, detail = "unable to download video data: HTTP Error 403")),
        )
        assertEquals(
            FailureClass.PRIVATE_CONTENT,
            classifyFailure(seraError(SeraErrorCode.DRM_PROTECTED, detail = "Sign in to confirm you're not a bot")),
        )

        assertTrue(isEgressProblem(FailureClass.DATACENTER_BLOCKED))
        assertTrue(isEgressProblem(FailureClass.BOT_DETECTION))
        assertTrue(isEgressProblem(FailureClass.PO_TOKEN_REQUIRED))
        assertFalse(isEgressProblem(FailureClass.STREAM_403))
        assertTrue(isDefinitive(FailureClass.PRIVATE_CONTENT))
        assertFalse(isDefinitive(FailureClass.DATACENTER_BLOCKED))
    }

    @Test
    fun sniffsContainersTextImpostersAndExecutables() {
        assertEquals("jpg", sniffContainer(byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xe0.toByte())))
        assertEquals("mp4", sniffContainer(byteArrayOf(0, 0, 0, 0x20) + "ftypisom".toByteArray()))
        assertEquals("mov", sniffContainer(byteArrayOf(0, 0, 0, 0x14) + "ftypqt  ".toByteArray()))
        assertEquals("webm", sniffContainer(byteArrayOf(0x1a, 0x45, 0xdf.toByte(), 0xa3.toByte())))
        assertEquals("html", sniffTextImposter("  <!DOCTYPE html><html>".toByteArray()))
        assertEquals("json", sniffTextImposter(byteArrayOf(0xef.toByte(), 0xbb.toByte(), 0xbf.toByte()) + "{\"err\":1}".toByteArray()))
        assertTrue(isExecutableHeader(byteArrayOf(0x7f, 'E'.code.toByte(), 'L'.code.toByte(), 'F'.code.toByte())))
        assertTrue(isExecutableHeader(byteArrayOf('M'.code.toByte(), 'Z'.code.toByte(), 0x90.toByte(), 0)))
        assertFalse(contradicts("m4a", "mp4"))
        assertTrue(contradicts("jpg", "webp"))
    }

    @Test
    fun sanitizesFilenamesAndTrimsAndSubtitles() {
        assertEquals("media", sanitizeStem("CON"))
        assertEquals("media", sanitizeStem("nul.tar.gz"))
        assertEquals("etc passwd", sanitizeStem("../../etc/passwd"))
        assertEquals("Creator - Post title (2).jpg", mediaFilename("Creator", "Post title", "jpg", 2))
        assertEquals("-trim-0m15s-1m30s", trimSuffix(RemoteTrimRange(15.0, 90.0)))
        assertEquals("video.en.srt", subtitleName("video.srt", "en-orig"))

        val taken = mutableSetOf<String>()
        assertEquals("a.mp4", dedupeFilename("a.mp4", taken))
        assertEquals("A (2).mp4", dedupeFilename("A.mp4", taken))
        assertThrows(IllegalArgumentException::class.java) {
            assertSafeFilename("../escape.mp4")
        }
    }

    @Test
    fun parsesYtdlpProgressAndConfinesHttpSelectors() {
        val updates = mutableListOf<YtdlpProgress>()
        val parser = YtdlpProgressParser(expectedTotalBytes = null, hasMergeContainer = true) {
            updates.add(it)
        }
        parser.feedLine("SERA-PROGRESS\u0001downloading\u0001500\u00011000\u0001NA\u0001100.0\u00015\u0001137")
        parser.feedLine("SERA-PROGRESS\u0001downloading\u0001250\u0001500\u0001NA\u000150.0\u00015\u0001140")
        parser.feedLine("SERA-POSTPROCESS\u0001started\u0001Merger")

        assertEquals(3, updates.size)
        assertEquals(50.0, updates[1].percent, 0.01)
        assertEquals(750L, updates[1].bytesDownloaded)
        assertEquals(1500L, updates[1].bytesTotal)
        assertEquals("Merger", updates[2].postprocessor)

        val confined = confineToHttp("137+140/best")
        assertTrue(confined.contains("137[protocol~='^(https?|m3u8(_native)?|http_dash_segments)$']+140[protocol~='^(https?|m3u8(_native)?|http_dash_segments)$']"))
        assertTrue(confined.contains("/best[protocol~="))
    }

    @Test
    fun buildsFfmpegConvertArgsForCopyAndTranscode() {
        val processor = FfmpegMediaProcessor(
            object : MediaCommandExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = throw UnsupportedOperationException()
                override suspend fun download(options: YtdlpDownloadOptions) = Unit
                override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
                override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
                override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            },
        )
        val mp4Source = FfprobeResult(
            video = FfprobeVideoStream("h264", 1920, 1080),
            audio = FfprobeAudioStream("aac", 2, 44100, 128000L),
        )
        val copyArgs = processor.buildConvertArgs(
            File("in.bin"),
            File("out.mp4"),
            ConversionSpec.Video("mp4"),
            mp4Source,
        )
        assertTrue(copyArgs.contains("copy"))
        assertTrue(copyArgs.contains("+faststart"))
        assertFalse(copyArgs.contains("libx264"))

        val gifSource = FfprobeResult(video = FfprobeVideoStream("gif", 480, 480))
        val transcodeArgs = processor.buildConvertArgs(
            File("in.gif"),
            File("out.mp4"),
            ConversionSpec.Video("mp4"),
            gifSource,
        )
        assertTrue(transcodeArgs.contains("libx264"))
        assertTrue(transcodeArgs.contains("-an"))
    }

    @Test
    fun buildsYtdlpArgsWithRemoteComponentsDefaultAndOverride() {
        val defaultArgs = YtdlpCommandBuilder.buildDumpInfoArgs(
            url = "https://www.youtube.com/watch?v=abc",
            options = YtdlpProbeOptions(),
            runtimePaths = YtdlpRuntimePaths(ejsCacheDir = File("/tmp/ejs")),
        )
        val defaultIdx = defaultArgs.indexOf("--remote-components")
        assertTrue(defaultIdx >= 0)
        assertEquals("ejs:github", defaultArgs[defaultIdx + 1])

        val multiArgs = YtdlpCommandBuilder.buildDumpInfoArgs(
            url = "https://www.youtube.com/watch?v=abc",
            options = YtdlpProbeOptions(remoteComponents = listOf("ejs:github", "ejs:npm")),
            runtimePaths = YtdlpRuntimePaths(ejsCacheDir = File("/tmp/ejs")),
        )
        val multiIdx = multiArgs.indexOf("--remote-components")
        assertTrue(multiIdx >= 0)
        assertEquals("ejs:github,ejs:npm", multiArgs[multiIdx + 1])

        val suppressedArgs = YtdlpCommandBuilder.buildDumpInfoArgs(
            url = "https://www.youtube.com/watch?v=abc",
            options = YtdlpProbeOptions(
                remoteComponents = listOf("ejs:github"),
                extraArgs = listOf("--no-remote-components"),
            ),
            runtimePaths = YtdlpRuntimePaths(ejsCacheDir = File("/tmp/ejs")),
        )
        assertFalse(suppressedArgs.contains("--remote-components"))
        assertTrue(suppressedArgs.contains("--no-remote-components"))
    }

    @Test
    fun buildsYtdlpDownloadArgsPreservingHotConfigFlagsAndCryptoWhitelist() {
        val defaultArgs = YtdlpCommandBuilder.buildDownloadArgs(
            options = YtdlpDownloadOptions(
                url = "https://www.youtube.com/watch?v=abc",
                format = "best",
                workdir = File("/tmp/work"),
                outputTemplate = "media.%(ext)s",
                timeoutMs = 60_000L,
            ),
            runtimePaths = YtdlpRuntimePaths(),
        )
        assertEquals(1, defaultArgs.count { it == "--concurrent-fragments" })
        assertEquals("8", defaultArgs[defaultArgs.indexOf("--concurrent-fragments") + 1])
        assertEquals(1, defaultArgs.count { it == "--buffer-size" })
        assertEquals("256K", defaultArgs[defaultArgs.indexOf("--buffer-size") + 1])

        val meteredArgs = YtdlpCommandBuilder.buildDownloadArgs(
            options = YtdlpDownloadOptions(
                url = "https://www.youtube.com/watch?v=abc",
                format = "best",
                workdir = File("/tmp/work"),
                outputTemplate = "media.%(ext)s",
                timeoutMs = 60_000L,
                isMeteredNetwork = true,
            ),
            runtimePaths = YtdlpRuntimePaths(),
        )
        assertEquals(1, meteredArgs.count { it == "--concurrent-fragments" })
        assertEquals("4", meteredArgs[meteredArgs.indexOf("--concurrent-fragments") + 1])
        assertEquals("256K", meteredArgs[meteredArgs.indexOf("--buffer-size") + 1])
        val whitelistIdx = defaultArgs.indexOf("--downloader-args")
        assertTrue(whitelistIdx >= 0)
        assertEquals(
            "ffmpeg_i:-protocol_whitelist http,https,tls,tcp,httpproxy,crypto",
            defaultArgs[whitelistIdx + 1],
        )

        val longFlagOverrideArgs = YtdlpCommandBuilder.buildDownloadArgs(
            options = YtdlpDownloadOptions(
                url = "https://www.youtube.com/watch?v=abc",
                format = "best",
                workdir = File("/tmp/work"),
                outputTemplate = "media.%(ext)s",
                timeoutMs = 60_000L,
                extraArgs = listOf("--concurrent-fragments", "8", "--buffer-size", "128K"),
            ),
            runtimePaths = YtdlpRuntimePaths(),
        )
        assertEquals(1, longFlagOverrideArgs.count { it == "--concurrent-fragments" })
        assertEquals("8", longFlagOverrideArgs[longFlagOverrideArgs.indexOf("--concurrent-fragments") + 1])
        assertEquals(1, longFlagOverrideArgs.count { it == "--buffer-size" })
        assertEquals("128K", longFlagOverrideArgs[longFlagOverrideArgs.indexOf("--buffer-size") + 1])

        val shortFlagOverrideArgs = YtdlpCommandBuilder.buildDownloadArgs(
            options = YtdlpDownloadOptions(
                url = "https://www.youtube.com/watch?v=abc",
                format = "best",
                workdir = File("/tmp/work"),
                outputTemplate = "media.%(ext)s",
                timeoutMs = 60_000L,
                extraArgs = listOf("-N", "6"),
            ),
            runtimePaths = YtdlpRuntimePaths(),
        )
        assertEquals(0, shortFlagOverrideArgs.count { it == "--concurrent-fragments" })
        assertEquals(1, shortFlagOverrideArgs.count { it == "-N" })
        assertEquals("6", shortFlagOverrideArgs[shortFlagOverrideArgs.indexOf("-N") + 1])
    }

    @Test
    fun buildsFfmpegArgsWithMp3Id3M4aFaststartMp4RemuxSnUppercaseAudioCopyAndStripsCrMetadata() = runTest {
        val processor = FfmpegMediaProcessor(
            object : MediaCommandExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = throw UnsupportedOperationException()
                override suspend fun download(options: YtdlpDownloadOptions) = Unit
                override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = FfprobeResult(
                    durationSeconds = 30.0,
                    video = FfprobeVideoStream("h264", 1280, 720),
                    audio = FfprobeAudioStream("aac", 2, 44100),
                )
                override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = 10.0
                override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) =
                    CommandOutput(0, "", "")
            },
        )

        val mp3Args = processor.buildConvertArgs(
            input = File("in.webm"),
            output = File("out.mp3"),
            spec = ConversionSpec.Audio("mp3", 192),
            source = FfprobeResult(audio = FfprobeAudioStream("opus")),
        )
        assertTrue(mp3Args.contains("-id3v2_version"))
        assertEquals("3", mp3Args[mp3Args.indexOf("-id3v2_version") + 1])
        assertFalse(mp3Args.contains("-movflags"))

        val m4aArgs = processor.buildConvertArgs(
            input = File("in.mp4"),
            output = File("out.m4a"),
            spec = ConversionSpec.Audio("m4a", 256),
            source = FfprobeResult(audio = FfprobeAudioStream("AAC")),
        )
        assertFalse(m4aArgs.contains("-id3v2_version"))
        assertTrue(m4aArgs.contains("-movflags"))
        assertEquals("+faststart", m4aArgs[m4aArgs.indexOf("-movflags") + 1])
        assertEquals("copy", m4aArgs[m4aArgs.indexOf("-c:a") + 1])

        val opusArgs = processor.buildConvertArgs(
            input = File("in.webm"),
            output = File("out.opus"),
            spec = ConversionSpec.Audio("opus", 160),
            source = FfprobeResult(audio = FfprobeAudioStream("OPUS")),
        )
        assertFalse(opusArgs.contains("-id3v2_version"))
        assertFalse(opusArgs.contains("-movflags"))
        assertEquals("copy", opusArgs[opusArgs.indexOf("-c:a") + 1])

        val mp4RemuxArgs = processor.buildConvertArgs(
            input = File("in.mkv"),
            output = File("out.mp4"),
            spec = ConversionSpec.Remux("mp4"),
            source = FfprobeResult(),
        )
        assertTrue(mp4RemuxArgs.contains("-sn"))
        assertTrue(mp4RemuxArgs.contains("-movflags"))
        assertEquals("+faststart", mp4RemuxArgs[mp4RemuxArgs.indexOf("-movflags") + 1])

        val mkvRemuxArgs = processor.buildConvertArgs(
            input = File("in.webm"),
            output = File("out.mkv"),
            spec = ConversionSpec.Remux("mkv"),
            source = FfprobeResult(),
        )
        assertFalse(mkvRemuxArgs.contains("-sn"))
        assertFalse(mkvRemuxArgs.contains("-movflags"))

        val escaped = escapeMetadata("Line1\r\nKey=Val;Semi#Hash\\Slash\rEnd")
        assertFalse(escaped.contains('\r'))
        assertEquals("Line1\\\nKey\\=Val\\;Semi\\#Hash\\\\SlashEnd", escaped)

        val shortTrimEx = assertThrows(SeraException::class.java) {
            kotlinx.coroutines.runBlocking {
                processor.trimMedia(
                    input = File("in.mp4"),
                    output = File("out.mp4"),
                    range = RemoteTrimRange(start = 10.0, end = 10.03),
                    timeoutMs = 10_000L,
                )
            }
        }
        assertEquals(SeraErrorCode.CONVERSION_FAILED, shortTrimEx.code)
    }

    @Test
    fun decouplesVideoAndAudioStreamCopyAndCopiesCompatibleTrimAudio() = runTest {
        val capturedFfmpegArgs = mutableListOf<List<String>>()
        var probeAudioCodec: String? = "aac"
        val processor = FfmpegMediaProcessor(
            object : MediaCommandExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = throw UnsupportedOperationException()
                override suspend fun download(options: YtdlpDownloadOptions) = Unit
                override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = FfprobeResult(
                    durationSeconds = 30.0,
                    video = FfprobeVideoStream("h264", 1920, 1080),
                    audio = probeAudioCodec?.let { FfprobeAudioStream(it, 2, 48000) },
                )
                override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = 5.0
                override suspend fun runFfmpeg(
                    args: List<String>,
                    workDir: File,
                    timeoutMs: Long,
                    onStdoutLine: ((String) -> Unit)?,
                    isCancelled: () -> Boolean,
                ): CommandOutput {
                    capturedFfmpegArgs.add(args)
                    return CommandOutput(0, "", "")
                }
            },
        )

        val expectedThreads = defaultFfmpegThreads()
        assertTrue(expectedThreads in 2..4)

        val h264OpusToMp4 = processor.buildConvertArgs(
            input = File("in.mkv"),
            output = File("out.mp4"),
            spec = ConversionSpec.Video("mp4"),
            source = FfprobeResult(
                video = FfprobeVideoStream("h264", 1920, 1080),
                audio = FfprobeAudioStream("opus", 2, 48000),
            ),
        )
        assertEquals(expectedThreads.toString(), h264OpusToMp4[h264OpusToMp4.indexOf("-threads") + 1])
        assertEquals("copy", h264OpusToMp4[h264OpusToMp4.indexOf("-c:v") + 1])
        assertEquals("aac", h264OpusToMp4[h264OpusToMp4.indexOf("-c:a") + 1])
        assertEquals("160k", h264OpusToMp4[h264OpusToMp4.indexOf("-b:a") + 1])
        assertEquals("+faststart", h264OpusToMp4[h264OpusToMp4.indexOf("-movflags") + 1])
        assertFalse(h264OpusToMp4.contains("libx264"))

        val vp9AacToMp4 = processor.buildConvertArgs(
            input = File("in.mkv"),
            output = File("out.mp4"),
            spec = ConversionSpec.Video("mp4"),
            source = FfprobeResult(
                video = FfprobeVideoStream("vp9", 1920, 1080),
                audio = FfprobeAudioStream("aac", 2, 44100),
            ),
        )
        assertEquals("libx264", vp9AacToMp4[vp9AacToMp4.indexOf("-c:v") + 1])
        assertEquals("copy", vp9AacToMp4[vp9AacToMp4.indexOf("-c:a") + 1])
        assertEquals("+faststart", vp9AacToMp4[vp9AacToMp4.indexOf("-movflags") + 1])

        val vp9AacToWebm = processor.buildConvertArgs(
            input = File("in.mkv"),
            output = File("out.webm"),
            spec = ConversionSpec.Video("webm"),
            source = FfprobeResult(
                video = FfprobeVideoStream("vp9", 1920, 1080),
                audio = FfprobeAudioStream("aac", 2, 44100),
            ),
        )
        assertEquals("copy", vp9AacToWebm[vp9AacToWebm.indexOf("-c:v") + 1])
        assertEquals("libopus", vp9AacToWebm[vp9AacToWebm.indexOf("-c:a") + 1])
        assertEquals("128k", vp9AacToWebm[vp9AacToWebm.indexOf("-b:a") + 1])
        assertFalse(vp9AacToWebm.contains("libvpx-vp9"))

        val h264OpusToWebm = processor.buildConvertArgs(
            input = File("in.mp4"),
            output = File("out.webm"),
            spec = ConversionSpec.Video("webm"),
            source = FfprobeResult(
                video = FfprobeVideoStream("h264", 1280, 720),
                audio = FfprobeAudioStream("opus", 2, 48000),
            ),
        )
        assertEquals("libvpx-vp9", h264OpusToWebm[h264OpusToWebm.indexOf("-c:v") + 1])
        assertEquals("copy", h264OpusToWebm[h264OpusToWebm.indexOf("-c:a") + 1])

        probeAudioCodec = "aac"
        val reencodedMp4 = processor.trimMedia(
            input = File("in.mp4"),
            output = File("out.mp4"),
            range = RemoteTrimRange(start = 10.0, end = 20.0),
            timeoutMs = 10_000L,
        )
        assertTrue(reencodedMp4)
        val mp4TrimArgs = capturedFfmpegArgs.last()
        assertEquals("libx264", mp4TrimArgs[mp4TrimArgs.indexOf("-c:v") + 1])
        assertEquals("copy", mp4TrimArgs[mp4TrimArgs.indexOf("-c:a") + 1])
        assertEquals(expectedThreads.toString(), mp4TrimArgs[mp4TrimArgs.indexOf("-threads") + 1])

        probeAudioCodec = "opus"
        processor.trimMedia(
            input = File("in.mkv"),
            output = File("out.mp4"),
            range = RemoteTrimRange(start = 10.0, end = 20.0),
            timeoutMs = 10_000L,
        )
        val mp4OpusTrimArgs = capturedFfmpegArgs.last()
        assertEquals("aac", mp4OpusTrimArgs[mp4OpusTrimArgs.indexOf("-c:a") + 1])

        processor.trimMedia(
            input = File("in.webm"),
            output = File("out.webm"),
            range = RemoteTrimRange(start = 10.0, end = 20.0),
            timeoutMs = 10_000L,
        )
        val webmOpusTrimArgs = capturedFfmpegArgs.last()
        assertEquals("libvpx-vp9", webmOpusTrimArgs[webmOpusTrimArgs.indexOf("-c:v") + 1])
        assertEquals("copy", webmOpusTrimArgs[webmOpusTrimArgs.indexOf("-c:a") + 1])

        probeAudioCodec = null
        processor.trimMedia(
            input = File("silent.mp4"),
            output = File("out.mp4"),
            range = RemoteTrimRange(start = 10.0, end = 20.0),
            timeoutMs = 10_000L,
        )
        assertTrue(capturedFfmpegArgs.last().contains("-an"))
    }

    @Test
    fun parsesJpegSofDimensionsAndSkipsFfprobeInOpusTagging() = runTest {
        fun buildSyntheticJpeg(sofMarker: Int, width: Int, height: Int): ByteArray = byteArrayOf(
            0xFF.toByte(), 0xD8.toByte(),
            0xFF.toByte(), 0xE0.toByte(), 0x00, 0x06, 0x4A, 0x46, 0x49, 0x46,
            0xFF.toByte(), 0xFF.toByte(), sofMarker.toByte(),
            0x00, 0x0B,
            0x08,
            ((height ushr 8) and 0xFF).toByte(), (height and 0xFF).toByte(),
            ((width ushr 8) and 0xFF).toByte(), (width and 0xFF).toByte(),
            0x01, 0x01, 0x11, 0x00,
            0xFF.toByte(), 0xD9.toByte(),
        )

        assertEquals(1000 to 1000, parseJpegDimensions(buildSyntheticJpeg(0xC0, 1000, 1000)))
        assertEquals(640 to 480, parseJpegDimensions(buildSyntheticJpeg(0xC1, 640, 480)))
        assertEquals(1280 to 720, parseJpegDimensions(buildSyntheticJpeg(0xC2, 1280, 720)))
        assertNull(parseJpegDimensions(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47)))
        assertNull(parseJpegDimensions(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xD9.toByte())))

        val tempDir = java.nio.file.Files.createTempDirectory("sera-jpeg-sof-test").toFile()
        try {
            var probeCalls = 0
            val processor = FfmpegMediaProcessor(
                object : MediaCommandExecutor {
                    override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = throw UnsupportedOperationException()
                    override suspend fun download(options: YtdlpDownloadOptions) = Unit
                    override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                    override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean): FfprobeResult {
                        probeCalls += 1
                        return FfprobeResult(video = FfprobeVideoStream("mjpeg", 512, 512))
                    }
                    override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
                    override suspend fun runFfmpeg(
                        args: List<String>,
                        workDir: File,
                        timeoutMs: Long,
                        onStdoutLine: ((String) -> Unit)?,
                        isCancelled: () -> Boolean,
                    ) = CommandOutput(0, "", "")
                },
            )
            val inputOpus = File(tempDir, "in.opus").apply { writeBytes(ByteArray(32)) }
            val outputOpus = File(tempDir, "out.opus")
            val validCover = File(tempDir, "cover.jpg").apply {
                writeBytes(buildSyntheticJpeg(0xC0, 800, 800))
            }

            processor.tagAudio(
                input = inputOpus,
                output = outputOpus,
                tags = MediaAudioTags(title = "Track", artist = "Artist"),
                coverPath = validCover,
                scratchDir = tempDir,
            )
            assertEquals(0, probeCalls)
            val metaText = File(tempDir, "tags.ffmeta").readText()
            assertTrue(metaText.contains("METADATA_BLOCK_PICTURE="))

            val fallbackCover = File(tempDir, "fallback.jpg").apply {
                writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xD9.toByte()))
            }
            processor.tagAudio(
                input = inputOpus,
                output = outputOpus,
                tags = MediaAudioTags(title = "Track"),
                coverPath = fallbackCover,
                scratchDir = tempDir,
            )
            assertEquals(1, probeCalls)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun retainsAndCompactsLargeYtdlpInfoJsonAboveOneMegabyte() {
        val bloat = "x".repeat(600_000)
        val largeWithBloat = """
            {
              "id": "yt_big_1",
              "title": "Large YouTube Video",
              "description": "$bloat",
              "heatmap": [{"start_time": 0, "end_time": 10, "value": 1.0}],
              "chapters": [{"title": "Intro", "start_time": 0, "end_time": 10}],
              "comments": ["$bloat"],
              "thumbnails": [{"url": "https://i.ytimg.com/vi/yt_big_1/hqdefault.jpg", "width": 480, "height": 360}],
              "formats": [
                { "format_id": "137", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "none", "width": 1920, "height": 1080 }
              ]
            }
        """.trimIndent()
        assertTrue(largeWithBloat.length > 1024 * 1024)
        val parsedCompact = parseYtdlpInfo(largeWithBloat)
        assertEquals("yt_big_1", parsedCompact.info.id.asStr())
        assertTrue(parsedCompact.rawJson != null)
        assertTrue(parsedCompact.rawJson!!.length < 1024 * 1024)
        assertFalse(parsedCompact.rawJson!!.contains("\"heatmap\""))
        assertFalse(parsedCompact.rawJson!!.contains("\"comments\""))
        assertFalse(parsedCompact.rawJson!!.contains("\"description\""))
        assertTrue(parsedCompact.rawJson!!.contains("\"formats\""))

        val manyFormats = (1..9_000).joinToString(",") { idx ->
            """{"format_id":"f$idx","ext":"mp4","protocol":"https","vcodec":"avc1","acodec":"mp4a","width":640,"height":360,"url":"https://cdn.example.com/v/$idx/${"a".repeat(60)}"}"""
        }
        val largeEssential = """{"id":"yt_big_2","title":"Many Formats","formats":[$manyFormats]}"""
        assertTrue(largeEssential.length > 1024 * 1024)
        assertTrue(largeEssential.length < 4 * 1024 * 1024)
        val parsedEssential = parseYtdlpInfo(largeEssential)
        assertTrue(parsedEssential.rawJson != null)
        assertTrue(parsedEssential.rawJson!!.contains("yt_big_2"))

        val tooHuge = """{"id":"yt_huge","title":"${"t".repeat(4_500_000)}","formats":[]}"""
        val parsedTooHuge = parseYtdlpInfo(tooHuge)
        assertNull(parsedTooHuge.rawJson)
    }
}
