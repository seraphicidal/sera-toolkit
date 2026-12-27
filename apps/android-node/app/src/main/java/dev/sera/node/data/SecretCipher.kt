package dev.sera.node.data

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.security.InvalidKeyException
import java.security.KeyStore
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class SecretCipherException(
    message: String,
    cause: Throwable? = null,
) : IllegalStateException(message, cause)

data class SecretDecryptResult(
    val value: String,
    val failed: Boolean,
    val isLegacyPlaintext: Boolean = false,
)

object SecretCipher {
    private const val PREFIX = "enc:v1:"
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "sera_node_secrets_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_LENGTH_BYTES = 12
    private const val TAG_LENGTH_BITS = 128

    internal interface Backend {
        fun isAndroidRuntime(): Boolean
        fun isKeyStoreAvailable(): Boolean
        fun getOrCreateKey(): SecretKey
        fun regenerateKey(): SecretKey = getOrCreateKey()
        fun useKeystoreIv(): Boolean = true
    }

    private val lock = Any()
    private val secureRandom = SecureRandom()

    private val defaultBackend: Backend = object : Backend {
        override fun isAndroidRuntime(): Boolean =
            isKeyStoreAvailable() ||
                Build.VERSION.SDK_INT != 0 ||
                System.getProperty("java.vm.name")?.contains("Dalvik", ignoreCase = true) == true ||
                System.getProperty("java.runtime.name")?.contains("Android", ignoreCase = true) == true

        override fun isKeyStoreAvailable(): Boolean = runCatching {
            KeyStore.getInstance(ANDROID_KEYSTORE)
            true
        }.getOrDefault(false)

        override fun getOrCreateKey(): SecretKey = synchronized(lock) {
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = try {
                ks.getKey(KEY_ALIAS, null) as? SecretKey
            } catch (_: UnrecoverableKeyException) {
                deleteKeyLocked(ks)
                null
            } catch (_: KeyPermanentlyInvalidatedException) {
                deleteKeyLocked(ks)
                null
            } catch (_: InvalidKeyException) {
                deleteKeyLocked(ks)
                null
            }
            existing ?: generateFreshKey()
        }

        override fun regenerateKey(): SecretKey = synchronized(lock) {
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            deleteKeyLocked(ks)
            generateFreshKey()
        }

        private fun deleteKeyLocked(ks: KeyStore) {
            runCatching {
                if (ks.containsAlias(KEY_ALIAS)) {
                    ks.deleteEntry(KEY_ALIAS)
                }
            }
        }

        private fun generateFreshKey(): SecretKey {
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            val spec = KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
            generator.init(spec)
            return generator.generateKey()
        }
    }

    @Volatile
    private var activeBackend: Backend = defaultBackend

    internal fun <T> withBackendForTesting(backend: Backend, block: () -> T): T {
        val previous = swapBackend(backend)
        return try {
            block()
        } finally {
            swapBackend(previous)
        }
    }

    internal suspend fun <T> withBackendForTestingSuspend(backend: Backend, block: suspend () -> T): T {
        val previous = swapBackend(backend)
        return try {
            block()
        } finally {
            swapBackend(previous)
        }
    }

    private fun swapBackend(backend: Backend): Backend = synchronized(lock) {
        val previous = activeBackend
        activeBackend = backend
        previous
    }

    fun isEncrypted(stored: String): Boolean = stored.startsWith(PREFIX)

    fun isKeyStoreAvailable(): Boolean = activeBackend.isKeyStoreAvailable()

    fun encryptNew(plaintext: String): String = encrypt(plaintext)

    fun encrypt(plaintext: String): String {
        if (plaintext.isEmpty()) return ""
        val backend = activeBackend
        if (!backend.isAndroidRuntime() && !backend.isKeyStoreAvailable()) {
            if (isJvmTestEnvironment()) {
                return plaintext
            }
            throw SecretCipherException("Android Keystore is unavailable outside JVM test mode")
        }
        val key = try {
            backend.getOrCreateKey()
        } catch (error: SecretCipherException) {
            throw error
        } catch (error: Exception) {
            if (isRecoverableKeyFailure(error)) {
                try {
                    backend.regenerateKey()
                } catch (regenError: SecretCipherException) {
                    throw regenError
                } catch (regenError: Exception) {
                    throw SecretCipherException("Failed to regenerate Android Keystore key", regenError)
                }
            } else {
                throw SecretCipherException("Failed to obtain Android Keystore key", error)
            }
        }
        return try {
            encryptWithKey(plaintext, key, useKeystoreIv = backend.useKeystoreIv())
        } catch (error: SecretCipherException) {
            if (isRecoverableKeyFailure(error.cause)) {
                val freshKey = try {
                    backend.regenerateKey()
                } catch (regenError: SecretCipherException) {
                    throw regenError
                } catch (regenError: Exception) {
                    throw SecretCipherException("Failed to regenerate Android Keystore key", regenError)
                }
                encryptWithKey(plaintext, freshKey, useKeystoreIv = backend.useKeystoreIv())
            } else {
                throw error
            }
        }
    }

    private fun isRecoverableKeyFailure(error: Throwable?): Boolean {
        var current = error
        var depth = 0
        while (current != null && depth < 4) {
            if (
                current is UnrecoverableKeyException ||
                current is KeyPermanentlyInvalidatedException ||
                current is InvalidKeyException
            ) {
                return true
            }
            current = current.cause
            depth += 1
        }
        return false
    }

    fun decrypt(stored: String): String = decryptWithStatus(stored).value

    fun decryptWithStatus(stored: String): SecretDecryptResult {
        if (stored.isEmpty()) return SecretDecryptResult("", failed = false, isLegacyPlaintext = false)
        if (!isEncrypted(stored)) {
            return SecretDecryptResult(stored, failed = false, isLegacyPlaintext = true)
        }
        val backend = activeBackend
        if (!backend.isKeyStoreAvailable()) {
            return SecretDecryptResult("", failed = true, isLegacyPlaintext = false)
        }
        for (attempt in 1..2) {
            val key = runCatching { backend.getOrCreateKey() }.getOrNull() ?: continue
            val result = decryptWithKey(stored, key)
            if (!result.failed) return result
        }
        return SecretDecryptResult("", failed = true, isLegacyPlaintext = false)
    }

    internal fun encryptWithKey(
        plaintext: String,
        key: SecretKey,
        useKeystoreIv: Boolean = false,
    ): String {
        if (plaintext.isEmpty()) return ""
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            val iv = if (useKeystoreIv) {
                cipher.init(Cipher.ENCRYPT_MODE, key)
                cipher.iv ?: throw SecretCipherException("Keystore cipher did not provide an IV")
            } else {
                ByteArray(IV_LENGTH_BYTES).also { secureRandom.nextBytes(it) }.also { generatedIv ->
                    cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_LENGTH_BITS, generatedIv))
                }
            }
            if (iv.size != IV_LENGTH_BYTES) {
                throw SecretCipherException("Unexpected GCM IV length: ${iv.size}")
            }
            val encrypted = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(iv.size + encrypted.size)
            System.arraycopy(iv, 0, combined, 0, iv.size)
            System.arraycopy(encrypted, 0, combined, iv.size, encrypted.size)
            PREFIX + Base64.getEncoder().encodeToString(combined)
        } catch (error: SecretCipherException) {
            throw error
        } catch (error: Exception) {
            throw SecretCipherException("Failed to encrypt secret", error)
        }
    }

    internal fun decryptWithKey(stored: String, key: SecretKey): SecretDecryptResult {
        if (stored.isEmpty()) return SecretDecryptResult("", failed = false, isLegacyPlaintext = false)
        if (!isEncrypted(stored)) {
            return SecretDecryptResult(stored, failed = false, isLegacyPlaintext = true)
        }
        val payload = try {
            Base64.getDecoder().decode(stored.removePrefix(PREFIX))
        } catch (_: Exception) {
            return SecretDecryptResult("", failed = true, isLegacyPlaintext = false)
        }
        if (payload.size <= IV_LENGTH_BYTES) {
            return SecretDecryptResult("", failed = true, isLegacyPlaintext = false)
        }
        val iv = payload.copyOfRange(0, IV_LENGTH_BYTES)
        val ciphertext = payload.copyOfRange(IV_LENGTH_BYTES, payload.size)
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_LENGTH_BITS, iv))
            SecretDecryptResult(
                value = String(cipher.doFinal(ciphertext), Charsets.UTF_8),
                failed = false,
                isLegacyPlaintext = false,
            )
        } catch (_: Exception) {
            SecretDecryptResult("", failed = true, isLegacyPlaintext = false)
        }
    }

    private fun isJvmTestEnvironment(): Boolean = runCatching {
        Class.forName("org.junit.Test")
        true
    }.getOrDefault(false)
}
