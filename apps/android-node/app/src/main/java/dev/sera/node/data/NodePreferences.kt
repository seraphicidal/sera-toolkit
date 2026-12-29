package dev.sera.node.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dev.sera.node.extractor.ALL_OTHER_PROVIDER_IDS
import dev.sera.node.model.NodeRole
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

enum class ThemePreference(val storageValue: String, val label: String) {
    LIGHT("light", "Light"),
    SYSTEM("system", "System"),
    DARK("dark", "Dark");

    companion object {
        fun fromStorage(raw: String?): ThemePreference {
            return entries.firstOrNull { it.storageValue == raw } ?: SYSTEM
        }
    }
}

data class NodeSettings(
    val apiBaseUrl: String = "",
    val nodeToken: String = "",
    val nodeId: String = "android-node",
    val nodeRole: NodeRole = NodeRole.BACKUP,
    val enableYoutube: Boolean = true,
    val enableInstagram: Boolean = true,
    val enableAllProviders: Boolean = true,
    val instagramSessionId: String = "",
    val youtubePlayerClients: String = "",
    val youtubePotProviderUrl: String = "",
    val redditClientId: String = "",
    val redditClientSecret: String = "",
    val allowCellular: Boolean = true,
    val allowWifi: Boolean = true,
    val onlyWhileCharging: Boolean = false,
    val autoStartOnBoot: Boolean = true,
    val autoUpdateApp: Boolean = true,
    val autoUpdateTools: Boolean = true,
    val preferredCapacity: Int = 2,
    val githubReleasesRepo: String = DEFAULT_GITHUB_REPO,
    val cachedProviderHotConfig: ProviderHotConfig? = null,
    val cachedManifestHash: String? = null,
    val lastUpdateCheckAt: Long = 0L,
    val lastAppUpdatePromptVersion: Int = 0,
    val serviceEnabled: Boolean = false,
    val userExplicitlyStopped: Boolean = false,
    val servicePaused: Boolean = false,
    val completedTasksCount: Long = 0L,
    val failedTasksCount: Long = 0L,
    val themePreference: ThemePreference = ThemePreference.SYSTEM,
    val hasUnreadableSecrets: Boolean = false,
    val unreadableSecretFields: Set<String> = emptySet(),
) {
    val isConfigured: Boolean
        get() = apiBaseUrl.isNotBlank() && nodeToken.isNotBlank()

    fun activeProviders(): List<String> = buildList {
        if (enableYoutube) add("youtube")
        if (enableInstagram) add("instagram")
        if (enableAllProviders) addAll(ALL_OTHER_PROVIDER_IDS)
    }

    fun toRuntimeConfig(
        workDirPath: String,
        isMeteredNetwork: Boolean = false,
    ): NodeRuntimeConfig {
        return NodeRuntimeConfig(
            apiBaseUrl = normalizeBaseUrl(apiBaseUrl),
            nodeToken = nodeToken.trim(),
            nodeId = nodeId.trim().ifEmpty { "android-node" }.take(64),
            providers = activeProviders(),
            networkClass = "residential",
            role = nodeRole,
            instagramSessionId = instagramSessionId.trim().ifEmpty { null },
            youtubePlayerClients = youtubePlayerClients.trim().ifEmpty { null },
            youtubePotProviderUrl = youtubePotProviderUrl.trim().ifEmpty { null },
            redditClientId = redditClientId.trim().ifEmpty { null },
            redditClientSecret = redditClientSecret.trim().ifEmpty { null },
            preferredCapacity = preferredCapacity.coerceIn(1, 8),
            workDirPath = workDirPath,
            isMeteredNetwork = isMeteredNetwork,
        )
    }

    companion object {
        const val DEFAULT_GITHUB_REPO = "seraphicidal/sera-toolkit"

        private fun isLocalHostPrefix(lower: String): Boolean {
            return lower.startsWith("localhost") ||
                lower.startsWith("127.0.0.1") ||
                lower.startsWith("10.0.2.2") ||
                lower.startsWith("[::1]")
        }

        fun normalizeBaseUrl(raw: String): String {
            var cleaned = raw.trim().trimEnd('/')
            if (cleaned.isEmpty()) return ""
            if (!cleaned.startsWith("http://", ignoreCase = true) &&
                !cleaned.startsWith("https://", ignoreCase = true)
            ) {
                val lower = cleaned.lowercase()
                cleaned = if (isLocalHostPrefix(lower)) "http://$cleaned" else "https://$cleaned"
            }
            if (cleaned.endsWith("/api", ignoreCase = true)) {
                cleaned = cleaned.dropLast(4).trimEnd('/')
            }
            return cleaned
        }

        fun normalizePotProviderUrl(raw: String): String {
            var cleaned = raw.trim().trimEnd('/')
            if (cleaned.isEmpty()) return ""
            if (!cleaned.startsWith("http://", ignoreCase = true) &&
                !cleaned.startsWith("https://", ignoreCase = true)
            ) {
                val lower = cleaned.lowercase()
                cleaned = if (isLocalHostPrefix(lower)) "http://$cleaned" else "https://$cleaned"
            }
            return cleaned
        }
    }
}

data class NodeSettingsDraft(
    val apiBaseUrl: String = "",
    val nodeToken: String = "",
    val nodeId: String = "android-node",
    val nodeRole: NodeRole = NodeRole.BACKUP,
    val enableYoutube: Boolean = true,
    val enableInstagram: Boolean = true,
    val enableAllProviders: Boolean = true,
    val instagramSessionId: String = "",
    val youtubePlayerClients: String = "",
    val youtubePotProviderUrl: String = "",
    val redditClientId: String = "",
    val redditClientSecret: String = "",
    val allowCellular: Boolean = true,
    val allowWifi: Boolean = true,
    val onlyWhileCharging: Boolean = false,
    val autoStartOnBoot: Boolean = true,
    val autoUpdateApp: Boolean = true,
    val autoUpdateTools: Boolean = true,
    val preferredCapacity: Int = 2,
    val githubReleasesRepo: String = NodeSettings.DEFAULT_GITHUB_REPO,
    val themePreference: ThemePreference = ThemePreference.SYSTEM,
)

private val Context.nodeDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "sera_node_prefs",
    corruptionHandler = ReplaceFileCorruptionHandler { emptyPreferences() },
)

class NodePreferences internal constructor(
    private val dataStore: DataStore<Preferences>,
    private val migrationScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
) {
    constructor(context: Context) : this(
        dataStore = context.applicationContext.nodeDataStore,
    )

    internal object Keys {
        val API_BASE_URL = stringPreferencesKey("api_base_url")
        val NODE_TOKEN = stringPreferencesKey("node_token")
        val NODE_ID = stringPreferencesKey("node_id")
        val NODE_ROLE = stringPreferencesKey("node_role")
        val ENABLE_YOUTUBE = booleanPreferencesKey("enable_youtube")
        val ENABLE_INSTAGRAM = booleanPreferencesKey("enable_instagram")
        val ENABLE_ALL_PROVIDERS = booleanPreferencesKey("enable_all_providers")
        val INSTAGRAM_SESSION_ID = stringPreferencesKey("instagram_session_id")
        val YOUTUBE_PLAYER_CLIENTS = stringPreferencesKey("youtube_player_clients")
        val YOUTUBE_POT_PROVIDER_URL = stringPreferencesKey("youtube_pot_provider_url")
        val REDDIT_CLIENT_ID = stringPreferencesKey("reddit_client_id")
        val REDDIT_CLIENT_SECRET = stringPreferencesKey("reddit_client_secret")
        val ALLOW_CELLULAR = booleanPreferencesKey("allow_cellular")
        val ALLOW_WIFI = booleanPreferencesKey("allow_wifi")
        val ONLY_WHILE_CHARGING = booleanPreferencesKey("only_while_charging")
        val AUTO_START_ON_BOOT = booleanPreferencesKey("auto_start_on_boot")
        val AUTO_UPDATE_APP = booleanPreferencesKey("auto_update_app")
        val AUTO_UPDATE_TOOLS = booleanPreferencesKey("auto_update_tools")
        val PREFERRED_CAPACITY = intPreferencesKey("preferred_capacity")
        val GITHUB_RELEASES_REPO = stringPreferencesKey("github_releases_repo")
        val CACHED_PROVIDER_HOT_CONFIG = stringPreferencesKey("cached_provider_hot_config")
        val CACHED_MANIFEST_HASH = stringPreferencesKey("cached_manifest_hash")
        val LAST_UPDATE_CHECK_AT = longPreferencesKey("last_update_check_at")
        val LAST_APP_UPDATE_PROMPT_VERSION = intPreferencesKey("last_app_update_prompt_version")
        val SERVICE_ENABLED = booleanPreferencesKey("service_enabled")
        val USER_EXPLICITLY_STOPPED = booleanPreferencesKey("user_explicitly_stopped")
        val SERVICE_PAUSED = booleanPreferencesKey("service_paused")
        val COMPLETED_TASKS_COUNT = longPreferencesKey("completed_tasks_count")
        val FAILED_TASKS_COUNT = longPreferencesKey("failed_tasks_count")
        val THEME_PREFERENCE = stringPreferencesKey("theme_preference")
    }

    @Volatile
    private var cachedHotConfigEntry: Pair<String, ProviderHotConfig?>? = null

    private val decryptedSecretCache = ConcurrentHashMap<String, String>()
    private val unreadableSecretCiphertexts = ConcurrentHashMap.newKeySet<String>()
    private val migrationMutex = Mutex()
    private val legacyMigrationInFlight = AtomicBoolean(false)

    private fun decodeHotConfig(rawHotConfig: String?): ProviderHotConfig? {
        if (rawHotConfig.isNullOrBlank()) return null
        val cached = cachedHotConfigEntry
        if (cached != null && cached.first == rawHotConfig) {
            return cached.second
        }
        val parsed = runCatching { SeraJson.decodeFromString<ProviderHotConfig>(rawHotConfig) }.getOrNull()
        cachedHotConfigEntry = rawHotConfig to parsed
        return parsed
    }

    private fun decryptSecretWithStatus(stored: String?): SecretDecryptResult =
        resolveDecryptedSecretWithStatus(stored, decryptedSecretCache, unreadableSecretCiphertexts)

    fun scheduleLegacyMigrationIfNeeded() {
        if (!SecretCipher.isKeyStoreAvailable()) return
        if (legacyMigrationInFlight.compareAndSet(false, true)) {
            migrationScope.launch {
                try {
                    migratePlaintextSecretsIfNeeded()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Throwable) {
                } finally {
                    legacyMigrationInFlight.set(false)
                }
            }
        }
    }

    companion object {
        const val FIELD_NODE_TOKEN = "node_token"
        const val FIELD_INSTAGRAM_SESSION_ID = "instagram_session_id"
        const val FIELD_REDDIT_CLIENT_SECRET = "reddit_client_secret"

        internal fun resolveDecryptedSecret(
            stored: String?,
            cache: MutableMap<String, String>,
            unreadableCiphertexts: MutableSet<String>? = null,
            decryptor: (String) -> String = SecretCipher::decrypt,
        ): String {
            if (stored.isNullOrEmpty()) return ""
            cache[stored]?.let { return it }
            val decrypted = decryptor(stored).trim()
            if (decrypted.isNotEmpty()) {
                unreadableCiphertexts?.remove(stored)
                if (cache.size > 32) {
                    cache.clear()
                }
                cache[stored] = decrypted
            } else if (SecretCipher.isEncrypted(stored) && unreadableCiphertexts != null) {
                if (unreadableCiphertexts.size > 32) {
                    unreadableCiphertexts.clear()
                }
                unreadableCiphertexts.add(stored)
            }
            return decrypted
        }

        internal fun resolveDecryptedSecretWithStatus(
            stored: String?,
            cache: MutableMap<String, String>,
            unreadableCiphertexts: MutableSet<String>? = null,
            decryptor: (String) -> SecretDecryptResult = SecretCipher::decryptWithStatus,
        ): SecretDecryptResult {
            if (stored.isNullOrEmpty()) {
                return SecretDecryptResult("", failed = false, isLegacyPlaintext = false)
            }
            if (!SecretCipher.isEncrypted(stored)) {
                val trimmed = stored.trim()
                return SecretDecryptResult(
                    value = trimmed,
                    failed = false,
                    isLegacyPlaintext = trimmed.isNotEmpty(),
                )
            }
            cache[stored]?.let { cached ->
                return SecretDecryptResult(
                    value = cached,
                    failed = false,
                    isLegacyPlaintext = false,
                )
            }
            val result = decryptor(stored)
            val trimmed = result.value.trim()
            if (!result.failed && trimmed.isNotEmpty()) {
                unreadableCiphertexts?.remove(stored)
                if (cache.size > 32) {
                    cache.clear()
                }
                cache[stored] = trimmed
                return SecretDecryptResult(
                    value = trimmed,
                    failed = false,
                    isLegacyPlaintext = false,
                )
            }
            if (result.failed && unreadableCiphertexts != null) {
                if (unreadableCiphertexts.size > 32) {
                    unreadableCiphertexts.clear()
                }
                unreadableCiphertexts.add(stored)
            }
            return SecretDecryptResult(
                value = if (result.failed) "" else trimmed,
                failed = result.failed,
                isLegacyPlaintext = false,
            )
        }

        internal fun resolveSecretForStorage(
            existingStored: String?,
            incomingPlaintext: String,
            unreadableCiphertexts: MutableSet<String>,
            decryptor: (String) -> SecretDecryptResult = SecretCipher::decryptWithStatus,
            encryptor: (String) -> String = SecretCipher::encryptNew,
        ): String {
            val trimmed = incomingPlaintext.trim()
            if (trimmed.isNotEmpty()) {
                val encrypted = encryptor(trimmed)
                if (!existingStored.isNullOrEmpty()) {
                    unreadableCiphertexts.remove(existingStored)
                }
                return encrypted
            }
            if (!existingStored.isNullOrEmpty() && SecretCipher.isEncrypted(existingStored)) {
                if (existingStored in unreadableCiphertexts || decryptor(existingStored).failed) {
                    return existingStored
                }
            }
            return ""
        }
    }

    private fun encryptSecret(plaintext: String): String {
        val trimmed = plaintext.trim()
        if (trimmed.isEmpty()) return ""
        return SecretCipher.encryptNew(trimmed)
    }

    val settings: Flow<NodeSettings> = dataStore.data.map { prefs ->
        val parsedHotConfig = decodeHotConfig(prefs[Keys.CACHED_PROVIDER_HOT_CONFIG])
        val nodeTokenResult = decryptSecretWithStatus(prefs[Keys.NODE_TOKEN])
        val instagramSessionResult = decryptSecretWithStatus(prefs[Keys.INSTAGRAM_SESSION_ID])
        val redditSecretResult = decryptSecretWithStatus(prefs[Keys.REDDIT_CLIENT_SECRET])

        val hasLegacyPlaintext =
            nodeTokenResult.isLegacyPlaintext ||
                instagramSessionResult.isLegacyPlaintext ||
                redditSecretResult.isLegacyPlaintext
        if (hasLegacyPlaintext && SecretCipher.isKeyStoreAvailable()) {
            scheduleLegacyMigrationIfNeeded()
        }

        val unreadableFields = buildSet {
            if (nodeTokenResult.failed) add(FIELD_NODE_TOKEN)
            if (instagramSessionResult.failed) add(FIELD_INSTAGRAM_SESSION_ID)
            if (redditSecretResult.failed) add(FIELD_REDDIT_CLIENT_SECRET)
        }

        NodeSettings(
            apiBaseUrl = NodeSettings.normalizeBaseUrl(prefs[Keys.API_BASE_URL].orEmpty()),
            nodeToken = nodeTokenResult.value,
            nodeId = prefs[Keys.NODE_ID]?.trim()?.ifEmpty { "android-node" }?.take(64) ?: "android-node",
            nodeRole = NodeRole.fromStorage(prefs[Keys.NODE_ROLE]),
            enableYoutube = prefs[Keys.ENABLE_YOUTUBE] ?: true,
            enableInstagram = prefs[Keys.ENABLE_INSTAGRAM] ?: true,
            enableAllProviders = prefs[Keys.ENABLE_ALL_PROVIDERS] ?: true,
            instagramSessionId = instagramSessionResult.value,
            youtubePlayerClients = prefs[Keys.YOUTUBE_PLAYER_CLIENTS].orEmpty().trim(),
            youtubePotProviderUrl = NodeSettings.normalizePotProviderUrl(
                prefs[Keys.YOUTUBE_POT_PROVIDER_URL].orEmpty(),
            ),
            redditClientId = prefs[Keys.REDDIT_CLIENT_ID].orEmpty().trim(),
            redditClientSecret = redditSecretResult.value,
            allowCellular = prefs[Keys.ALLOW_CELLULAR] ?: true,
            allowWifi = prefs[Keys.ALLOW_WIFI] ?: true,
            onlyWhileCharging = prefs[Keys.ONLY_WHILE_CHARGING] ?: false,
            autoStartOnBoot = prefs[Keys.AUTO_START_ON_BOOT] ?: true,
            autoUpdateApp = prefs[Keys.AUTO_UPDATE_APP] ?: true,
            autoUpdateTools = prefs[Keys.AUTO_UPDATE_TOOLS] ?: true,
            preferredCapacity = (prefs[Keys.PREFERRED_CAPACITY] ?: 2).coerceIn(1, 8),
            githubReleasesRepo = prefs[Keys.GITHUB_RELEASES_REPO]?.trim()?.ifEmpty { NodeSettings.DEFAULT_GITHUB_REPO }
                ?: NodeSettings.DEFAULT_GITHUB_REPO,
            cachedProviderHotConfig = parsedHotConfig,
            cachedManifestHash = prefs[Keys.CACHED_MANIFEST_HASH]?.trim()?.ifEmpty { null },
            lastUpdateCheckAt = prefs[Keys.LAST_UPDATE_CHECK_AT] ?: 0L,
            lastAppUpdatePromptVersion = prefs[Keys.LAST_APP_UPDATE_PROMPT_VERSION] ?: 0,
            serviceEnabled = prefs[Keys.SERVICE_ENABLED] ?: false,
            userExplicitlyStopped = prefs[Keys.USER_EXPLICITLY_STOPPED] ?: false,
            servicePaused = prefs[Keys.SERVICE_PAUSED] ?: false,
            completedTasksCount = prefs[Keys.COMPLETED_TASKS_COUNT] ?: 0L,
            failedTasksCount = prefs[Keys.FAILED_TASKS_COUNT] ?: 0L,
            themePreference = ThemePreference.fromStorage(prefs[Keys.THEME_PREFERENCE]),
            hasUnreadableSecrets = unreadableFields.isNotEmpty(),
            unreadableSecretFields = unreadableFields,
        )
    }

    suspend fun current(): NodeSettings = settings.first()

    suspend fun migratePlaintextSecretsIfNeeded(): Boolean {
        if (!SecretCipher.isKeyStoreAvailable()) return false
        return migrationMutex.withLock {
            var hadTransientFailure = false
            dataStore.edit { prefs ->
                for (key in listOf(Keys.NODE_TOKEN, Keys.INSTAGRAM_SESSION_ID, Keys.REDDIT_CLIENT_SECRET)) {
                    val raw = prefs[key]
                    if (!raw.isNullOrBlank() && !SecretCipher.isEncrypted(raw)) {
                        val trimmed = raw.trim()
                        val encrypted = try {
                            SecretCipher.encryptNew(trimmed)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: SecretCipherException) {
                            hadTransientFailure = true
                            null
                        }
                        if (encrypted != null && SecretCipher.isEncrypted(encrypted)) {
                            prefs[key] = encrypted
                            decryptedSecretCache[encrypted] = trimmed
                        }
                    }
                }
            }
            !hadTransientFailure
        }
    }

    suspend fun setThemePreference(preference: ThemePreference) {
        dataStore.edit { prefs ->
            prefs[Keys.THEME_PREFERENCE] = preference.storageValue
        }
    }

    suspend fun setServicePaused(paused: Boolean) {
        dataStore.edit { prefs ->
            prefs[Keys.SERVICE_PAUSED] = paused
        }
    }

    suspend fun saveConfiguration(draft: NodeSettingsDraft) {
        dataStore.edit { prefs ->
            prefs[Keys.API_BASE_URL] = NodeSettings.normalizeBaseUrl(draft.apiBaseUrl)
            prefs[Keys.NODE_TOKEN] = resolveSecretForStorage(
                existingStored = prefs[Keys.NODE_TOKEN],
                incomingPlaintext = draft.nodeToken,
                unreadableCiphertexts = unreadableSecretCiphertexts,
            )
            prefs[Keys.NODE_ID] = draft.nodeId.trim().ifEmpty { "android-node" }.take(64)
            prefs[Keys.NODE_ROLE] = draft.nodeRole.wireValue
            prefs[Keys.ENABLE_YOUTUBE] = draft.enableYoutube
            prefs[Keys.ENABLE_INSTAGRAM] = draft.enableInstagram
            prefs[Keys.ENABLE_ALL_PROVIDERS] = draft.enableAllProviders
            prefs[Keys.INSTAGRAM_SESSION_ID] = resolveSecretForStorage(
                existingStored = prefs[Keys.INSTAGRAM_SESSION_ID],
                incomingPlaintext = draft.instagramSessionId,
                unreadableCiphertexts = unreadableSecretCiphertexts,
            )
            prefs[Keys.YOUTUBE_PLAYER_CLIENTS] = draft.youtubePlayerClients.trim()
            prefs[Keys.YOUTUBE_POT_PROVIDER_URL] = NodeSettings.normalizePotProviderUrl(draft.youtubePotProviderUrl)
            prefs[Keys.REDDIT_CLIENT_ID] = draft.redditClientId.trim()
            prefs[Keys.REDDIT_CLIENT_SECRET] = resolveSecretForStorage(
                existingStored = prefs[Keys.REDDIT_CLIENT_SECRET],
                incomingPlaintext = draft.redditClientSecret,
                unreadableCiphertexts = unreadableSecretCiphertexts,
            )
            prefs[Keys.ALLOW_CELLULAR] = draft.allowCellular
            prefs[Keys.ALLOW_WIFI] = draft.allowWifi
            prefs[Keys.ONLY_WHILE_CHARGING] = draft.onlyWhileCharging
            prefs[Keys.AUTO_START_ON_BOOT] = draft.autoStartOnBoot
            prefs[Keys.AUTO_UPDATE_APP] = draft.autoUpdateApp
            prefs[Keys.AUTO_UPDATE_TOOLS] = draft.autoUpdateTools
            prefs[Keys.PREFERRED_CAPACITY] = draft.preferredCapacity.coerceIn(1, 8)
            prefs[Keys.GITHUB_RELEASES_REPO] = draft.githubReleasesRepo.trim().ifEmpty { NodeSettings.DEFAULT_GITHUB_REPO }
            prefs[Keys.THEME_PREFERENCE] = draft.themePreference.storageValue
        }
    }

    suspend fun applyImportedEnv(parsed: ParsedEnvConfig) {
        dataStore.edit { prefs ->
            parsed.apiBaseUrl?.let { prefs[Keys.API_BASE_URL] = NodeSettings.normalizeBaseUrl(it) }
            parsed.nodeToken?.takeIf { it.isNotBlank() }?.let { prefs[Keys.NODE_TOKEN] = encryptSecret(it) }
            parsed.nodeId?.let { prefs[Keys.NODE_ID] = it.trim().ifEmpty { "android-node" }.take(64) }
            parsed.nodeRole?.let { prefs[Keys.NODE_ROLE] = it.wireValue }
            parsed.enableYoutube?.let { prefs[Keys.ENABLE_YOUTUBE] = it }
            parsed.enableInstagram?.let { prefs[Keys.ENABLE_INSTAGRAM] = it }
            parsed.enableAllProviders?.let { prefs[Keys.ENABLE_ALL_PROVIDERS] = it }
            parsed.instagramSessionId?.takeIf { it.isNotBlank() }?.let {
                prefs[Keys.INSTAGRAM_SESSION_ID] = encryptSecret(it)
            }
            parsed.youtubePlayerClients?.takeIf { it.isNotBlank() }?.let {
                prefs[Keys.YOUTUBE_PLAYER_CLIENTS] = it.trim()
            }
            parsed.youtubePotProviderUrl?.takeIf { it.isNotBlank() }?.let {
                prefs[Keys.YOUTUBE_POT_PROVIDER_URL] = NodeSettings.normalizePotProviderUrl(it)
            }
            parsed.redditClientId?.takeIf { it.isNotBlank() }?.let {
                prefs[Keys.REDDIT_CLIENT_ID] = it.trim()
            }
            parsed.redditClientSecret?.takeIf { it.isNotBlank() }?.let {
                prefs[Keys.REDDIT_CLIENT_SECRET] = encryptSecret(it)
            }
            parsed.preferredCapacity?.let { prefs[Keys.PREFERRED_CAPACITY] = it.coerceIn(1, 8) }
            parsed.allowCellular?.let { prefs[Keys.ALLOW_CELLULAR] = it }
            parsed.allowWifi?.let { prefs[Keys.ALLOW_WIFI] = it }
            parsed.onlyWhileCharging?.let { prefs[Keys.ONLY_WHILE_CHARGING] = it }
            parsed.githubReleasesRepo?.takeIf { it.isNotBlank() }?.let {
                prefs[Keys.GITHUB_RELEASES_REPO] = it.trim()
            }
        }
    }

    suspend fun saveManifestCache(hash: String, hotConfig: ProviderHotConfig) {
        val serialized = SeraJson.encodeToString(hotConfig)
        cachedHotConfigEntry = serialized to hotConfig
        dataStore.edit { prefs ->
            prefs[Keys.CACHED_MANIFEST_HASH] = hash
            prefs[Keys.CACHED_PROVIDER_HOT_CONFIG] = serialized
        }
    }

    suspend fun setLastUpdateCheckAt(timestampMs: Long) {
        dataStore.edit { prefs ->
            prefs[Keys.LAST_UPDATE_CHECK_AT] = timestampMs
        }
    }

    suspend fun setLastAppUpdatePromptVersion(versionCode: Int) {
        dataStore.edit { prefs ->
            prefs[Keys.LAST_APP_UPDATE_PROMPT_VERSION] = versionCode
        }
    }

    suspend fun setServiceEnabled(enabled: Boolean, explicitStop: Boolean = false) {
        dataStore.edit { prefs ->
            prefs[Keys.SERVICE_ENABLED] = enabled
            prefs[Keys.USER_EXPLICITLY_STOPPED] = explicitStop
            if (!enabled) {
                prefs[Keys.SERVICE_PAUSED] = false
            }
        }
    }

    suspend fun recordTaskCompleted() {
        dataStore.edit { prefs ->
            prefs[Keys.COMPLETED_TASKS_COUNT] = (prefs[Keys.COMPLETED_TASKS_COUNT] ?: 0L) + 1L
        }
    }

    suspend fun recordTaskFailed() {
        dataStore.edit { prefs ->
            prefs[Keys.FAILED_TASKS_COUNT] = (prefs[Keys.FAILED_TASKS_COUNT] ?: 0L) + 1L
        }
    }
}
