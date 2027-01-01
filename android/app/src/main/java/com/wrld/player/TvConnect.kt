package com.wrld.player

import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection

/** Account-authenticated remote; no tokens or arbitrary URLs enter the WebView. */
internal class TvConnect {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var closed = false
    private fun request(token: String, data: JSONObject? = null): Pair<Int, JSONObject> {
        require(token.matches(Regex("gacct_[a-f0-9]{64}")))
        val c = URL(CloudLibrary.BASE_URL + "/api/tv-connect").openConnection() as HttpsURLConnection
        c.connectTimeout = 4500
        c.readTimeout = 5000
        c.instanceFollowRedirects = false
        c.requestMethod = if (data == null) "GET" else "POST"
        c.setRequestProperty("Authorization", "Bearer $token")
        c.setRequestProperty("Accept", "application/json")
        try {
            if (data != null) {
                val b = data.toString().toByteArray(Charsets.UTF_8)
                require(b.size <= 450000)
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(b) }
            }
            val status = c.responseCode
            val stream = if (status in 200..299) c.inputStream else c.errorStream
            val bytes = stream?.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    require(out.size() + n <= 4600000)
                    out.write(buffer, 0, n)
                }
                out.toByteArray()
            }
            return status to (bytes?.let { JSONObject(String(it, Charsets.UTF_8)) } ?: JSONObject())
        } finally { c.disconnect() }
    }
    fun discover(token: String, done: (JSONObject?) -> Unit) {
        if (closed) return
        worker.execute {
            val result = runCatching { request(token).takeIf { it.first == 200 }?.second }.getOrNull()
            main.post { if (!closed) done(result) }
        }
    }
    fun action(token: String, payload: JSONObject, done: (JSONObject?, String?) -> Unit) {
        if (closed) return
        worker.execute {
            val result = runCatching<Pair<JSONObject?, String?>> {
                val (status, body) = request(token, payload)
                if (status == 200) body to null else null to body.optString("message", "TV could not connect.")
            }.getOrElse { null to "TV connection unavailable." }
            main.post { if (!closed) done(result.first, result.second) }
        }
    }
    fun command(token: String, target: String, scope: String, cmd: JSONObject, valid: () -> Boolean, done: (String?) -> Unit) {
        if (closed) return
        val payload = JSONObject().put("device", target).put("scope", scope).put("id", UUID.randomUUID().toString().replace("-", "")).put("command", cmd)
        worker.execute {
            val result = runCatching {
                var error: String? = "TV is busy. Try again."
                for (i in 0..8) {
                    if (closed || !valid()) { error = "TV disconnected."; break }
                    val (status, body) = request(token, payload)
                    if (status == 200) { error = null; break }
                    if (status != 409) { error = body.optString("message", "TV is unavailable."); break }
                    Thread.sleep(350)
                }
                error
            }.getOrElse { "TV connection unavailable." }
            main.post { if (!closed) done(result) }
        }
    }
    fun close() { closed = true; worker.shutdownNow() }
}
