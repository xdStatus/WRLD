package com.wrld.player

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import org.json.JSONObject
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

/** Saves the user's private Worker token encrypted with Android Keystore. */
object CloudSecrets {
    private const val KEY_ALIAS = "wrld-cloud-token-v1"
    private const val PREFS = "wrld-cloud"
    private const val CIPHERTEXT = "worker_token_ciphertext"
    private const val NONCE = "worker_token_nonce"

    fun save(context: Context, token: String) {
        require(token.length in 32..512 && token.all { it.isLetterOrDigit() || it == '-' || it == '_' }) {
            "Enter a valid access key (at least 32 characters)."
        }
        write(context, token, CIPHERTEXT, NONCE)
    }

    private fun write(context: Context, value: String, cipherSlot: String, nonceSlot: String) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(KEY_ALIAS)) {
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(KeyGenParameterSpec.Builder(
                KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
             .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
             .setKeySize(256).build())
            generator.generateKey()
        }
        val key = store.getKey(KEY_ALIAS, null)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(cipherSlot, Base64.encodeToString(ciphertext, Base64.NO_WRAP))
            .putString(nonceSlot, Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .apply()
    }

    fun read(context: Context): String {
        val raw = readSlot(context, CIPHERTEXT, NONCE)
        return if (raw.startsWith("{")) try { JSONObject(raw).optString("token") } catch (_: Exception) { "" } else raw
    }

    fun saveGoogle(context: Context, session: JSONObject) {
        require(session.optString("token").matches(Regex("gacct_[a-f0-9]{64}")))
        require(session.optString("role") in setOf("owner", "guest"))
        write(context, JSONObject().put("token", session.getString("token"))
            .put("name", session.optString("name")).put("email", session.getString("email"))
            .put("role", session.getString("role")).toString(), CIPHERTEXT, NONCE)
    }

    fun googleProfile(context: Context): JSONObject? = try {
        val raw = JSONObject(readSlot(context, CIPHERTEXT, NONCE))
        if (!raw.optString("token").matches(Regex("gacct_[a-f0-9]{64}"))) null
        else JSONObject().put("name", raw.optString("name")).put("email", raw.optString("email")).put("role", raw.optString("role"))
    } catch (_: Exception) { null }

    fun clear(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .remove(CIPHERTEXT).remove(NONCE).apply()
        clearPendingConnection(context)
    }

    private fun readSlot(context: Context, cipherSlot: String, nonceSlot: String): String {
        return try {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val value = prefs.getString(cipherSlot, null) ?: return ""
            val nonce = prefs.getString(nonceSlot, null) ?: return ""
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val key = store.getKey(KEY_ALIAS, null) ?: return ""
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key,
                GCMParameterSpec(128, Base64.decode(nonce, Base64.NO_WRAP)))
            String(cipher.doFinal(Base64.decode(value, Base64.NO_WRAP)), Charsets.UTF_8)
        } catch (_: Exception) { "" }
    }

    // Each fresh device creates its own random, encrypted guest credential.
    // It is not authorized until an existing owner approves the request.
    fun readPendingConnection(context: Context): String =
        readSlot(context, "pending_connection_cipher", "pending_connection_nonce")

    fun pendingConnection(context: Context): String {
        val old = readPendingConnection(context)
        if (old.matches(Regex("guest_[a-f0-9]{64}"))) return old
        val bytes = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }
        val credential = "guest_" + bytes.joinToString("") { "%02x".format(it) }
        write(context, credential, "pending_connection_cipher", "pending_connection_nonce")
        return credential
    }

    fun clearPendingConnection(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .remove("pending_connection_cipher").remove("pending_connection_nonce").apply()
    }
}
