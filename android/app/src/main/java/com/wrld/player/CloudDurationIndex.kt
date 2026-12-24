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
    private val prefs = context.getSharedPreferences("wrld-cloud-duration-v3", Context.MODE_PRIVATE)
    private val previousPrefs = context.getSharedPreferences("wrld-cloud-duration-v2", Context.MODE_PRIVATE)
    private val legacyPrefs = context.getSharedPreferences("wrld-cloud-duration-v1", Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val generation = AtomicLong()
    private var job: Future<*>? = null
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
    @Synchronized fun cancel() {
        generation.incrementAndGet()
        job?.cancel(true)
        job = null
    }
    @Synchronized fun start(songs: List<Song>, token: String, allowed: () -> Boolean,
                            deliver: (Map<String, Long>, Int, Int) -> Unit, complete: (Boolean) -> Unit,
                            retryFailed: Boolean = false) {
        if (job?.isDone == false || token.isBlank()) return
        val version = generation.incrementAndGet()
        val now = System.currentTimeMillis()
        val remaining = songs.filter { it.durationMs == 0L &&
            (CloudDurationPolicy.valid(cached(it)?.duration ?: 0) || retryFailed || CloudDurationPolicy.shouldProbe(cached(it), now)) }
        if (remaining.isEmpty()) { complete(false); return }
        job = executor.submit {
            val updates = linkedMapOf<Song, Long>()
            val results = linkedMapOf<String, Long>()
            fun active() = generation.get() == version && !Thread.currentThread().isInterrupted && allowed()
            var checked = 0
            var delivered = 0
            var transportFailures = 0
            var blocked = false
            fun flush() {
                store(updates)
                updates.clear()
                if (checked != delivered && active()) {
                    deliver(results.toMap(), checked, remaining.size)
                    delivered = checked
                }
                results.clear()
            }
            try {
                for (song in remaining) {
                    if (!active()) break
                    val existing = cached(song)?.duration ?: 0L
                    val outcome = if (CloudDurationPolicy.valid(existing)) ProbeResult(existing, false)
                        else try { probe(song, token, ::active) } catch (_: Exception) { ProbeResult(0, false) }
                    if (!active()) break
                    // A track may have been played while its probe was running.
                    val latest = cached(song)?.duration ?: 0L
                    val resolved = if (CloudDurationPolicy.valid(latest)) latest else outcome.duration
                    checked++
                    if (resolved > 0) {
                        updates[song] = resolved
                        results[song.id] = resolved
                    } else if (!outcome.transportFailure) updates[song] = 0
                    // Unsupported files do not stop scanning the rest of the library.
                    // Transient transport errors are not cached as file failures.
                    transportFailures = if (outcome.transportFailure && resolved == 0L) transportFailures + 1 else 0
                    if (checked % 8 == 0) flush()
                    if (transportFailures >= 4) { blocked = true; break }
                    if (existing <= 0) try { Thread.sleep(60) } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt(); break
                    }
                }
            } finally {
                flush()
                if (generation.get() == version && !Thread.currentThread().isInterrupted) complete(blocked)
            }
        }
    }
    fun hasWork(songs: List<Song>, retryFailed: Boolean = false): Boolean {
        val now = System.currentTimeMillis()
        return songs.any { it.durationMs == 0L &&
            (CloudDurationPolicy.valid(cached(it)?.duration ?: 0) || retryFailed || CloudDurationPolicy.shouldProbe(cached(it), now)) }
    }
    fun close() { cancel(); executor.shutdownNow() }
    private data class ProbeResult(val duration: Long, val transportFailure: Boolean)
    private data class SizeResult(val bytes: Long, val transportFailure: Boolean)
    // Older deployed catalog versions may omit size. A HEAD or one-byte
    // Range response provides the size without downloading the song.
    private fun resolveSize(url: URL, token: String, active: () -> Boolean): SizeResult {
        for (method in listOf("HEAD", "GET")) {
            if (!active()) return SizeResult(0, false)
            val connection = url.openConnection() as HttpsURLConnection
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 4_000
            connection.readTimeout = 5_000
            connection.requestMethod = method
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Accept-Encoding", "identity")
            if (method == "GET") connection.setRequestProperty("Range", "bytes=0-0")
            try {
                val code = connection.responseCode
                if (code == 401 || code == 403 || code == 429 || code >= 500)
                    return SizeResult(0, true)
                val size = if (method == "HEAD" && code == 200) connection.contentLengthLong
                    else if (method == "GET" && code == 206)
                        Regex("^bytes 0-0/([0-9]+)$").matchEntire(connection.getHeaderField("Content-Range").orEmpty())
                            ?.groupValues?.get(1)?.toLongOrNull() ?: 0L
                    else 0L
                if (size > 0) return SizeResult(size, false)
            } catch (_: IOException) {
                if (method == "GET") return SizeResult(0, true)
            } finally { connection.disconnect() }
        }
        return SizeResult(0, false)
    }

    private fun probe(song: Song, token: String, active: () -> Boolean): ProbeResult {
        if (!active()) return ProbeResult(0, false)
        val url = URL(song.uri.toString())
        val endpoint = URL(CloudLibrary.BASE_URL)
        if (url.protocol != "https" || url.host != endpoint.host || url.port != endpoint.port ||
            !url.path.startsWith("/api/stream/") || url.query != null || url.ref != null || url.userInfo != null) return ProbeResult(0, false)
        val size = if (song.sizeBytes > 0) SizeResult(song.sizeBytes, false) else resolveSize(url, token, active)
        if (size.bytes <= 0) return ProbeResult(0, size.transportFailure)
        val source = BoundedMetadataSource(url, token, size.bytes, active)
        try {
            // The usual containers have an explicit duration field. Parse it
            // directly, skipping large ID3 artwork and MP4 media payloads.
            val direct = try {
                CloudAudioDuration.duration(song.fileName, size.bytes) { position, count ->
                    val buffer = ByteArray(count)
                    if (source.readAt(position, buffer, 0, count) == count) buffer else null
                }
            } catch (_: Exception) { 0L }
            if (CloudDurationPolicy.valid(direct)) return ProbeResult(direct, false)
            if (!active() || source.transportFailure) return ProbeResult(0, source.transportFailure)
            // Native metadata parsing remains a fallback under the same budget.
            val retriever = MediaMetadataRetriever()
            try {
                retriever.setDataSource(source)
                val value = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
                return ProbeResult(if (CloudDurationPolicy.valid(value)) value else 0L, source.transportFailure)
            } catch (_: Exception) {
                return ProbeResult(0, source.transportFailure)
            } finally {
                try { retriever.release() } catch (_: Exception) {}
            }
        } finally {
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
    @Volatile var transportFailure = false
        private set
    private val deadline = System.nanoTime() + 20_000_000_000L
    private class RejectedRange : IOException()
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
            val responseCode = connection.responseCode
            if (responseCode != 206) {
                if (responseCode == 200 || responseCode == 401 || responseCode == 403 ||
                    responseCode == 429 || responseCode >= 500) transportFailure = true
                throw RejectedRange()
            }
            if (connection.getHeaderField("Content-Range") != "bytes ${range.start}-${range.end}/$bytes")
                throw RejectedRange()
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
        } catch (error: IOException) {
            if (error !is RejectedRange && active() && !closed) transportFailure = true
            throw error
        } finally { connection.disconnect() }
    }
    @Synchronized override fun close() { closed = true; chunks.clear() }
}
