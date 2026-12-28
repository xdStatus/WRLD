package com.wrld.player

import android.content.Context
import android.net.Uri
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import org.json.JSONArray
import org.json.JSONObject

/** Queue metadata and small position checkpoints are separate so playback does
 * not rewrite a large catalog snapshot every few seconds. No audio is copied. */
@OptIn(UnstableApi::class)
internal class PlaybackResumeStore(private val context: Context, private val profile: PlaybackProfile) {
    private val queuePrefs = context.getSharedPreferences("wrld-resume-" + profile.key, Context.MODE_PRIVATE)
    private val positionPrefs = context.getSharedPreferences("wrld-position-" + profile.key, Context.MODE_PRIVATE)
    private var generation = queuePrefs.getLong("generation", 0L)
    private val maxItems = 20_000

    private fun encode(item: MediaItem): JSONObject = JSONObject()
        .put("id", item.mediaId).put("uri", item.localConfiguration?.uri?.toString().orEmpty())
        .put("title", item.mediaMetadata.title?.toString().orEmpty())
        .put("artist", item.mediaMetadata.artist?.toString().orEmpty())
        .put("album", item.mediaMetadata.albumTitle?.toString().orEmpty())
        .put("durationMs", item.mediaMetadata.durationMs ?: 0L)

    private fun decode(rows: JSONArray): List<MediaItem>? {
        if (rows.length() > maxItems) return null
        val items = ArrayList<MediaItem>(rows.length())
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            val id = row.getString("id")
            if (id.isBlank()) return null
            val item = MediaItem.Builder().setMediaId(id).setUri(Uri.parse(row.getString("uri")))
                .setMediaMetadata(MediaMetadata.Builder().setTitle(row.optString("title"))
                    .setArtist(row.optString("artist")).setAlbumTitle(row.optString("album"))
                    .setDurationMs(row.optLong("durationMs", 0L).takeIf { it > 0L })
                    .setArtworkUri(WrldCarArtwork.nowPlayingUri(context))
                    .setExtras(WrldCarArtwork.thumbnailExtras(context, id))
                    .setIsPlayable(true).setIsBrowsable(false)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC).build()).build()
            if (!profile.allows(item)) return null
            items.add(item)
        }
        return items
    }

    fun save(player: Player, shuffle: RollingShuffle?, queueChanged: Boolean) {
        // An empty service can mean a source/account switch, not a user
        // explicitly deleting a session. Keep that profile's last checkpoint.
        if (player.mediaItemCount == 0) return
        if (player.currentMediaItem?.let(profile::allows) != true ||
            player.mediaItemCount > maxItems) return
        val position = if (player.playbackState == Player.STATE_ENDED) 0L else player.currentPosition.coerceAtLeast(0L)
        if (queueChanged || generation == 0L) {
            val items = (0 until player.mediaItemCount).map { player.getMediaItemAt(it) }
            if (!items.all(profile::allows)) return
            val data = JSONObject().put("items", JSONArray(items.map(::encode)))
                .put("repeat", player.repeatMode)
                .put("index", player.currentMediaItemIndex)
                .put("position", position)
            shuffle?.snapshot()?.let { state ->
                if (state.remaining.size + state.postponed.size <= maxItems &&
                    (state.remaining + state.postponed).all(profile::allows)) {
                    data.put("rolling", JSONObject()
                        .put("remaining", JSONArray(state.remaining.map(::encode)))
                        .put("postponed", JSONArray(state.postponed.map(::encode)))
                        .put("likes", JSONArray(state.likedIds.toList()))
                        .put("recent", JSONArray(state.recentIds.toList()))
                        .put("chance", state.favoriteChance ?: JSONObject.NULL))
                }
            }
            generation = System.nanoTime()
            queuePrefs.edit().putLong("generation", generation).putString("queue", data.toString()).apply()
        }
        positionPrefs.edit().putLong("generation", generation)
            .putInt("index", player.currentMediaItemIndex)
            .putString("id", player.currentMediaItem?.mediaId)
            .putLong("position", position).apply()
    }

    fun restore(player: Player, shuffle: RollingShuffle): Boolean {
        return try {
            val data = JSONObject(queuePrefs.getString("queue", "{}"))
            val items = decode(data.getJSONArray("items")) ?: return false
            if (items.isEmpty()) return false
            val storedIndex = positionPrefs.getInt("index", 0)
            val id = positionPrefs.getString("id", "")
            val matched = positionPrefs.getLong("generation", -1L) == generation &&
                storedIndex in items.indices && items[storedIndex].mediaId == id
            // If a process was killed between the two preference writes,
            // use the consistent position embedded in the queue snapshot.
            val index = if (matched) storedIndex else data.optInt("index", 0).coerceIn(items.indices)
            val position = (if (matched) positionPrefs.getLong("position", 0L)
                else data.optLong("position", 0L)).coerceAtLeast(0L)
            val repeat = data.optInt("repeat", Player.REPEAT_MODE_OFF)
            player.repeatMode = if (repeat in Player.REPEAT_MODE_OFF..Player.REPEAT_MODE_ALL) repeat else Player.REPEAT_MODE_OFF
            val rolling = data.optJSONObject("rolling")
            if (rolling != null) {
                val remaining = decode(rolling.getJSONArray("remaining")) ?: return false
                val postponed = decode(rolling.getJSONArray("postponed")) ?: return false
                fun ids(name: String): Set<String> {
                    val values = rolling.optJSONArray(name) ?: JSONArray()
                    return (0 until minOf(values.length(), maxItems)).map { values.optString(it) }.toSet()
                }
                val chance = rolling.optDouble("chance", Double.NaN).takeIf { it.isFinite() && it in 0.0..0.25 }
                shuffle.restore(items, index, position, RollingShuffle.Snapshot(
                    remaining, postponed, ids("likes"), ids("recent"), chance))
            } else {
                player.playWhenReady = false
                player.setMediaItems(items, index, position)
            }
            // Intentionally paused: cold launch must not start playing or streaming.
            true
        } catch (_: Exception) { false }
    }
}
