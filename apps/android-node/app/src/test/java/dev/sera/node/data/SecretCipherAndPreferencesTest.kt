package dev.sera.node.data

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import dev.sera.node.model.NodeRole
import dev.sera.node.ui.NodeViewModel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.KeyStoreException
import java.security.UnrecoverableKeyException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

class SecretCipherAndPreferencesTest {
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("sera-secret-cipher-test").toFile()
    }

    @After
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    private fun generateAesKey(): SecretKey =
        KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    private fun fakeAndroidBackend(
        keySupplier: () -> SecretKey,
        available: Boolean = true,
    ): SecretCipher.Backend = object : SecretCipher.Backend {
        override fun isAndroidRuntime(): Boolean = true
        override fun isKeyStoreAvailable(): Boolean = available
        override fun getOrCreateKey(): SecretKey = keySupplier()
        override fun useKeystoreIv(): Boolean = false
    }

    @Test
    fun encryptsSecretsStartingWithCipherPrefixInsteadOfBypassing() {
        val key = generateAesKey()
        val rawSecret = "enc:v1:literal-user-token"

        val encrypted = SecretCipher.encryptWithKey(rawSecret, key)
        assertTrue(SecretCipher.isEncrypted(encrypted))
        assertNotEquals(rawSecret, encrypted)

        val decrypted = SecretCipher.decryptWithKey(encrypted, key)
        assertFalse(decrypted.failed)
        assertFalse(decrypted.isLegacyPlaintext)
        assertEquals(rawSecret, decrypted.value)

        SecretCipher.withBackendForTesting(fakeAndroidBackend({ key })) {
            val viaEncryptNew = SecretCipher.encryptNew(rawSecret)
            assertTrue(SecretCipher.isEncrypted(viaEncryptNew))
            assertNotEquals(rawSecret, viaEncryptNew)
            val viaDecrypt = SecretCipher.decryptWithStatus(viaEncryptNew)
            assertFalse(viaDecrypt.failed)
            assertEquals(rawSecret, viaDecrypt.value)
        }
    }

    @Test
    fun failsLoudlyInsteadOfReturningCleartextWhenCipherOrKeystoreFailsOnAndroid() {
        val invalidKey = SecretKeySpec(byteArrayOf(1, 2, 3), "AES")
        assertThrows(SecretCipherException::class.java) {
            SecretCipher.encryptWithKey("top-secret-token", invalidKey)
        }

        val failingKeystoreBackend = fakeAndroidBackend(
            keySupplier = { throw KeyStoreException("OEM Keystore locked") },
            available = true,
        )
        SecretCipher.withBackendForTesting(failingKeystoreBackend) {
            assertThrows(SecretCipherException::class.java) {
                SecretCipher.encrypt("top-secret-token")
            }
            assertThrows(SecretCipherException::class.java) {
                SecretCipher.encryptNew("top-secret-token")
            }
        }

        val brokenAndroidNoProvider = fakeAndroidBackend(
            keySupplier = { throw KeyStoreException("Provider missing") },
            available = false,
        )
        SecretCipher.withBackendForTesting(brokenAndroidNoProvider) {
            assertThrows(SecretCipherException::class.java) {
                SecretCipher.encrypt("top-secret-token")
            }
        }
    }

    @Test
    fun readsLegacyPlaintextAndTriggersOneTimeReEncryptionWithoutDoubleEncrypting() = runTest {
        val key = generateAesKey()
        val dsScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val migrationScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val dataStore = PreferenceDataStoreFactory.create(
                scope = dsScope,
                produceFile = { File(tempDir, "legacy-upgrade.preferences_pb") },
            )
            dataStore.edit { prefs ->
                prefs[NodePreferences.Keys.API_BASE_URL] = "https://api.example.com"
                prefs[NodePreferences.Keys.NODE_TOKEN] = "legacy-plaintext-node-token"
                prefs[NodePreferences.Keys.INSTAGRAM_SESSION_ID] = "legacy-ig-session"
                prefs[NodePreferences.Keys.REDDIT_CLIENT_SECRET] = "legacy-reddit-secret"
            }

            SecretCipher.withBackendForTestingSuspend(fakeAndroidBackend({ key })) {
                val preferences = NodePreferences(dataStore, migrationScope)
                val initial = preferences.current()
                assertEquals("legacy-plaintext-node-token", initial.nodeToken)
                assertEquals("legacy-ig-session", initial.instagramSessionId)
                assertEquals("legacy-reddit-secret", initial.redditClientSecret)
                assertFalse(initial.hasUnreadableSecrets)

                var migratedRawToken: String? = null
                repeat(40) {
                    val raw = dataStore.data.first()[NodePreferences.Keys.NODE_TOKEN]
                    if (raw != null && SecretCipher.isEncrypted(raw)) {
                        migratedRawToken = raw
                        return@repeat
                    }
                    delay(25L)
                }
                assertNotNull("Expected one-time automatic re-encryption on read", migratedRawToken)
                assertNotEquals("legacy-plaintext-node-token", migratedRawToken)

                val rawPrefsAfter = dataStore.data.first()
                val rawIg = rawPrefsAfter[NodePreferences.Keys.INSTAGRAM_SESSION_ID]!!
                val rawReddit = rawPrefsAfter[NodePreferences.Keys.REDDIT_CLIENT_SECRET]!!
                assertTrue(SecretCipher.isEncrypted(rawIg))
                assertTrue(SecretCipher.isEncrypted(rawReddit))

                preferences.migratePlaintextSecretsIfNeeded()
                val rawAfterSecondMigration = dataStore.data.first()
                assertEquals(migratedRawToken, rawAfterSecondMigration[NodePreferences.Keys.NODE_TOKEN])

                val afterRead = preferences.current()
                assertEquals("legacy-plaintext-node-token", afterRead.nodeToken)
                assertEquals("legacy-ig-session", afterRead.instagramSessionId)
                assertEquals("legacy-reddit-secret", afterRead.redditClientSecret)
                assertFalse(afterRead.hasUnreadableSecrets)
            }
        } finally {
            migrationScope.cancel()
            dsScope.cancel()
        }
    }

    @Test
    fun savesPrefixedSecretEncryptedAndHandlesKeystoreResetRePairCleanly() = runTest {
        val activeKey = AtomicReference(generateAesKey())
        val failKeyLookup = AtomicReference(false)
        val backend = fakeAndroidBackend(
            keySupplier = {
                if (failKeyLookup.get()) {
                    throw KeyStoreException("Keystore temporarily unavailable")
                }
                activeKey.get()
            },
        )
        val dsScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val migrationScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val dataStore = PreferenceDataStoreFactory.create(
                scope = dsScope,
                produceFile = { File(tempDir, "repair-flow.preferences_pb") },
            )
            SecretCipher.withBackendForTestingSuspend(backend) {
                val preferences = NodePreferences(dataStore, migrationScope)
                val prefixedToken = "enc:v1:operator-provided-secret"

                preferences.saveConfiguration(
                    NodeSettingsDraft(
                        apiBaseUrl = "https://api.example.com",
                        nodeToken = prefixedToken,
                        nodeId = "pixel-1",
                        nodeRole = NodeRole.BACKUP,
                        enableYoutube = true,
                        enableInstagram = true,
                        enableAllProviders = true,
                        instagramSessionId = "",
                        youtubePlayerClients = "",
                        youtubePotProviderUrl = "",
                        redditClientId = "",
                        redditClientSecret = "",
                        allowCellular = true,
                        allowWifi = true,
                        onlyWhileCharging = false,
                        autoStartOnBoot = true,
                        autoUpdateApp = true,
                        autoUpdateTools = true,
                        preferredCapacity = 2,
                        githubReleasesRepo = NodeSettings.DEFAULT_GITHUB_REPO,
                        themePreference = ThemePreference.SYSTEM,
                    ),
                )

                val storedCiphertext = dataStore.data.first()[NodePreferences.Keys.NODE_TOKEN]!!
                assertTrue(SecretCipher.isEncrypted(storedCiphertext))
                assertNotEquals(prefixedToken, storedCiphertext)
                assertEquals(prefixedToken, preferences.current().nodeToken)

                failKeyLookup.set(true)
                var saveFailed = false
                try {
                    preferences.saveConfiguration(
                        NodeSettingsDraft(
                            apiBaseUrl = "https://api.example.com",
                            nodeToken = "should-never-write-plaintext",
                            nodeId = "pixel-1",
                            nodeRole = NodeRole.BACKUP,
                            enableYoutube = true,
                            enableInstagram = true,
                            enableAllProviders = true,
                            instagramSessionId = "",
                            youtubePlayerClients = "",
                            youtubePotProviderUrl = "",
                            redditClientId = "",
                            redditClientSecret = "",
                            allowCellular = true,
                            allowWifi = true,
                            onlyWhileCharging = false,
                            autoStartOnBoot = true,
                            autoUpdateApp = true,
                            autoUpdateTools = true,
                            preferredCapacity = 2,
                            githubReleasesRepo = NodeSettings.DEFAULT_GITHUB_REPO,
                            themePreference = ThemePreference.SYSTEM,
                        ),
                    )
                } catch (_: SecretCipherException) {
                    saveFailed = true
                }
                assertTrue(saveFailed)
                assertEquals(storedCiphertext, dataStore.data.first()[NodePreferences.Keys.NODE_TOKEN])

                failKeyLookup.set(false)
                activeKey.set(generateAesKey())
                val freshPrefsAfterReset = NodePreferences(dataStore, migrationScope)
                val afterReset = freshPrefsAfterReset.current()
                assertEquals("", afterReset.nodeToken)
                assertFalse(afterReset.isConfigured)
                assertTrue(afterReset.hasUnreadableSecrets)
                assertEquals(setOf(NodePreferences.FIELD_NODE_TOKEN), afterReset.unreadableSecretFields)

                val rePairState = NodeViewModel.resolveSecretStorageState(afterReset.unreadableSecretFields)
                assertTrue(rePairState.requiresRePair)
                assertNotNull(rePairState.message)
                assertTrue(rePairState.message!!.contains("re-pair", ignoreCase = true))

                freshPrefsAfterReset.saveConfiguration(
                    NodeSettingsDraft(
                        apiBaseUrl = "https://api.example.com",
                        nodeToken = "",
                        nodeId = "pixel-renamed",
                        nodeRole = NodeRole.PRIMARY,
                        enableYoutube = true,
                        enableInstagram = true,
                        enableAllProviders = true,
                        instagramSessionId = "",
                        youtubePlayerClients = "",
                        youtubePotProviderUrl = "",
                        redditClientId = "",
                        redditClientSecret = "",
                        allowCellular = true,
                        allowWifi = true,
                        onlyWhileCharging = false,
                        autoStartOnBoot = true,
                        autoUpdateApp = true,
                        autoUpdateTools = true,
                        preferredCapacity = 4,
                        githubReleasesRepo = NodeSettings.DEFAULT_GITHUB_REPO,
                        themePreference = ThemePreference.DARK,
                    ),
                )
                assertEquals(storedCiphertext, dataStore.data.first()[NodePreferences.Keys.NODE_TOKEN])

                freshPrefsAfterReset.saveConfiguration(
                    NodeSettingsDraft(
                        apiBaseUrl = "https://api.example.com",
                        nodeToken = "repaired-node-token",
                        nodeId = "pixel-renamed",
                        nodeRole = NodeRole.PRIMARY,
                        enableYoutube = true,
                        enableInstagram = true,
                        enableAllProviders = true,
                        instagramSessionId = "",
                        youtubePlayerClients = "",
                        youtubePotProviderUrl = "",
                        redditClientId = "",
                        redditClientSecret = "",
                        allowCellular = true,
                        allowWifi = true,
                        onlyWhileCharging = false,
                        autoStartOnBoot = true,
                        autoUpdateApp = true,
                        autoUpdateTools = true,
                        preferredCapacity = 4,
                        githubReleasesRepo = NodeSettings.DEFAULT_GITHUB_REPO,
                        themePreference = ThemePreference.DARK,
                    ),
                )
                val recovered = freshPrefsAfterReset.current()
                assertEquals("repaired-node-token", recovered.nodeToken)
                assertTrue(recovered.isConfigured)
                assertFalse(recovered.hasUnreadableSecrets)
                assertTrue(recovered.unreadableSecretFields.isEmpty())

                val clearedState = NodeViewModel.resolveSecretStorageState(recovered.unreadableSecretFields)
                assertFalse(clearedState.requiresRePair)
                assertNull(clearedState.message)
            }
        } finally {
            migrationScope.cancel()
            dsScope.cancel()
        }
    }

    @Test
    fun regeneratesCorruptedKeyOnEncryptAndRetriesLegacyMigrationAfterTransientFailure() = runTest {
        val originalKey = generateAesKey()
        val freshKey = generateAesKey()
        val oldCiphertext = SecretCipher.encryptWithKey("old-secret", originalKey)
        val regeneratedCount = AtomicInteger(0)

        val corruptedKeyBackend = object : SecretCipher.Backend {
            override fun isAndroidRuntime(): Boolean = true
            override fun isKeyStoreAvailable(): Boolean = true
            override fun getOrCreateKey(): SecretKey {
                if (regeneratedCount.get() == 0) {
                    throw UnrecoverableKeyException("Corrupted alias")
                }
                return freshKey
            }

            override fun regenerateKey(): SecretKey {
                regeneratedCount.incrementAndGet()
                return freshKey
            }

            override fun useKeystoreIv(): Boolean = false
        }

        SecretCipher.withBackendForTesting(corruptedKeyBackend) {
            val decryptFailed = SecretCipher.decryptWithStatus(oldCiphertext)
            assertTrue(decryptFailed.failed)
            assertEquals("", decryptFailed.value)

            val encryptedWithFresh = SecretCipher.encrypt("new-secret-value")
            assertEquals(1, regeneratedCount.get())
            assertTrue(SecretCipher.isEncrypted(encryptedWithFresh))
            val decryptedNew = SecretCipher.decryptWithStatus(encryptedWithFresh)
            assertFalse(decryptedNew.failed)
            assertEquals("new-secret-value", decryptedNew.value)
        }

        val failEncrypt = AtomicReference(true)
        val transientBackend = fakeAndroidBackend(
            keySupplier = {
                if (failEncrypt.get()) {
                    throw KeyStoreException("Keystore locked during boot")
                }
                freshKey
            },
        )
        val dsScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val migrationScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val dataStore = PreferenceDataStoreFactory.create(
                scope = dsScope,
                produceFile = { File(tempDir, "retry-migration.preferences_pb") },
            )
            dataStore.edit { prefs ->
                prefs[NodePreferences.Keys.NODE_TOKEN] = "legacy-boot-token"
            }

            SecretCipher.withBackendForTestingSuspend(transientBackend) {
                val prefs = NodePreferences(dataStore, migrationScope)
                assertEquals("legacy-boot-token", prefs.current().nodeToken)
                delay(150L)
                assertEquals("legacy-boot-token", dataStore.data.first()[NodePreferences.Keys.NODE_TOKEN])

                failEncrypt.set(false)
                assertEquals("legacy-boot-token", prefs.current().nodeToken)
                var migrated: String? = null
                repeat(40) {
                    val raw = dataStore.data.first()[NodePreferences.Keys.NODE_TOKEN]
                    if (raw != null && SecretCipher.isEncrypted(raw)) {
                        migrated = raw
                        return@repeat
                    }
                    delay(25L)
                }
                assertNotNull(migrated)
                assertEquals("legacy-boot-token", prefs.current().nodeToken)
            }
        } finally {
            migrationScope.cancel()
            dsScope.cancel()
        }
    }
}
