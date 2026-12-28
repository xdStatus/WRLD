package com.wrld.player

import java.security.MessageDigest

/** Pure bounds used by both the cloud cache and its queue-aware preloader. */
internal object CloudPlaybackPolicy {
    const val CACHE_BYTES = 500L * 1024 * 1024
    const val UPCOMING_LIMIT = 3
    const val SAFE_BUFFER_MS = 25_000L
    const val CHECK_INTERVAL_MS = 2_000L
    const val FAILURE_COOLDOWN_MS = 30_000L

    private val revisionPattern = Regex("[a-f0-9]{64}")
    private fun digest(value: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        val hex = "0123456789abcdef"
        val output = CharArray(bytes.size * 2)
        bytes.forEachIndexed { index, byte ->
            val value = byte.toInt() and 0xff
            output[index * 2] = hex[value ushr 4]
            output[index * 2 + 1] = hex[value and 15]
        }
        return String(output)
    }

    fun accountScope(token: String): String = if (token.isBlank()) "" else digest(token)

    // The existing object revision changes when an R2 song is replaced.
    // Never use a title alone, since it can refer to different audio.
    fun revisionKey(id: String, revision: String, modified: Long, bytes: Long): String =
        digest("$id|$revision|$modified|$bytes")

    fun validRevision(revision: String) = revisionPattern.matches(revision)

    fun cacheKey(scope: String, revision: String): String = "wrld:$scope:$revision"

    // A versioned object size gives progressive extractors a real stream length.
    // Keep prefetch ranges intact and fall back to HTTP for unknown/stale sizes.
    fun remainingPlaybackBytes(size: Long, position: Long): Long? =
        if (position >= 0L && size > position) size - position else null

    fun targetBytes(size: Long, slot: Int, metered: Boolean, bufferedAhead: Long = SAFE_BUFFER_MS): Long {
        if (size <= 0 || slot !in 0 until UPCOMING_LIMIT) return 0
        // On mobile data keep lookahead short, but give the immediate next song
        // more startup runway whenever current playback has a healthy buffer.
        val strong = bufferedAhead >= 45_000L
        val mib = if (metered) when (slot) {
            0 -> if (strong) 4L else 2L
            1 -> if (strong) 2L else 1L
            else -> 0L
        } else when (slot) {
            0 -> if (strong) 12L else 8L
            1 -> if (strong) 6L else 4L
            else -> if (strong) 3L else 0L
        }
        return minOf(size, mib * 1024 * 1024)
    }

    fun hasSafeBuffer(position: Long, buffered: Long, duration: Long): Boolean =
        buffered - position >= SAFE_BUFFER_MS ||
            (duration > 0L && buffered >= duration - 250L)

    fun retryDelay(attempt: Int): Long =
        (2_000L shl attempt.coerceIn(0, 4)).coerceAtMost(30_000L)
}
