package com.wrld.player

import java.util.Locale

/** Shared, pure metadata bounds and matching rules. Unknown durations stay unknown. */
internal object CloudDurationPolicy {
    const val MAX_DURATION_MS = 86_400_000L
    const val CHUNK_BYTES = 32_768L
    const val MAX_PROBE_BYTES = 524_288L
    const val FAILURE_RETRY_MS = 7L * 24 * 60 * 60 * 1000
    fun valid(value: Long) = value in 1L until MAX_DURATION_MS
    fun catalogDuration(milliseconds: Double, seconds: Double): Long {
        for (value in listOf(milliseconds, seconds * 1000)) {
            if (value.isFinite() && value >= 1 && value < MAX_DURATION_MS.toDouble()) return value.toLong()
        }
        return 0
    }
    fun fileKey(name: String, bytes: Long): Pair<String, Long>? =
        if (name.isNotBlank() && bytes > 0) name.lowercase(Locale.ROOT) to bytes else null
    fun fingerprint(revision: String, modified: Long, bytes: Long) = "$revision|$modified|$bytes"
    data class Cached(val duration: Long, val checked: Long)
    fun decode(entry: String?, fingerprint: String): Cached? {
        if (entry == null || !entry.startsWith("$fingerprint|")) return null
        val fields = entry.substring(fingerprint.length + 1).split('|')
        if (fields.size != 2) return null
        val duration = fields[0].toLongOrNull() ?: return null
        val checked = fields[1].toLongOrNull() ?: return null
        if (duration != 0L && !valid(duration) || checked < 0) return null
        return Cached(duration, checked)
    }
    fun shouldProbe(entry: Cached?, now: Long) =
        entry == null || (entry.duration == 0L && (now < entry.checked || now - entry.checked >= FAILURE_RETRY_MS))
    data class Range(val start: Long, val length: Int) { val end get() = start + length - 1 }
    fun range(position: Long, size: Long): Range? {
        if (position < 0 || position >= size) return null
        val start = position / CHUNK_BYTES * CHUNK_BYTES
        return Range(start, minOf(CHUNK_BYTES, size - start).toInt())
    }
}
