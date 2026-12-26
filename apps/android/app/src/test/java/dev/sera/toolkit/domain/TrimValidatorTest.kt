package dev.sera.toolkit.domain

import dev.sera.toolkit.model.TrimRange
import dev.sera.toolkit.model.TrimRequest
import org.junit.Assert.assertEquals
import org.junit.Test

class TrimValidatorTest {
    @Test
    fun checkTrimRejectsFullLengthSelectionWhenEndClipsToFractionalDuration() {
        val result = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:00", end = "0:11"),
            durationSeconds = 10.6,
        )
        assertEquals(
            TrimCheckResult.Error("That keeps the whole thing; there is nothing to trim."),
            result,
        )
    }

    @Test
    fun checkTrimOmitsEndWhenClippedEndReachesFractionalDuration() {
        val result = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:05", end = "0:11"),
            durationSeconds = 10.6,
        )
        assertEquals(
            TrimCheckResult.Ok(TrimRange(start = 5L, end = null)),
            result,
        )
    }

    @Test
    fun checkTrimKeepsExplicitEndStrictlyBelowFractionalDuration() {
        val result = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:05", end = "0:10"),
            durationSeconds = 10.6,
        )
        assertEquals(
            TrimCheckResult.Ok(TrimRange(start = 5L, end = 10L)),
            result,
        )
    }

    @Test
    fun checkTrimEnforcesMinimumDurationAgainstFractionalMediaLength() {
        val subSecondMedia = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:00", end = "0:01"),
            durationSeconds = 0.8,
        )
        assertEquals(
            TrimCheckResult.Error("The start has to come before the end."),
            subSecondMedia,
        )

        val tooCloseToEnd = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:10", end = null),
            durationSeconds = 10.4,
        )
        assertEquals(
            TrimCheckResult.Error("The start has to come before the end."),
            tooCloseToEnd,
        )

        val validNearEnd = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:09", end = null),
            durationSeconds = 10.4,
        )
        assertEquals(
            TrimCheckResult.Ok(TrimRange(start = 9L, end = null)),
            validNearEnd,
        )

        val shortTrimOnFractional = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:00", end = "0:01"),
            durationSeconds = 1.5,
        )
        assertEquals(
            TrimCheckResult.Ok(TrimRange(start = 0L, end = 1L)),
            shortTrimOnFractional,
        )

        val unknownDuration = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:00", end = "0:10"),
            durationSeconds = null,
        )
        assertEquals(
            TrimCheckResult.Ok(TrimRange(start = 0L, end = 10L)),
            unknownDuration,
        )

        val pastUpperBound = TrimValidator.checkTrim(
            trim = TrimRequest(start = "0:00", end = "0:13"),
            durationSeconds = 10.6,
        )
        assertEquals(
            TrimCheckResult.Error("The end is past the end of the media (0:11)."),
            pastUpperBound,
        )
    }
}
