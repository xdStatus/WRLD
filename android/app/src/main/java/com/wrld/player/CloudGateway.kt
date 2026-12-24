package com.wrld.player
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URL
import javax.net.ssl.HttpsURLConnection

/** Device authorization transport. Credentials never enter the WebView or APK source. */
internal object CloudGateway {
    private val guestPattern = Regex("guest_[a-f0-9]{64}")
    private val profilePattern = Regex("[a-f0-9]{32}")
    private fun request(endpoint: String, method: String, token: String?, body: JSONObject? = null): JSONObject {
        require(endpoint in setOf("/api/connect", "/api/connect/requests", "/api/connect/decision", "/api/invites/revoke", "/api/auth/google/challenge", "/api/auth/google/signin", "/api/auth/google/logout"))
        val connection = URL(CloudLibrary.BASE_URL + endpoint).openConnection() as HttpsURLConnection
        connection.connectTimeout = 7000
        connection.readTimeout = 12000
        connection.instanceFollowRedirects = false
        connection.requestMethod = method
        if (!token.isNullOrBlank()) connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Accept", "application/json")
        try {
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val status = connection.responseCode
            if (status !in 200..299) throw IllegalStateException(when (status) {
                401, 403 -> "Cloud access rejected."
                404, 405 -> "This cloud feature has not been deployed yet."
                409 -> "This Google account or existing profile is already linked."
                410 -> "Sign-in expired. Please try again."
                503 -> "Google Sign-In or WRLD Cloud is not available yet."
                429 -> "Too many connection requests. Try again later."
                else -> "Cloud request unavailable (HTTP $status)."
            })
            val bytes = connection.inputStream.use { stream ->
                val out = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val n = stream.read(buffer)
                    if (n < 0) break
                    if (out.size() + n > 150000) throw IllegalStateException("Cloud response too large")
                    out.write(buffer, 0, n)
                }
                out.toByteArray()
            }
            return JSONObject(String(bytes, Charsets.UTF_8))
        } finally { connection.disconnect() }
    }
    fun googleChallenge(): JSONObject = request("/api/auth/google/challenge", "POST", null)
    fun signInGoogle(idToken: String, nonce: String, legacy: String?): JSONObject =
        request("/api/auth/google/signin", "POST", legacy, JSONObject().put("idToken", idToken).put("nonce", nonce))
    fun signOutGoogle(token: String) { request("/api/auth/google/logout", "POST", token) }

    data class Connection(val status: String, val deviceCode: String = "")

    fun connect(credential: String, label: String?, create: Boolean): Connection {
        require(guestPattern.matches(credential))
        val response = request("/api/connect", if (create) "POST" else "GET", credential,
            if (create) JSONObject().put("label", label ?: "Android device") else null)
        val status = response.optString("status")
        require(status in setOf("pending", "approved", "declined", "expired", "revoked", "not_requested")) {
            "Invalid connection response."
        }
        val code = response.optString("deviceCode")
        if (status == "pending") require(code.matches(Regex("[A-F0-9]{8}"))) { "Invalid device code." }
        if (status == "approved") require(response.optString("role") == "guest" &&
            profilePattern.matches(response.optString("profile"))) { "Invalid approval response." }
        return Connection(status, code)
    }

    fun guests(token: String): JSONObject = request("/api/connect/requests", "GET", token)

    fun decide(token: String, profile: String, approve: Boolean) {
        require(profilePattern.matches(profile))
        request("/api/connect/decision", "POST", token, JSONObject().put("profile", profile).put("approve", approve))
    }

    fun revoke(token: String, profile: String) {
        require(profilePattern.matches(profile))
        request("/api/invites/revoke", "POST", token, JSONObject().put("profile", profile))
    }
}
