package com.wrld.player

import android.content.Context

/** Local metadata cache only. Cloud audio metadata is calculated exclusively on the backend. */
internal class CloudDurationIndex(context: Context) {
    private val prefs = context.getSharedPreferences("wrld-cloud-duration-v3", Context.MODE_PRIVATE)
    private val previousPrefs = context.getSharedPreferences("wrld-cloud-duration-v2", Context.MODE_PRIVATE)
    private val legacyPrefs = context.getSharedPreferences("wrld-cloud-duration-v1", Context.MODE_PRIVATE)
    private fun fingerprint(song: Song) = CloudDurationPolicy.fingerprint(song.objectVersion.ifBlank { song.cloudRevision }, song.dateModified, song.sizeBytes)
    private fun cached(song: Song): CloudDurationPolicy.Cached? {
        val key = fingerprint(song)
        val current = prefs.getString(song.id, null)
        if (current != null) return CloudDurationPolicy.decode(current, key)
        // Keep successful old lengths but retry old failed probes immediately.
        val oldKey = CloudDurationPolicy.fingerprint(song.cloudRevision, song.dateModified, song.sizeBytes)
        return listOf(previousPrefs, legacyPrefs).firstNotNullOfOrNull { old ->
            CloudDurationPolicy.decode(old.getString(song.id, null), oldKey)?.takeIf { CloudDurationPolicy.valid(it.duration) }
        }
    }
    private fun store(entries: Map<Song, Long>) {
        if (entries.isEmpty()) return
        val now = System.currentTimeMillis()
        val edit = prefs.edit()
        for ((song, duration) in entries) {
            // Never replace a known duration with a failed probe.
            if (duration == 0L && CloudDurationPolicy.valid(cached(song)?.duration ?: 0L)) continue
            edit.putString(song.id, "${fingerprint(song)}|$duration|$now")
        }
        edit.apply()
    }
    fun hydrate(cloud: List<Song>, local: List<Song>): List<Song> {
        val localMatches = local.mapNotNull { song ->
            CloudDurationPolicy.fileKey(song.fileName, song.sizeBytes)?.let { it to song.durationMs }
        }.groupBy({ it.first }, { it.second })
        val updates = linkedMapOf<Song, Long>()
        val resolved = cloud.map { song ->
            val fromCache = cached(song)?.duration ?: 0L
            val fromLocal = CloudDurationPolicy.fileKey(song.fileName, song.sizeBytes)?.let { key ->
                localMatches[key]?.distinct()?.singleOrNull()
            } ?: 0L
            val duration = when {
                CloudDurationPolicy.valid(song.durationMs) -> song.durationMs
                CloudDurationPolicy.valid(fromCache) -> fromCache
                CloudDurationPolicy.valid(fromLocal) -> fromLocal
                else -> 0L
            }
            if (duration > 0 && (duration != fromCache || prefs.getString(song.id, null) == null)) updates[song] = duration
            song.copy(durationMs = duration)
        }
        store(updates)
        return resolved
    }
    fun recordPlayback(song: Song, duration: Long) {
        if (CloudDurationPolicy.valid(duration)) store(mapOf(song to duration))
    }
}
