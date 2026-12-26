package dev.sera.toolkit.model

import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.domain.TrimCheckResult
import dev.sera.toolkit.domain.TrimValidator
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

@Serializable
private data class ClientNamedPath(
    val name: String,
    val path: String,
)

@Serializable
private data class ClientAc7ThumbnailPathsFixture(
    val maxTokenLength: Int,
    val maxSafePathLength: Int,
    val valid: List<ClientNamedPath>,
    val invalid: List<ClientNamedPath>,
)

@Serializable
private data class ClientAc11TrimCase(
    val name: String,
    val start: String? = null,
    val end: String? = null,
    val durationSeconds: Double? = null,
    val ok: Boolean,
    val rangeStart: Long? = null,
    val rangeEnd: Long? = null,
    val errorMessage: String? = null,
)

@Serializable
private data class ClientAc11TrimFixture(
    val cases: List<ClientAc11TrimCase>,
)

@Serializable
private data class ClientE10SubtitleLanguagesFixture(
    val pattern: String,
    val maxLength: Int,
    val valid: List<String>,
    val invalid: List<String>,
)

@Serializable
private data class ClientAn9WireLimitsFixture(
    val maxUrlLength: Int,
)

class ContractFixturesParityTest {

    private fun loadFixture(filename: String): String {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").canonicalFile
        repeat(6) {
            val current = dir ?: return@repeat
            val candidate = File(current, "packages/contracts/fixtures/$filename")
            if (candidate.isFile) {
                return candidate.readText(Charsets.UTF_8)
            }
            dir = current.parentFile
        }
        error("Could not locate shared contract fixture packages/contracts/fixtures/$filename")
    }

    @Test
    fun ac7SignedThumbnailPathsMatchSharedFixture() {
        val fixture = SeraJson.decodeFromString<ClientAc7ThumbnailPathsFixture>(
            loadFixture("ac7-thumbnail-paths.json"),
        )
        val exact4096 = fixture.valid.firstOrNull { it.name == "signed-thumb-path-4096-chars" }
        assertNotNull(exact4096)
        assertEquals(4096, exact4096!!.path.length)

        for (entry in fixture.valid) {
            assertTrue(entry.name, Formatters.isSafeDownloadPath(entry.path))
            assertEquals(
                entry.name,
                "https://sera.example.com${entry.path}",
                SeraApiClient.resolveApiPath("https://sera.example.com", entry.path),
            )
        }
        for (entry in fixture.invalid) {
            assertFalse(entry.name, Formatters.isSafeDownloadPath(entry.path))
            assertNull(entry.name, SeraApiClient.resolveApiPath("https://sera.example.com", entry.path))
        }
    }

    @Test
    fun ac11FractionalTrimValidatorMatchesSharedFixture() {
        val fixture = SeraJson.decodeFromString<ClientAc11TrimFixture>(
            loadFixture("ac11-trim-fractional.json"),
        )
        for (entry in fixture.cases) {
            val result = TrimValidator.checkTrim(
                trim = TrimRequest(start = entry.start, end = entry.end),
                durationSeconds = entry.durationSeconds,
            )
            if (entry.ok) {
                assertEquals(
                    entry.name,
                    TrimCheckResult.Ok(
                        TrimRange(
                            start = entry.rangeStart!!,
                            end = entry.rangeEnd,
                        ),
                    ),
                    result,
                )
            } else {
                assertEquals(
                    entry.name,
                    TrimCheckResult.Error(entry.errorMessage!!),
                    result,
                )
            }
        }
    }

    @Test
    fun e10SubtitleLanguagesRoundTripThroughClientModelsAndSelectionLogic() {
        val fixture = SeraJson.decodeFromString<ClientE10SubtitleLanguagesFixture>(
            loadFixture("e10-subtitle-languages.json"),
        )
        val regex = Regex(fixture.pattern)
        for (lang in fixture.valid) {
            assertTrue(lang, regex.matches(lang))
            val track = SubtitleTrack(lang = lang, label = lang, auto = false)
            val option = DownloadOption(
                id = "opt-1",
                itemId = "item-1",
                kind = MediaKind.VIDEO,
                container = "mp4",
                label = "1080p",
            )
            val item = MediaItem(
                id = "item-1",
                index = 0,
                kind = MediaKind.VIDEO,
                subtitles = listOf(track),
                options = listOf(option),
            )
            val choices = SelectionLogic.subtitleChoices(item, option)
            val request = SelectionLogic.subtitleRequest(
                choices = choices,
                value = SelectionLogic.trackValue(track),
                format = SubtitleFormat.SRT,
                only = false,
            )
            assertNotNull(lang, request)
            assertEquals(lang, request!!.lang)
            val encoded = SeraJson.encodeToString(
                CreateJobRequest(
                    infoId = "info-1",
                    optionIds = listOf("opt-1"),
                    subtitles = request,
                ),
            )
            val decoded = SeraJson.decodeFromString<CreateJobRequest>(encoded)
            assertEquals(lang, decoded.subtitles?.lang)
        }
        for (lang in fixture.invalid) {
            assertFalse(lang, regex.matches(lang))
        }
    }

    @Test
    fun an9MaxUrlLengthMatchesSharedFixture() {
        val fixture = SeraJson.decodeFromString<ClientAn9WireLimitsFixture>(
            loadFixture("an9-wire-limits.json"),
        )
        assertEquals(fixture.maxUrlLength, MAX_URL_LENGTH)
    }
}
