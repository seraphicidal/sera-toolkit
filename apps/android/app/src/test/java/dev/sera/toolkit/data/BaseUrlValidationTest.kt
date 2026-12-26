package dev.sera.toolkit.data

import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.ui.MainViewModel
import dev.sera.toolkit.ui.ServerUrlResolution
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BaseUrlValidationTest {
    @Test
    fun parseBaseUrlOrNullAcceptsValidHttpAndHttpsUrls() {
        assertEquals("https://sera.example.com", SeraApiClient.parseBaseUrlOrNull("https://sera.example.com"))
        assertEquals("https://sera.example.com", SeraApiClient.parseBaseUrlOrNull("https://sera.example.com/"))
        assertEquals("http://192.168.1.50:8080", SeraApiClient.parseBaseUrlOrNull("  http://192.168.1.50:8080/  "))
        assertEquals("https://sera.example.com/subpath", SeraApiClient.parseBaseUrlOrNull("https://sera.example.com/subpath/"))
        assertEquals("http://localhost:3000", SeraApiClient.parseBaseUrlOrNull("http://localhost:3000/"))
        assertEquals("http://[::1]:8080", SeraApiClient.parseBaseUrlOrNull("http://[::1]:8080/"))
        assertEquals("https://sera.example.com", SeraApiClient.parseBaseUrlOrNull("sera.example.com"))
        assertEquals("https://192.168.1.50:8080", SeraApiClient.parseBaseUrlOrNull("192.168.1.50:8080"))
        assertEquals("http://my-nas:3000", SeraApiClient.parseBaseUrlOrNull("http://my-nas:3000"))
    }

    @Test
    fun parseBaseUrlOrNullRejectsNonHttpCredentialsInvalidHostsAndMalformedUrls() {
        val invalidInputs = listOf(
            "",
            "   ",
            "ftp://sera.example.com",
            "ws://sera.example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "mailto:user@example.com",
            "htps://sera.example.com",
            "http:/sera.example.com",
            "https:sera.example.com",
            "https//sera.example.com",
            "https:///sera.example.com",
            "//sera.example.com",
            "https://user:pass@sera.example.com",
            "https://user@sera.example.com",
            "https://:pass@sera.example.com",
            "https://@sera.example.com",
            "https://",
            "http://:8080",
            "https://bad host",
            "https://.example.com",
            "https://example.com.",
            "https://foo..bar",
            "https://-bad.example.com",
            "https://bad-.example.com",
            "https://foo_bar.example.com",
            "https://999.999.999.999",
            "https://example.com\\evil",
            "not-a-url",
            "http:8080",
        )
        for (input in invalidInputs) {
            assertNull("Expected null for: $input", SeraApiClient.parseBaseUrlOrNull(input))
        }
    }

    @Test
    fun resolveApiPathReturnsNullForInvalidBaseUrlInsteadOfSubstitutingDefault() {
        assertNull(SeraApiClient.resolveApiPath("https://user:pass@sera.example.com", "/api/thumb/tok"))
        assertNull(SeraApiClient.resolveApiPath("htps://typo.example.com", "/api/thumb/tok"))
        assertEquals(
            "$DEFAULT_SERVER_URL/api/thumb/tok",
            SeraApiClient.resolveApiPath("", "/api/thumb/tok"),
        )
        assertEquals(
            "https://sera.example.com/api/thumb/tok",
            SeraApiClient.resolveApiPath("https://sera.example.com/", "/api/thumb/tok"),
        )
    }

    @Test(timeout = 15_000)
    fun apiClientRejectsMalformedBaseUrlWithoutFallingBackToDefaultServer() = runBlocking {
        val client = SeraApiClient(sleeper = {})
        var caught: Throwable? = null
        try {
            client.fetchHealth("htps://typo.example.com")
        } catch (t: Throwable) {
            caught = t
        }
        assertTrue(caught is SeraApiException)
        val apiEx = caught as SeraApiException
        assertEquals(ErrorCodes.INVALID_URL, apiEx.apiError.code)
        assertFalse(apiEx.apiError.retryable)
    }

    @Test
    fun mainViewModelResolutionAllowsBlankDefaultAndRejectsTyposAndCredentials() {
        assertEquals(ServerUrlResolution.BlankDefault, MainViewModel.resolveServerUrlInput(""))
        assertEquals(ServerUrlResolution.BlankDefault, MainViewModel.resolveServerUrlInput("   "))
        assertEquals(
            ServerUrlResolution.Valid("https://sera.example.com"),
            MainViewModel.resolveServerUrlInput("https://sera.example.com/"),
        )
        val typoResult = MainViewModel.resolveServerUrlInput("htps://sera.example.com")
        assertTrue(typoResult is ServerUrlResolution.Invalid)
        val typoError = (typoResult as ServerUrlResolution.Invalid).error
        assertEquals(ErrorCodes.INVALID_URL, typoError.code)
        assertFalse(typoError.retryable)

        val credResult = MainViewModel.resolveServerUrlInput("https://user:pass@sera.example.com")
        assertTrue(credResult is ServerUrlResolution.Invalid)
        val credError = (credResult as ServerUrlResolution.Invalid).error
        assertEquals(ErrorCodes.INVALID_URL, credError.code)
        assertFalse(credError.retryable)
    }
}
