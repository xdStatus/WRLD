package com.wrld.player

import android.content.Context
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import java.io.IOException
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.HttpsURLConnection

/**
 * Resolves duration from catalog metadata, exact local name+byte-size matches,
 * or bounded metadata reads of the user's already-authorized private library.
 * Only bounded metadata reads, no stored audio, no background scanning while hidden.
 */
internal class CloudDurationIndex(context: Context) {
    private val prefs = context.getSharedPreferences("wrld-cloud-duration-v1", Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val generation = AtomicLong()
    private var job: Future<*>? = null
    private fun fingerprint(song: Song) = CloudDurationPolicy.fingerprint(song.cloudRevision, song.dateModified, song.sizeBytes)
    private fun cached(song: Song) = CloudDurationPolicy.decode(prefs.getString(song.id, null), fingerprint(song))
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
            if (duration > 0 && duration != fromCache) updates[song] = duration
            song.copy(durationMs = duration)
        }
        store(updates)
        return resolved
    }
    fun recordPlayback(song: Song, duration: Long) {
        if (CloudDurationPolicy.valid(duration)) store(mapOf(song to duration))
    }
    @Synchronized fun cancel() {
        generation.incrementAndGet()
        job?.cancel(true)
        job = null
    }
    @Synchronized fun start(songs: List<Song>, token: String, allowed: () -> Boolean,
                            deliver: (Map<String, Long>) -> Unit, complete: () -> Unit,
                            retryFailed: Boolean = false) {
        if (job?.isDone == false || token.isBlank()) return
        val version = generation.incrementAndGet()
        val now = System.currentTimeMillis()
        val remaining = songs.filter { it.durationMs == 0L && it.sizeBytes > 0 &&
            (CloudDurationPolicy.valid(cached(it)?.duration ?: 0) || retryFailed || CloudDurationPolicy.shouldProbe(cached(it), now)) }
        if (remaining.isEmpty()) { complete(); return }
        job = executor.submit {
            val updates = linkedMapOf<Song, Long>()
            val results = linkedMapOf<String, Long>()
            fun active() = generation.get() == version && !Thread.currentThread().isInterrupted && allowed()
            fun flush() {
                store(updates)
                updates.clear()
                if (results.isNotEmpty() && active()) deliver(results.toMap())
                results.clear()
            }
            var consecutiveMisses = 0
            try {
                for (song in remaining) {
                    if (!active()) break
                    val existing = cached(song)?.duration ?: 0L
                    val duration = if (CloudDurationPolicy.valid(existing)) existing else try { probe(song, token, ::active) } catch (_: Exception) { 0L }
                    if (!active()) break
                    // A track may have been played while its probe was running.
                    val latest = cached(song)?.duration ?: 0L
                    val resolved = if (CloudDurationPolicy.valid(latest)) latest else duration
                    updates[song] = resolved
                    if (resolved > 0) { results[song.id] = resolved; consecutiveMisses = 0 }
                    else consecutiveMisses++
                    if (updates.size >= 8) flush()
                    // An unavailable source or unsupported metadata format must
                    // not cause a long stream of futile requests.
                    if (consecutiveMisses >= 12) break
                    if (existing <= 0) try { Thread.sleep(120) } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt(); break
                    }
                }
            } finally {
                flush()
                if (generation.get() == version && !Thread.currentThread().isInterrupted) complete()
            }
        }
    }
    fun hasWork(songs: List<Song>, retryFailed: Boolean = false): Boolean {
        val now = System.currentTimeMillis()
        return songs.any { it.durationMs == 0L && it.sizeBytes > 0 &&
            (CloudDurationPolicy.valid(cached(it)?.duration ?: 0) || retryFailed || CloudDurationPolicy.shouldProbe(cached(it), now)) }
    }
    fun close() { cancel(); executor.shutdownNow() }
    private fun probe(song: Song, token: String, active: () -> Boolean): Long {
        if (!active()) return 0
        val url = URL(song.uri.toString())
        val endpoint = URL(CloudLibrary.BASE_URL)
        if (url.protocol != "https" || url.host != endpoint.host || url.port != endpoint.port ||
            !url.path.startsWith("/api/stream/") || url.query != null || url.ref != null || url.userInfo != null) return 0
        val source = BoundedMetadataSource(url, token, song.sizeBytes, active)
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(source)
            val value = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0
            if (CloudDurationPolicy.valid(value)) value else 0
        } catch (_: Exception) { 0 }
        finally {
            try { retriever.release() } catch (_: Exception) {}
            source.close()
        }
    }
}

/** Seekable media metadata input. Every request is limited to one aligned range. */
private class BoundedMetadataSource(
    private val url: URL, private val token: String, private val bytes: Long,
    private val active: () -> Boolean
) : MediaDataSource() {
    private val chunks = linkedMapOf<Long, ByteArray>()
    private var requested = 0L
    private var closed = false
    private val deadline = System.nanoTime() + 12_000_000_000L
    override fun getSize() = bytes
    @Synchronized override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (size == 0) return 0
        if (closed || !active() || System.nanoTime() > deadline) throw IOException("Metadata probe stopped")
        if (position < 0 || position >= bytes) return -1
        var read = 0
        while (read < size && position + read < bytes) {
            if (closed || !active() || System.nanoTime() > deadline) throw IOException("Metadata probe stopped")
            val range = CloudDurationPolicy.range(position + read, bytes) ?: break
            val chunk = chunks[range.start] ?: fetch(range).also { chunks[range.start] = it }
            val from = (position + read - range.start).toInt()
            val length = minOf(size - read, chunk.size - from)
            if (length <= 0) break
            chunk.copyInto(buffer, offset + read, from, from + length)
            read += length
        }
        return if (read > 0) read else -1
    }
    private fun fetch(range: CloudDurationPolicy.Range): ByteArray {
        if (requested + range.length > CloudDurationPolicy.MAX_PROBE_BYTES) throw IOException("Metadata limit reached")
        requested += range.length
        val connection = url.openConnection() as HttpsURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 4_000
        connection.readTimeout = 5_000
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Range", "bytes=${range.start}-${range.end}")
        connection.setRequestProperty("Accept-Encoding", "identity")
        try {
            if (connection.responseCode != 206 ||
                connection.getHeaderField("Content-Range") != "bytes ${range.start}-${range.end}/$bytes")
                throw IOException("Invalid metadata range")
            val data = ByteArray(range.length)
            connection.inputStream.use { input ->
                var count = 0
                while (count < data.size) {
                    if (!active() || System.nanoTime() > deadline) throw IOException("Metadata probe stopped")
                    val n = input.read(data, count, data.size - count)
                    if (n <= 0) throw IOException("Incomplete metadata range")
                    count += n
                }
            }
            return data
        } finally { connection.disconnect() }
    }
    @Synchronized override fun close() { closed = true; chunks.clear() }
}
