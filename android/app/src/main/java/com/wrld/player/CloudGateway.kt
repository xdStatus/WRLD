package com.wrld.player
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URL
import javax.net.ssl.HttpsURLConnection

/** Metadata and invitation transport. Credentials never enter the WebView or APK source. */
internal object CloudGateway {
    data class DurationRecord(val song: Song, val quality: Int)
    data class StoredDuration(val key: String, val durationMs: Long, val quality: Int)
    data class Upload(val stored: List<StoredDuration>, val rejected: Set<String>)
    private val codePattern = Regex("[a-f0-9]{64}")
    private val guestPattern = Regex("guest_[a-f0-9]{64}")
    private val profilePattern = Regex("[a-f0-9]{32}")
    private fun request(endpoint: String, method: String, token: String?, body: JSONObject? = null): JSONObject {
        require(endpoint in setOf("/api/invites", "/api/invites/revoke", "/api/invite/redeem", "/api/durations"))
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
    fun uploadLengths(token: String, records: List<DurationRecord>): Upload {
        require(records.size in 1..20)
        val rows = JSONArray()
        for ((song, quality) in records) rows.put(JSONObject()
            .put("key", song.cloudKey).put("revision", song.objectVersion)
            .put("size", song.sizeBytes).put("durationMs", song.durationMs).put("quality", quality))
        val response = request("/api/durations", "POST", token, JSONObject().put("items", rows))
        val allowed = records.map { it.song.cloudKey }.toSet()
        val stored = response.optJSONArray("stored") ?: JSONArray()
        val verified = (0 until stored.length()).mapNotNull {
            val row = stored.optJSONObject(it) ?: return@mapNotNull null
            val key = row.optString("key")
            val duration = row.optLong("durationMs")
            val quality = row.optInt("quality")
            if (key !in allowed || !CloudDurationPolicy.valid(duration) || quality !in 1..2) null
            else StoredDuration(key, duration, quality)
        }
        val rejected = response.optJSONArray("rejected") ?: JSONArray()
        return Upload(verified, (0 until rejected.length()).map { rejected.optString(it) }.filter { it in allowed }.toSet())
    }
}
