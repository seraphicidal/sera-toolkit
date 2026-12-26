package dev.sera.node.extractor

import dev.sera.node.model.FetchPlan
import dev.sera.node.model.RemoteSubtitleSpec
import dev.sera.node.model.RemoteTrimRange
import dev.sera.node.model.ResolvedBody
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SeraJson
import dev.sera.node.model.SubtitleTrack
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

@Serializable
private data class NodeE4NamedBody(
    val name: String,
    val body: JsonObject,
)

@Serializable
private data class NodeE4UnsafeHeaderEntry(
    val name: String,
    val headers: Map<String, String>,
)

@Serializable
private data class NodeE4Fixture(
    val withHeaders: List<NodeE4NamedBody>,
    val withoutHeaders: List<NodeE4NamedBody>,
    val unsafeHeaderUrls: List<NodeE4UnsafeHeaderEntry>,
)

@Serializable
private data class NodeE10Fixture(
    val pattern: String,
    val maxLength: Int,
    val valid: List<String>,
    val invalid: List<String>,
)

@Serializable
private data class NodeAc11TrimCase(
    val name: String,
    val ok: Boolean,
    val rangeStart: Long? = null,
    val rangeEnd: Long? = null,
)

@Serializable
private data class NodeAc11Fixture(
    val cases: List<NodeAc11TrimCase>,
)

@Serializable
private data class NodeNamedUrl(
    val name: String,
    val url: String,
)

@Serializable
private data class NodeAn9Urls(
    val valid: List<NodeNamedUrl>,
    val invalidLength: List<NodeNamedUrl>,
    val rejectedPublicPolicy: List<NodeNamedUrl>,
)

@Serializable
private data class NodeAn9UseExtractors(
    val pattern: String,
    val maxLength: Int,
    val valid: List<String>,
    val invalid: List<String>,
)

@Serializable
private data class NodeAn9Caps(
    val maxItems: Int,
    val maxPlansPerItem: Int,
    val maxSubtitlesPerItem: Int,
    val maxExtractorArgs: Int,
)

@Serializable
private data class NodeAn9Fixture(
    val maxUrlLength: Int,
    val urls: NodeAn9Urls,
    val useExtractors: NodeAn9UseExtractors,
    val caps: NodeAn9Caps,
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

    private fun simplePlan(label: String, fetch: FetchPlan): ResolvedPlan = ResolvedPlan(
        kind = "video",
        container = "mp4",
        label = label,
        fetch = fetch,
    )

    private fun simpleMedia(
        url: String = "https://cdn.example.com/watch?v=1",
        items: List<ResolvedItem>,
    ): ResolvedMedia = ResolvedMedia(
        provider = "generic",
        providerLabel = "Generic",
        url = url,
        type = if (items.size > 1) "collection" else "single",
        title = "Fixture Parity",
        items = items,
    )

    @Test
    fun e4ResolvedBodiesWithAndWithoutHeadersDecodeCleanlyAndUnsafeHeaderUrlsAreRejected() {
        val fixture = SeraJson.decodeFromString<NodeE4Fixture>(loadFixture("e4-resolved-headers.json"))

        for (entry in fixture.withHeaders + fixture.withoutHeaders) {
            val decoded = SeraJson.decodeFromString(ResolvedBody.serializer(), entry.body.toString())
            val sanitized = sanitizeResolvedMedia(decoded.media)
            assertTrue(entry.name, sanitized.items.isNotEmpty())
            assertTrue(entry.name, sanitized.items.first().plans.isNotEmpty())
        }

        for (entry in fixture.unsafeHeaderUrls) {
            for ((headerName, rawUrl) in entry.headers) {
                assertNull(
                    "${entry.name}:$headerName",
                    validateProviderUrl(rawUrl, allowPrivateAddresses = false),
                )
            }
        }
    }

    @Test
    fun e10SubtitleLanguageKeysMatchSharedFixture() {
        val fixture = SeraJson.decodeFromString<NodeE10Fixture>(loadFixture("e10-subtitle-languages.json"))
        val regex = Regex(fixture.pattern)

        for (lang in fixture.valid) {
            val spec = RemoteSubtitleSpec(lang = lang, auto = false, format = "srt", only = false)
            assertEquals(spec, validateTaskSubtitles(spec))
        }
        for (lang in fixture.invalid) {
            val spec = RemoteSubtitleSpec(lang = lang, auto = false, format = "srt", only = false)
            assertThrows(lang, SeraException::class.java) {
                validateTaskSubtitles(spec)
            }
        }

        val nonTrimmableInvalid = fixture.invalid.filter {
            it.length <= fixture.maxLength && !regex.matches(it.trim())
        }
        val mixedTracks = (fixture.valid + nonTrimmableInvalid)
            .map { SubtitleTrack(lang = it, label = it) }
        val sanitized = sanitizeResolvedMedia(
            simpleMedia(
                items = listOf(
                    ResolvedItem(
                        index = 0,
                        kind = "video",
                        subtitles = mixedTracks,
                        plans = listOf(simplePlan("Best", FetchPlan.Ytdlp(selector = "best"))),
                    ),
                ),
            ),
        )
        val keptLangs = sanitized.items.single().subtitles.orEmpty().map { it.lang }
        assertEquals(fixture.valid, keptLangs)
        assertTrue(keptLangs.all { regex.matches(it) })

        val allMixedSanitized = sanitizeResolvedMedia(
            simpleMedia(
                items = listOf(
                    ResolvedItem(
                        index = 0,
                        kind = "video",
                        subtitles = (fixture.valid + fixture.invalid).map { SubtitleTrack(lang = it, label = it) },
                        plans = listOf(simplePlan("Best", FetchPlan.Ytdlp(selector = "best"))),
                    ),
                ),
            ),
        )
        val allKeptLangs = allMixedSanitized.items.single().subtitles.orEmpty().map { it.lang }
        assertTrue(allKeptLangs.all { regex.matches(it) })
        assertTrue(allKeptLangs.containsAll(fixture.valid))
    }

    @Test
    fun ac11ValidTrimRangesPassNodeTaskTrimValidation() {
        val fixture = SeraJson.decodeFromString<NodeAc11Fixture>(loadFixture("ac11-trim-fractional.json"))
        for (entry in fixture.cases.filter { it.ok }) {
            val range = RemoteTrimRange(
                start = entry.rangeStart!!.toDouble(),
                end = entry.rangeEnd?.toDouble(),
            )
            assertEquals(entry.name, range, validateTaskTrim(range))
        }
    }

    @Test
    fun an9WireLimitsUrlsUseExtractorsAndCapsMatchSharedFixture() {
        val fixture = SeraJson.decodeFromString<NodeAn9Fixture>(loadFixture("an9-wire-limits.json"))
        assertEquals(fixture.maxUrlLength, MAX_WIRE_URL_LENGTH)

        for (entry in fixture.urls.valid) {
            assertNotNull(entry.name, validateProviderUrl(entry.url, allowPrivateAddresses = false))
        }
        for (entry in fixture.urls.invalidLength + fixture.urls.rejectedPublicPolicy) {
            assertNull(entry.name, validateProviderUrl(entry.url, allowPrivateAddresses = false))
        }

        val urlPlans = buildList {
            for (entry in fixture.urls.valid) {
                add(simplePlan("ok-direct-${entry.name}", FetchPlan.Direct(entry.url)))
                add(simplePlan("ok-target-${entry.name}", FetchPlan.Ytdlp(selector = "best", target = entry.url)))
            }
            for (entry in fixture.urls.invalidLength + fixture.urls.rejectedPublicPolicy) {
                add(simplePlan("bad-direct-${entry.name}", FetchPlan.Direct(entry.url)))
                add(simplePlan("bad-target-${entry.name}", FetchPlan.Ytdlp(selector = "best", target = entry.url)))
            }
        }
        val cleanedUrls = sanitizeResolvedMedia(
            simpleMedia(
                items = listOf(
                    ResolvedItem(index = 0, kind = "video", plans = urlPlans),
                ),
            ),
        )
        val expectedLabels = fixture.urls.valid.flatMap {
            listOf("ok-direct-${it.name}", "ok-target-${it.name}")
        }
        assertEquals(expectedLabels, cleanedUrls.items.single().plans.map { it.label })

        val extractorPlans = (fixture.useExtractors.valid + fixture.useExtractors.invalid).mapIndexed { idx, value ->
            simplePlan("ext-$idx", FetchPlan.Ytdlp(selector = "best", useExtractors = value))
        }
        val cleanedExtractors = sanitizeResolvedMedia(
            simpleMedia(
                items = listOf(
                    ResolvedItem(index = 0, kind = "video", plans = extractorPlans),
                ),
            ),
        )
        val expectedExtractors = fixture.useExtractors.valid + List(fixture.useExtractors.invalid.size) { null }
        assertEquals(
            expectedExtractors,
            cleanedExtractors.items.single().plans.map { (it.fetch as FetchPlan.Ytdlp).useExtractors },
        )

        val oversizedSubtitles = (1..(fixture.caps.maxSubtitlesPerItem + 30)).map {
            SubtitleTrack(lang = "en-$it", label = "English $it")
        }
        val oversizedArgs = (1..(fixture.caps.maxExtractorArgs + 5)).map {
            "youtube:player_client=web_$it"
        }
        val oversizedPlans = (1..(fixture.caps.maxPlansPerItem + 16)).map {
            simplePlan(
                "P$it",
                FetchPlan.Ytdlp(
                    selector = "best",
                    extractorArgs = if (it == 1) oversizedArgs else null,
                ),
            )
        }
        val oversizedItems = (0 until (fixture.caps.maxItems + 30)).map { idx ->
            ResolvedItem(
                index = idx,
                kind = "video",
                subtitles = if (idx == 0) oversizedSubtitles else null,
                plans = if (idx == 0) oversizedPlans else listOf(simplePlan("Default", FetchPlan.Ytdlp(selector = "best"))),
            )
        }
        val capped = sanitizeResolvedMedia(simpleMedia(items = oversizedItems))
        assertEquals(fixture.caps.maxItems, capped.items.size)
        assertEquals(fixture.caps.maxPlansPerItem, capped.items[0].plans.size)
        assertEquals(fixture.caps.maxSubtitlesPerItem, capped.items[0].subtitles?.size)
        assertEquals(
            fixture.caps.maxExtractorArgs,
            (capped.items[0].plans[0].fetch as FetchPlan.Ytdlp).extractorArgs?.size,
        )
    }
}
