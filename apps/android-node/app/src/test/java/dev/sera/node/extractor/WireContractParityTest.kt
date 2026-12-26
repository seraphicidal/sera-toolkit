package dev.sera.node.extractor

import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SubtitleTrack
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class WireContractParityTest {

    private fun urlOfLength(length: Int, prefix: String = "https://cdn.example.com/"): String {
        val fill = (length - prefix.length).coerceAtLeast(0)
        return prefix + "a".repeat(fill)
    }

    private fun simplePlan(label: String, fetch: FetchPlan): ResolvedPlan = ResolvedPlan(
        kind = "video",
        container = "mp4",
        label = label,
        fetch = fetch,
    )

    private fun simpleMedia(
        url: String = "https://example.com/watch?v=1",
        items: List<ResolvedItem>,
    ): ResolvedMedia = ResolvedMedia(
        provider = "generic",
        providerLabel = "Generic",
        url = url,
        type = if (items.size > 1) "collection" else "single",
        title = "Parity Test",
        items = items,
    )

    @Test
    fun validateProviderUrlEnforcesMaxLengthAndRejectsSingleLabelHosts() {
        val exact2048 = urlOfLength(2048)
        val over2048 = urlOfLength(2049)
        assertEquals(exact2048, validateProviderUrl(exact2048))
        assertNull(validateProviderUrl(over2048))

        assertNull(validateProviderUrl("https://intranet/video.mp4"))
        assertNull(validateProviderUrl("http://corp/media.jpg"))
        assertNull(validateProviderUrl("https://printer/file.mp4"))
        assertNotNull(validateProviderUrl("http://intranet/video.mp4", allowPrivateAddresses = true))

        assertEquals("https://cdn.example.com/v.mp4", validateProviderUrl("https://cdn.example.com/v.mp4"))
        assertNotNull(validateProviderUrl("https://[2606:4700::1]/v.mp4"))
        assertNull(validateProviderUrl("http://[::1]/v.mp4"))
    }

    @Test
    fun sanitizeResolvedMediaEnforcesUrlLengthAndHostParityOnMediaAndFetchPlans() {
        val over2048 = urlOfLength(2049)
        val validDirect = urlOfLength(2048)
        val mediaWithBadUrl = simpleMedia(
            url = over2048,
            items = listOf(
                ResolvedItem(
                    index = 0,
                    kind = "video",
                    plans = listOf(simplePlan("Valid", FetchPlan.Direct(validDirect))),
                ),
            ),
        )
        assertThrows(SeraException::class.java) {
            sanitizeResolvedMedia(mediaWithBadUrl)
        }

        val singleLabelMedia = simpleMedia(
            url = "https://intranet/post/1",
            items = listOf(
                ResolvedItem(
                    index = 0,
                    kind = "video",
                    plans = listOf(simplePlan("Valid", FetchPlan.Direct(validDirect))),
                ),
            ),
        )
        assertThrows(SeraException::class.java) {
            sanitizeResolvedMedia(singleLabelMedia)
        }

        val mixedPlans = simpleMedia(
            items = listOf(
                ResolvedItem(
                    index = 0,
                    kind = "video",
                    thumbnailUrl = "https://intranet/thumb.jpg",
                    plans = listOf(
                        simplePlan("TooLongDirect", FetchPlan.Direct(over2048)),
                        simplePlan("SingleLabelDirect", FetchPlan.Direct("https://intranet/video.mp4")),
                        simplePlan("TooLongTarget", FetchPlan.Ytdlp(selector = "best", target = over2048)),
                        simplePlan("SingleLabelTarget", FetchPlan.Ytdlp(selector = "best", target = "https://corp/m.m3u8")),
                        simplePlan("GoodDirect", FetchPlan.Direct(validDirect)),
                        simplePlan("GoodTarget", FetchPlan.Ytdlp(selector = "best", target = "https://cdn.example.com/m.m3u8")),
                    ),
                ),
            ),
        )
        val clean = sanitizeResolvedMedia(mixedPlans)
        val item = clean.items.single()
        assertNull(item.thumbnailUrl)
        assertEquals(listOf("GoodDirect", "GoodTarget"), item.plans.map { it.label })
    }

    @Test
    fun sanitizeResolvedMediaMatchesServerUseExtractorsRegexAndLengthCap() {
        val exact100 = "a" + "b".repeat(99)
        val over100 = "a" + "b".repeat(100)
        val media = simpleMedia(
            items = listOf(
                ResolvedItem(
                    index = 0,
                    kind = "video",
                    plans = listOf(
                        simplePlan("ValidList", FetchPlan.Ytdlp(selector = "best", useExtractors = "default,-generic")),
                        simplePlan("Exact100", FetchPlan.Ytdlp(selector = "best", useExtractors = exact100)),
                        simplePlan("Over100", FetchPlan.Ytdlp(selector = "best", useExtractors = over100)),
                        simplePlan("LeadingDash", FetchPlan.Ytdlp(selector = "best", useExtractors = "-generic")),
                        simplePlan("BadChars", FetchPlan.Ytdlp(selector = "best", useExtractors = "default;rm -rf /")),
                    ),
                ),
            ),
        )
        val clean = sanitizeResolvedMedia(media)
        val useExtValues = clean.items.single().plans.map { (it.fetch as FetchPlan.Ytdlp).useExtractors }
        assertEquals(listOf("default,-generic", exact100, null, null, null), useExtValues)
    }

    @Test
    fun sanitizeResolvedMediaValidatesWireExtractorArgsAndCapsToTwenty() {
        val validArgs = (1..25).map { "youtube:player_client=web_$it" }
        val dirtyArgs = listOf(
            "missing_colon=1",
            "youtube:base_url=http://127.0.0.1:4416",
            "youtube:proxy=http://evil.example",
            "youtube:exec=id",
            "youtube:" + "z".repeat(181),
            "BAD_KEY:value=1",
        ) + validArgs

        val media = simpleMedia(
            items = listOf(
                ResolvedItem(
                    index = 0,
                    kind = "video",
                    plans = listOf(
                        simplePlan("Args", FetchPlan.Ytdlp(selector = "best", extractorArgs = dirtyArgs)),
                    ),
                ),
            ),
        )
        val clean = sanitizeResolvedMedia(media)
        val sanitizedArgs = (clean.items.single().plans.single().fetch as FetchPlan.Ytdlp).extractorArgs
        assertEquals(validArgs.take(20), sanitizedArgs)
    }

    @Test
    fun sanitizeResolvedMediaCapsItemsPlansAndSubtitlesToServerLimits() {
        val manySubtitles = (1..130).map { SubtitleTrack(lang = "en-$it", label = "English $it") }
        val manyPlans = (1..80).map { simplePlan("P$it", FetchPlan.Ytdlp(selector = "best")) }
        val manyItems = (0 until 230).map { idx ->
            ResolvedItem(
                index = idx,
                kind = "video",
                subtitles = if (idx == 0) manySubtitles else null,
                plans = if (idx == 0) manyPlans else listOf(simplePlan("Default", FetchPlan.Ytdlp(selector = "best"))),
            )
        }
        val clean = sanitizeResolvedMedia(simpleMedia(items = manyItems))
        assertEquals(200, clean.items.size)
        assertEquals(64, clean.items[0].plans.size)
        assertEquals(100, clean.items[0].subtitles?.size)
    }
}
