package com.wrld.player

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.time.YearMonth
import java.util.UUID
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection

/** An authenticated, installation-scoped channel. Audio and local-library IDs
 * never cross this endpoint. All calls run on its serial background executor. */
@OptIn(UnstableApi::class)
internal class CloudPlaybackLink(context: Context, private val token: String) {
    init { require(token.matches(Regex("gacct_[a-f0-9]{64}"))) }
    private val prefs = context.getSharedPreferences("wrld-playback-installation", Context.MODE_PRIVATE)
    val device = prefs.getString("id", null) ?: UUID.randomUUID().toString().replace("-", "")
        .also { prefs.edit().putString("id", it).commit() }
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var closed = false
    var busy = false
        private set
    private val sentStats = mutableMapOf<String, String>()

    private fun request(data: JSONObject? = null, month: String = ""): JSONObject {
        val suffix = if (month.matches(Regex("20[0-9]{2}-(0[1-9]|1[0-2])"))) "?month=$month" else ""
        val c = URL(CloudLibrary.BASE_URL + "/api/playback-sync" + suffix).openConnection() as HttpsURLConnection
        c.connectTimeout = 8000
        c.readTimeout = 10000
        c.instanceFollowRedirects = false
        c.requestMethod = if (data == null) "GET" else "POST"
        c.setRequestProperty("Authorization", "Bearer $token")
        c.setRequestProperty("Accept", "application/json")
        try {
            if (data != null) {
                val bytes = data.toString().toByteArray(Charsets.UTF_8)
                require(bytes.size <= 1500000)
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(bytes) }
            }
            val status = c.responseCode
            if (status !in 200..299 && status != 409) throw IllegalStateException("Playback sync unavailable")
            val stream = (if (status == 409) c.errorStream else c.inputStream)
                ?: throw IllegalStateException("Empty playback sync response")
            val bytes = stream.use { input ->
                val result = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    require(result.size() + n <= 1500000)
                    result.write(buffer, 0, n)
                }
                result.toByteArray()
            }
            return JSONObject(String(bytes, Charsets.UTF_8))
        } finally { c.disconnect() }
    }

    private fun action(name: String) = JSONObject().put("action", name).put("device", device)

    private fun uploadStats(stats: Map<String, JSONObject>) {
        for ((month, tracks) in stats) {
            if (closed || tracks.length() == 0) continue
            val encoded = tracks.toString()
            if (sentStats[month] == encoded) continue
            val saved = request(action("stats").put("month", month).put("tracks", tracks))
            if (saved.optBoolean("ok")) sentStats[month] = encoded
        }
    }

    fun exchange(snapshot: JSONObject?, claim: Boolean, luck: JSONObject?,
                 stats: Map<String, JSONObject>, callback: (JSONObject?) -> Unit): Boolean {
        if (busy || closed) return false
        busy = true
        worker.execute {
            val result = try {
                val latest = request()
                val session = latest.optJSONObject("session")
                if (!closed && snapshot != null && session != null &&
                    (claim || session.optLong("revision") == 0L || session.optString("device") == device)) {
                    // A failed write must not discard the successful read, and
                    // an explicit action is acknowledged only by a successful CAS.
                    runCatching {
                        val saved = request(action("session").put("revision", session.optLong("revision"))
                            .put("claim", claim || session.optLong("revision") == 0L).put("data", snapshot))
                        val accepted = saved.optJSONObject("session")
                        if (accepted != null) {
                            latest.put("session", accepted)
                            latest.put("sessionAccepted", !saved.optBoolean("conflict") && accepted.optString("device") == device)
                        }
                    }
                }
                if (!closed && luck != null) {
                    runCatching {
                        val saved = request(action("luck").put("data", luck).put("initialize", luck.optBoolean("initialize")))
                        saved.optJSONObject("luck")?.let {
                            latest.put("luck", it)
                            latest.put("luckAccepted", true)
                        }
                    }
                }
                if (!closed && stats.isNotEmpty()) {
                    runCatching {
                        uploadStats(stats)
                        latest.put("report", request(month = YearMonth.now().toString()).optJSONObject("report"))
                        latest.put("statsAccepted", true)
                    }
                }
                latest
            } catch (_: Exception) { null }
            main.post { busy = false; if (!closed) callback(result) }
        }
        return true
    }

    fun report(month: String, stats: Map<String, JSONObject>, callback: (JSONObject?) -> Unit) {
        if (closed) { callback(null); return }
        worker.execute {
            val data = try { runCatching { uploadStats(stats) }; request(month = month).optJSONObject("report") }
                catch (_: Exception) { null }
            main.post { if (!closed) callback(data) }
        }
    }

    fun close() { closed = true; worker.shutdownNow() }

    companion object {
        private val idPattern = Regex("r2_[a-f0-9]{24}")
        fun snapshot(player: Player, shuffle: RollingShuffle?, profile: PlaybackProfile): JSONObject? {
            if (!profile.cloud || player.mediaItemCount !in 1..20000 ||
                player.currentMediaItemIndex !in 0 until player.mediaItemCount) return null
            val items = (0 until player.mediaItemCount).map { player.getMediaItemAt(it) }
            if (!items.all { profile.allows(it) && idPattern.matches(it.mediaId) }) return null
            val data = JSONObject().put("items", JSONArray(items.map { it.mediaId }))
                .put("index", player.currentMediaItemIndex)
                .put("playing", player.isPlaying)
                .put("positionMs", if (player.playbackState == Player.STATE_ENDED) 0L else player.currentPosition.coerceIn(0L, 86400000L))
                .put("repeat", when (player.repeatMode) { Player.REPEAT_MODE_ONE -> "one"; Player.REPEAT_MODE_ALL -> "all"; else -> "off" })
            shuffle?.snapshot()?.let { state ->
                data.put("rolling", JSONObject().put("remaining", JSONArray(state.remaining.map { it.mediaId }))
                    .put("postponed", JSONArray(state.postponed.map { it.mediaId }))
                    .put("recent", JSONArray(state.recentIds.take(50))))
            }
            return data
        }

        /** Resolve IDs against the authenticated current catalog, never a remote URI. */
        fun restore(data: JSONObject, player: Player, shuffle: RollingShuffle, catalog: Map<String, Song>,
                    likes: Set<String>, chance: Double?, context: android.content.Context): Boolean {
            fun item(id: String): MediaItem? {
                val s = catalog[id] ?: return null
                if (!idPattern.matches(id)) return null
                return MediaItem.Builder().setMediaId(id).setUri(CloudPlaybackCache.mediaUri(s))
                    .setMediaMetadata(MediaMetadata.Builder().setTitle(s.title).setArtist(s.artist).setDurationMs(s.durationMs.takeIf { it > 0L }).setAlbumTitle(s.album).setArtworkUri(WrldCarArtwork.nowPlayingUri(context)).setExtras(WrldCarArtwork.thumbnailExtras(context, id)).build()).build()
            }
            val source = data.optJSONArray("items") ?: return false
            val currentIndex = data.optInt("index", -1)
            if (source.length() !in 1..20000 || currentIndex !in 0 until source.length()) return false
            val currentId = source.optString(currentIndex)
            if (item(currentId) == null) return false
            val items = mutableListOf<MediaItem>()
            var index = -1
            for (i in 0 until source.length()) {
                val next = item(source.optString(i)) ?: continue
                if (i == currentIndex) index = items.size
                items.add(next)
            }
            if (index !in items.indices) return false
            fun ids(array: JSONArray?): List<String> = if (array == null) emptyList()
                else (0 until minOf(array.length(), 20000)).map { array.optString(it) }
            val rolling = data.optJSONObject("rolling")
            val position = data.optLong("positionMs").coerceIn(0L, 86400000L)
            player.playWhenReady = false
            player.repeatMode = when (data.optString("repeat")) {
                "one" -> Player.REPEAT_MODE_ONE; "all" -> Player.REPEAT_MODE_ALL; else -> Player.REPEAT_MODE_OFF
            }
            if (rolling != null) {
                shuffle.restore(items, index, position, RollingShuffle.Snapshot(
                    ids(rolling.optJSONArray("remaining")).mapNotNull(::item),
                    ids(rolling.optJSONArray("postponed")).mapNotNull(::item), likes,
                    ids(rolling.optJSONArray("recent")).take(50).toSet(), chance))
                shuffle.reconcile()
            } else {
                shuffle.cancel()
                player.setMediaItems(items, index, position)
            }
            return true
        }
    }
}
