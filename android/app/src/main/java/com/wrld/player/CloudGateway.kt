package com.wrld.player
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URL
import javax.net.ssl.HttpsURLConnection

/** Metadata and invitation transport. Credentials never enter the WebView or APK source. */
internal object CloudGateway {
    private val codePattern = Regex("[a-f0-9]{64}")
    private val guestPattern = Regex("guest_[a-f0-9]{64}")
    private val profilePattern = Regex("[a-f0-9]{32}")
    private fun request(endpoint: String, method: String, token: String?, body: JSONObject? = null): JSONObject {
        require(endpoint in setOf("/api/invites", "/api/invites/revoke", "/api/invite/redeem"))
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
                410 -> "This invitation expired, was used, or was revoked."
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
    fun createInvite(token: String): String {
        val result = request("/api/invites", "POST", token, JSONObject())
        val code = result.optString("code")
        require(codePattern.matches(code)) { "Invalid invitation response." }
        return CloudLibrary.BASE_URL + "/join/" + code
    }
    fun redeemInvite(code: String, credential: String) {
        require(codePattern.matches(code) && guestPattern.matches(credential))
        val response = request("/api/invite/redeem", "POST", null,
            JSONObject().put("code", code).put("credential", credential))
        require(response.optString("role") == "guest" && profilePattern.matches(response.optString("profile"))) {
            "Invalid invitation response."
        }
    }
    fun guests(token: String): JSONArray =
        request("/api/invites", "GET", token).optJSONArray("guests") ?: JSONArray()
    fun revoke(token: String, profile: String) {
        require(profilePattern.matches(profile))
        request("/api/invites/revoke", "POST", token, JSONObject().put("profile", profile))
    }
}
