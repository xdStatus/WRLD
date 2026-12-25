package com.wrld.player

import android.content.Context
import androidx.media3.common.MediaItem
import org.json.JSONArray
import org.json.JSONObject
import java.time.YearMonth

/** Device-private listening time. Only actual playing time is counted.
 * A bounded recent list influences shuffle, independently of the history tab. */
internal class ListeningMemory(context: Context, profile: PlaybackProfile) {
    companion object { const val RECENT_LIMIT = 50 }
    private val prefs = context.getSharedPreferences("wrld-memory-" + profile.key, Context.MODE_PRIVATE)
    private var month = YearMonth.now()
    private var tracks = readMonth(month)
    private var dirty = false
    private var lifetimeMs = prefs.getLong("lifetimeMs", 0L).coerceAtLeast(0L)
    private val recent = try {
        val values = JSONArray(prefs.getString("recent", "[]"))
        (0 until minOf(values.length(), RECENT_LIMIT)).map { values.optString(it) }
            .filter { it.isNotBlank() }.distinct().toMutableList()
    } catch (_: Exception) { mutableListOf<String>() }

    fun recentIds(): Set<String> = recent.toSet()
    fun heard(id: String) {
        if (id.isBlank() || recent.firstOrNull() == id) return
        recent.remove(id)
        recent.add(0, id)
        while (recent.size > RECENT_LIMIT) recent.removeAt(recent.lastIndex)
        prefs.edit().putString("recent", JSONArray(recent).toString()).apply()
    }

    private fun readMonth(value: YearMonth): JSONObject =
        try { JSONObject(prefs.getString("month:$value", "{}")) } catch (_: Exception) { JSONObject() }

    private fun rotate() {
        val now = YearMonth.now()
        if (now == month) return
        flush()
        month = now
        tracks = readMonth(now)
        // Retain one year; preferences are private and bounded by month.
        val cutoff = now.minusMonths(11).toString()
        val edit = prefs.edit()
        prefs.all.keys.filter { it.startsWith("month:") && it.removePrefix("month:") < cutoff }
            .forEach { edit.remove(it) }
        edit.apply()
    }

    fun add(item: MediaItem, elapsedMs: Long) {
        if (elapsedMs <= 0 || item.mediaId.isBlank()) return
        rotate()
        val old = tracks.optJSONObject(item.mediaId) ?: JSONObject()
        tracks.put(item.mediaId, old
            .put("title", item.mediaMetadata.title?.toString()?.take(240) ?: item.mediaId)
            .put("artist", item.mediaMetadata.artist?.toString()?.take(160).orEmpty())
            .put("ms", old.optLong("ms", 0L) + elapsedMs))
        lifetimeMs += elapsedMs
        dirty = true
    }

    fun flush() {
        if (!dirty) return
        prefs.edit().putString("month:$month", tracks.toString()).putLong("lifetimeMs", lifetimeMs).apply()
        dirty = false
    }

    // Only this installation's counters are uploaded. Remote aggregates are
    // never fed back into the local counter, so repeated sync cannot duplicate time.
    fun exportCloudStats(all: Boolean = false, requested: String = ""): Map<String, JSONObject> {
        rotate()
        val months = if (all) (0L..11L).map { month.minusMonths(it) }
            else listOfNotNull(month, runCatching { YearMonth.parse(requested) }.getOrNull()).distinct()
        return months.associate { value ->
            val raw = if (value == month) tracks else readMonth(value)
            val result = JSONObject()
            raw.keys().forEach { id ->
                if (id.matches(Regex("r2_[a-f0-9]{24}"))) {
                    val ms = raw.optJSONObject(id)?.optLong("ms") ?: 0L
                    if (ms > 0) result.put(id, ms)
                }
            }
            value.toString() to result
        }
    }

    fun totalMs(): Long = lifetimeMs

    fun report(requested: String): JSONObject {
        rotate()
        val chosen = try { YearMonth.parse(requested) } catch (_: Exception) { month }
        val safe = if (chosen > month || chosen < month.minusMonths(11)) month else chosen
        val data = if (safe == month) tracks else readMonth(safe)
        val rows = data.keys().asSequence().mapNotNull { id ->
            val row = data.optJSONObject(id) ?: return@mapNotNull null
            JSONObject(row.toString()).put("id", id)
        }.sortedByDescending { it.optLong("ms") }.toList()
        return JSONObject().put("month", safe.toString())
            .put("months", JSONArray((0L..11L).map { month.minusMonths(it).toString() }))
            .put("listeningMs", rows.sumOf { it.optLong("ms") })
            .put("trackCount", rows.size)
            .put("top", JSONArray(rows.take(5)))
    }
}
