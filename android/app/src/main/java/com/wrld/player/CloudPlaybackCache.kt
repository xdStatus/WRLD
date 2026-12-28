package com.wrld.player

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheWriter
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Service-owned, app-private progressive audio cache. Device content://
 * playback bypasses the network path entirely. Only the current authenticated
 * cloud session can resolve its versioned cache keys.
 */
@OptIn(UnstableApi::class)
internal class CloudPlaybackCache(context: Context) {
    companion object {
        private val cloudOrigin = Uri.parse(CloudLibrary.BASE_URL)
        private const val REVISION = "wrld_revision"
        private const val SIZE = "wrld_size"
        // SimpleCache permits one owner per folder. Keep one app-process cache
        // across service restarts; Android releases its resources at process exit.
        // A shared serial executor ensures canceled old-service jobs finish first.
        private val worker = Executors.newSingleThreadExecutor()
        private var sharedDisk: SimpleCache? = null
        @Synchronized private fun getDisk(context: Context): SimpleCache? {
            sharedDisk?.let { return it }
            return try {
                SimpleCache(File(context.cacheDir, "wrld-stream-cache-v1"),
                    LeastRecentlyUsedCacheEvictor(CloudPlaybackPolicy.CACHE_BYTES),
                    StandaloneDatabaseProvider(context)).also { sharedDisk = it }
            } catch (_: Exception) { null }
        }

        private fun validCloudUri(uri: Uri): Boolean =
            uri.scheme == "https" && uri.host == cloudOrigin.host &&
                uri.port == cloudOrigin.port && uri.userInfo == null &&
                uri.encodedPath?.startsWith("/api/stream/") == true

        // Carry the revision and size in the MediaItem URI, rather than a
        // transient tag that may be lost when MediaController sends it to the service.
        // They contain no credentials and the Worker serves by URL pathname.
        fun mediaUri(song: Song): Uri =
            if (song.id.startsWith("r2_") && validCloudUri(song.uri)) {
                song.uri.buildUpon()
                    .appendQueryParameter(REVISION, CloudPlaybackPolicy.revisionKey(
                        song.id, song.objectVersion.ifBlank { song.cloudRevision },
                        song.dateModified, song.sizeBytes))
                    .appendQueryParameter(SIZE, song.sizeBytes.toString())
                    .build()
            } else song.uri
    }

    private data class Session(val token: String, val scope: String, val enabled: Boolean)
    private data class Target(val key: String, val spec: DataSpec, val bytes: Long)
    private data class Job(val target: Target, val writer: CacheWriter, var cancelled: Boolean = false)
    @Volatile private var session = Session("", "", false)
    private val main = Handler(Looper.getMainLooper())
    private val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private val disk = getDisk(context)
    private val http = DefaultHttpDataSource.Factory()
        .setAllowCrossProtocolRedirects(false)
        .setConnectTimeoutMs(8_000)
        .setReadTimeoutMs(10_000)
    private val cacheFactory = disk?.let {
        CacheDataSource.Factory().setCache(it).setUpstreamDataSourceFactory(http)
            // Playback should never wait for a prefetch lock or fail because the disk is full.
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    }
    private var job: Job? = null
    private val failedUntil = mutableMapOf<String, Long>()
    private var initializedSession = false
    @Volatile private var closed = false

    // This resolver is outside CacheDataSource: verify source and current
    // session BEFORE serving either cached or uncached bytes. No token is
    // included in the cache key, filename, URI or any diagnostic logs.
    val dataSourceFactory: DataSource.Factory = DefaultDataSource.Factory(context,
        ResolvingDataSource.Factory(cacheFactory ?: http, object : ResolvingDataSource.Resolver {
            override fun resolveDataSpec(dataSpec: DataSpec): DataSpec = resolve(dataSpec, session)
        }))

    private fun resolve(spec: DataSpec, account: Session): DataSpec {
        if (!account.enabled || account.token.isBlank() || !validCloudUri(spec.uri))
            throw IOException("WRLD Cloud session is not available")
        val revision = spec.uri.getQueryParameter(REVISION)
        // Old or unversioned items cannot reuse another recording's cache.
        val key = if (revision != null && CloudPlaybackPolicy.validRevision(revision))
            CloudPlaybackPolicy.cacheKey(account.scope, revision)
        else CloudPlaybackPolicy.cacheKey(account.scope, java.util.UUID.randomUUID().toString())
        val builder = spec.buildUpon()
            .setKey(key)
            .setFlags(spec.flags or DataSpec.FLAG_ALLOW_CACHE_FRAGMENTATION)
            .setHttpRequestHeaders(spec.httpRequestHeaders + ("Authorization" to "Bearer ${account.token}"))
        // Only bound open-ended playback requests for versioned cloud items.
        // Prefetch requests already contain an explicit length; never expand them.
        if (spec.length == C.LENGTH_UNSET.toLong() && revision != null && CloudPlaybackPolicy.validRevision(revision)) {
            val size = spec.uri.getQueryParameter(SIZE)?.toLongOrNull() ?: 0L
            CloudPlaybackPolicy.remainingPlaybackBytes(size, spec.position)?.let { builder.setLength(it) }
        }
        return builder.build()
    }

    /** Call on the main looper whenever the selected source or credential changes. */
    fun updateSession(token: String, cloudEnabled: Boolean) {
        if (closed) return
        val previous = session
        if (initializedSession && previous.token == token && previous.enabled == cloudEnabled) return
        val first = !initializedSession
        initializedSession = true
        val scope = CloudPlaybackPolicy.accountScope(token)
        session = Session(token, scope, cloudEnabled)
        cancelPreload()
        failedUntil.clear()
        if (first || scope != previous.scope) {
            // Stop old-session work before discarding its cached audio. The
            // namespace also prevents a stale span ever being read by a new account.
            worker.execute {
                try {
                    if (closed) return@execute
                    val cache = disk ?: return@execute
                    val currentScope = session.scope
                    cache.keys.filterNot { currentScope.isNotEmpty() && it.startsWith("wrld:$currentScope:") }
                        .forEach { cache.removeResource(it) }
                } catch (_: Exception) { /* cache failure must not interrupt music */ }
            }
        }
    }

    fun isCloudItem(player: Player): Boolean =
        session.enabled && session.token.isNotBlank() &&
            player.currentMediaItem?.localConfiguration?.uri?.let(::validCloudUri) == true

    fun networkAvailable(): Boolean {
        val capabilities = connectivity.getNetworkCapabilities(connectivity.activeNetwork) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    /** Evaluate the actual queue; at most one small background request is active. */
    fun tick(player: Player) {
        val account = session
        val cache = disk
        val factory = cacheFactory
        if (closed || cache == null || factory == null || !isCloudItem(player) ||
            !player.isPlaying || player.repeatMode == Player.REPEAT_MODE_ONE ||
            player.shuffleModeEnabled || !networkAvailable() ||
            !CloudPlaybackPolicy.hasSafeBuffer(player.currentPosition, player.bufferedPosition, player.duration)) {
            cancelPreload()
            return
        }
        val metered = connectivity.isActiveNetworkMetered
        val bufferedAhead = (player.bufferedPosition - player.currentPosition).coerceAtLeast(0L)
        val targets = (0 until CloudPlaybackPolicy.UPCOMING_LIMIT).mapNotNull { slot ->
            val next = player.currentMediaItemIndex + 1 + slot
            val index = if (next >= player.mediaItemCount && player.repeatMode == Player.REPEAT_MODE_ALL &&
                player.mediaItemCount > 1) next % player.mediaItemCount else next
            if (index !in 0 until player.mediaItemCount || index == player.currentMediaItemIndex)
                return@mapNotNull null
            val uri = player.getMediaItemAt(index).localConfiguration?.uri ?: return@mapNotNull null
            if (!validCloudUri(uri)) return@mapNotNull null
            val revision = uri.getQueryParameter(REVISION) ?: return@mapNotNull null
            if (!CloudPlaybackPolicy.validRevision(revision)) return@mapNotNull null
            val bytes = CloudPlaybackPolicy.targetBytes(
                uri.getQueryParameter(SIZE)?.toLongOrNull() ?: 0L, slot, metered, bufferedAhead)
            if (bytes <= 0) return@mapNotNull null
            val spec = resolve(DataSpec.Builder().setUri(uri).setLength(bytes).build(), account)
            Target(CloudPlaybackPolicy.cacheKey(account.scope, revision), spec, bytes)
        }.distinctBy { it.key }

        // A changed queue, repeat setting, poorer connection or new current song
        // invalidates obsolete work immediately. Playback itself never waits.
        failedUntil.keys.retainAll(targets.map { it.key }.toSet())
        val now = SystemClock.elapsedRealtime()
        val target = try {
            targets.firstOrNull {
                now >= (failedUntil[it.key] ?: 0L) &&
                    !cache.isCached(it.key, 0L, it.bytes)
            }
        } catch (_: Exception) { null }
        val active = job
        if (active != null) {
            if (target == null || target.key != active.target.key || target.bytes != active.target.bytes)
                cancelPreload()
            return
        }
        if (target == null) return
        val next = try {
            Job(target, CacheWriter(factory.createDataSource(), target.spec, null, null))
        } catch (_: Exception) { return }
        job = next
        worker.execute {
            var failed = false
            try {
                next.writer.cache()
                // A bypassed/erroring cache must not trigger a fresh download every tick.
                failed = !cache.isCached(target.key, 0L, target.bytes)
            } catch (_: Exception) {
                failed = true
            } finally {
                main.post {
                    if (job === next) {
                        job = null
                        if (!closed && failed && !next.cancelled && session.scope == account.scope)
                            failedUntil[target.key] = SystemClock.elapsedRealtime() + CloudPlaybackPolicy.FAILURE_COOLDOWN_MS
                    }
                }
            }
        }
    }

    fun cancelPreload() {
        job?.let {
            if (!it.cancelled) {
                it.cancelled = true
                it.writer.cancel()
            }
        }
    }

    // The process-wide cache survives the service; no background preload is
    // left scheduled once its playback service is destroyed.
    fun close() {
        if (closed) return
        closed = true
        cancelPreload()
        failedUntil.clear()
    }
}
