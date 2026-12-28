package com.wrld.player

import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.mp3.Mp3Extractor
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import org.json.JSONObject
import android.app.PendingIntent
import android.content.Intent

/**
 * Owns audio processing so fades and the gapless preference continue to work
 * through Bluetooth, notification controls, and background playback.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {
    companion object {
        // Activity and service share the default app process and main looper.
        // The pool lives with this service, not with a particular Activity.
        internal var rollingShuffle: RollingShuffle? = null
            private set
        private var instance: PlaybackService? = null
        internal fun phonePlayer(): Player? = instance?.activePlayer
        internal fun mediaDiagnostics(): String = instance?.mediaDiagnosticsSnapshot() ?: "Playback service is not running."
        internal var phonePlaybackObserver: ((Player.Events) -> Unit)? = null
        internal fun carLuckChance(): Double? = instance?.luckChance()
        internal fun recentShuffleIds(): Set<String> =
            instance?.memory?.recentIds() ?: emptySet()
        internal fun listeningReport(month: String): org.json.JSONObject? =
            instance?.let { service ->
                service.refreshPlaybackProfile()
                service.accumulateListeningTime()
                service.memory?.report(month)
            }
        internal fun totalListeningMs(): Long = instance?.let {
            it.refreshPlaybackProfile()
            it.accumulateListeningTime()
            it.cloudLifetime ?: it.memory?.totalMs() ?: 0L
        } ?: 0L
        internal var cloudObserver: ((JSONObject) -> Unit)? = null
        internal var cloudHistoryObserver: ((String, CloudSync.Snapshot) -> Unit)? = null
        internal fun checkpoint() { instance?.let { it.saveResume(); it.cloudPulse(force = true) } }
        internal fun cloudCatalog(songs: List<Song>, likes: Set<String>) {
            instance?.let {
                it.refreshPlaybackProfile()
                it.updateCloudLink()
                if (it.cloudLink == null) return
                it.cloudCatalog = songs.associateBy { song -> song.id }
                it.cloudLikes = likes
                it.cloudPulse(force = true, restore = true)
            }
        }
        internal fun cloudLikes(likes: Set<String>) {
            instance?.let { service ->
                service.cloudLikes = likes
                service.refreshCarFavorites(likes)
            }
        }
        internal fun localFavoritesChanged() { instance?.refreshCarFavorites() }
        internal fun refreshCloudPlayback() { instance?.let { it.refreshPlaybackProfile(); it.updateCloudLink(); it.cloudPulse(force = true, restore = true) } }
        internal fun setCloudForeground(visible: Boolean) { instance?.setCloudVisibility(visible) }
        internal fun claimCloudPlayback() { instance?.markCloudAction() }
        internal fun setCloudLuck(data: JSONObject) { instance?.setLuck(data) }
        internal fun requestCloudStats(month: String, callback: (JSONObject?) -> Unit) {
            val service = instance
            if (service == null) callback(null) else service.cloudReport(month, callback)
        }
    }
    private fun refreshCarFavorites(likes: Set<String>? = null) {
        if (::autoLibrary.isInitialized) mediaSession?.let {
            try { autoLibrary.updateFavorites(it, likes) }
            catch (error: Exception) { android.util.Log.w("WRLDCar", "Could not refresh car favorites", error) }
        }
    }
    private var mediaSession: MediaLibrarySession? = null
    private lateinit var autoLibrary: AutoMediaLibrary
    private var activePlayer: ExoPlayer? = null
    private lateinit var audioStore: AudioSettingsStore
    private var audioSettings = AudioSettings()
    private lateinit var cloudCache: CloudPlaybackCache
    private val cloudPrefs by lazy { getSharedPreferences("wrld-cloud", MODE_PRIVATE) }
    private val cloudListener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == "worker_token_ciphertext" || key == "worker_token_nonce" || key == "source") {
            if (::autoLibrary.isInitialized) autoLibrary.invalidate()
            refreshCloudAuthorization()
            refreshPlaybackProfile()
            updateCloudLink()
            cancelNetworkRetry()
            refreshCloudPrefetch()
        }
    }

    private fun refreshCloudAuthorization() {
        val token = CloudSecrets.read(this)
        cloudCache.updateSession(token, cloudPrefs.getString("source", "device") == "cloud")
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private var retryTrack: String? = null
    private var retryAttempts = 0
    private val prefetchTick = object : Runnable {
        override fun run() {
            val player = activePlayer ?: return
            cloudCache.tick(player)
            if (player.playWhenReady && player.playbackState != Player.STATE_ENDED && cloudCache.isCloudItem(player))
                mainHandler.postDelayed(this, CloudPlaybackPolicy.CHECK_INTERVAL_MS)
        }
    }

    private fun refreshCloudPrefetch() {
        mainHandler.removeCallbacks(prefetchTick)
        if (!::cloudCache.isInitialized) return
        val player = activePlayer
        if (player != null && player.playWhenReady && player.playbackState != Player.STATE_ENDED &&
            cloudCache.isCloudItem(player)) {
            cloudCache.tick(player)
            mainHandler.postDelayed(prefetchTick, CloudPlaybackPolicy.CHECK_INTERVAL_MS)
        } else cloudCache.cancelPreload()
    }

    private val retryNetworkPlayback = object : Runnable {
        override fun run() {
            val player = activePlayer ?: return
            if (!player.playWhenReady || !cloudCache.isCloudItem(player) ||
                player.currentMediaItem?.mediaId != retryTrack) {
                cancelNetworkRetry()
                return
            }
            if (!cloudCache.networkAvailable()) {
                mainHandler.postDelayed(this, 5_000L)
                return
            }
            // Media3 retains the failed media item and playback position.
            player.prepare()
        }
    }

    private fun cancelNetworkRetry() {
        mainHandler.removeCallbacks(retryNetworkPlayback)
        retryTrack = null
        retryAttempts = 0
    }

    private fun scheduleNetworkRetry(player: Player, error: PlaybackException) {
        val httpStatus = generateSequence<Throwable>(error) { it.cause }
            .filterIsInstance<HttpDataSource.InvalidResponseCodeException>()
            .firstOrNull()?.responseCode
        val retryable = error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
            error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
            (httpStatus != null && httpStatus in 500..599)
        if (!player.playWhenReady || !cloudCache.isCloudItem(player) || !retryable) {
            cancelNetworkRetry()
            return
        }
        val track = player.currentMediaItem?.mediaId ?: return
        if (retryTrack != track) {
            retryTrack = track
            retryAttempts = 0
        }
        mainHandler.removeCallbacks(retryNetworkPlayback)
        mainHandler.postDelayed(retryNetworkPlayback, CloudPlaybackPolicy.retryDelay(retryAttempts++))
    }
    private var cloudLink: CloudPlaybackLink? = null
    private var syncToken = ""
    private var cloudCatalog = emptyMap<String, Song>()
    private var cloudLikes = emptySet<String>()
    private var cloudLifetime: Long? = null
    private var cloudLuck: JSONObject? = null
    private var pendingLuck: JSONObject? = null
    private var cloudClaim = false
    private var cloudEngaged = false
    private var cloudActionEpoch = 0L
    private var cloudSeenRevision = 0L
    private var cloudLastPulse = 0L
    private var cloudLastStats = 0L
    private var cloudDeferred = false
    private var cloudRestoreDeferred = false
    private var cloudForeground = false
    private var cloudRemoteQueue = ""
    private var cloudFollowUntil = 0L
    private val cloudHeartbeatMs = 10_000L
    private val cloudFollowLeaseMs = 30_000L
    private val cloudPoll = object : Runnable {
        override fun run() {
            if (!cloudForeground) return
            // When both players are idle, no periodic network requests.
            if (activePlayer?.isPlaying == true || SystemClock.elapsedRealtime() < cloudFollowUntil) {
                cloudPulse(restore = true)
                mainHandler.postDelayed(this, cloudHeartbeatMs)
            }
        }
    }
    private fun setCloudVisibility(visible: Boolean) {
        cloudForeground = visible
        mainHandler.removeCallbacks(cloudPoll)
        if (visible) {
            refreshPlaybackProfile()
            updateCloudLink()
            cloudPulse(force = true, restore = true)
            if (activePlayer?.isPlaying == true || SystemClock.elapsedRealtime() < cloudFollowUntil)
                mainHandler.postDelayed(cloudPoll, cloudHeartbeatMs)
        }
    }
    private val cloudRetry = Runnable { cloudPulse(force = true) }

    private fun updateCloudLink() {
        val token = if (profile?.cloud == true && CloudSecrets.googleProfile(this) != null)
            CloudSecrets.read(this) else ""
        val valid = token.takeIf { it.matches(Regex("gacct_[a-f0-9]{64}")) }.orEmpty()
        if (valid == syncToken) return
        cloudLink?.close()
        mainHandler.removeCallbacks(cloudRetry)
        syncToken = valid
        cloudLink = if (valid.isNotBlank()) CloudPlaybackLink(this, valid) else null
        cloudCatalog = emptyMap(); cloudLikes = emptySet()
        cloudLifetime = null; cloudLuck = null; pendingLuck = null
        cloudClaim = false; cloudEngaged = false; cloudActionEpoch++
        cloudSeenRevision = 0L; cloudLastPulse = 0L; cloudLastStats = 0L
        cloudDeferred = false; cloudRestoreDeferred = false; cloudRemoteQueue = ""; cloudFollowUntil = 0L
        if (cloudLink != null) {
            val stored = getSharedPreferences("wrld-cloud-luck-" + profile?.key, MODE_PRIVATE)
            pendingLuck = runCatching { JSONObject(stored.getString("pending", "{}")) }
                .getOrNull()?.takeIf { it.has("enabled") }
        }
    }

    private fun markCloudAction() {
        if (cloudLink == null || restoring) return
        cloudActionEpoch++
        cloudClaim = true; cloudEngaged = true; cloudRemoteQueue = ""
        mainHandler.removeCallbacks(cloudRetry)
        mainHandler.postDelayed(cloudRetry, 500L)
    }

    private fun setLuck(data: JSONObject) {
        if (cloudLink == null) return
        val value = data.optDouble("multiplier", Double.NaN)
        if (!value.isFinite() || value !in 1.0..10.0 || !data.has("enabled")) return
        val luck = JSONObject().put("enabled", data.optBoolean("enabled")).put("multiplier", value).put("initialize", data.optBoolean("initialize"))
        pendingLuck = luck; cloudLuck = luck
        getSharedPreferences("wrld-cloud-luck-" + profile?.key, MODE_PRIVATE).edit()
            .putString("pending", luck.toString()).apply()
        mainHandler.removeCallbacks(cloudRetry)
        mainHandler.postDelayed(cloudRetry, 650L)
    }

    private fun cloudPulse(force: Boolean = false, restore: Boolean = false) {
        val link = cloudLink ?: return
        if (profile?.cloud != true || restoring) return
        if (::autoLibrary.isInitialized) autoLibrary.flushCloudHistory()
        val now = SystemClock.elapsedRealtime()
        if (!force && now - cloudLastPulse < cloudHeartbeatMs) return
        if (link.busy) {
            if (force) cloudDeferred = true
            cloudRestoreDeferred = cloudRestoreDeferred || restore
            return
        }
        val player = activePlayer ?: return
        val epoch = cloudActionEpoch
        val claim = cloudClaim
        val snapshot = if (cloudEngaged) profile?.let { CloudPlaybackLink.snapshot(player, rollingShuffle, it) } else null
        val luck = pendingLuck
        val statsDue = cloudLastStats == 0L || now - cloudLastStats >= 45_000L || (force && !player.playWhenReady && now - cloudLastStats >= 5000L)
        val stats = if (statsDue) memory?.exportCloudStats(cloudLastStats == 0L).orEmpty() else emptyMap()
        if (!link.exchange(snapshot, claim, luck, stats) { result ->
            if (cloudLink !== link) return@exchange
            if (result != null) {
                if (statsDue && (stats.isEmpty() || result.optBoolean("statsAccepted"))) cloudLastStats = now
                val remoteLuck = result.optJSONObject("luck")?.optJSONObject("data")
                if (luck != null && pendingLuck?.toString() == luck.toString() && remoteLuck != null && result.optBoolean("luckAccepted")) {
                    pendingLuck = null
                    getSharedPreferences("wrld-cloud-luck-" + profile?.key, MODE_PRIVATE).edit().remove("pending").apply()
                }
                if (pendingLuck == null && remoteLuck != null) {
                    cloudLuck = remoteLuck
                    rollingShuffle?.updateLuck(luckChance())
                }
                result.optJSONObject("report")?.let { cloudLifetime = it.optLong("lifetimeMs") }
                val session = result.optJSONObject("session")
                val revision = session?.optLong("revision") ?: 0L
                val remote = session?.optJSONObject("data")
                val serverTime = result.optLong("serverTime", System.currentTimeMillis())
                cloudFollowUntil = if (session?.optString("device") != link.device && remote?.optBoolean("playing") == true)
                    SystemClock.elapsedRealtime() + (cloudFollowLeaseMs - (serverTime - remote.optLong("updatedAt")).coerceAtLeast(0L)).coerceAtLeast(0L)
                else 0L
                // Never interrupt active playback or apply a stale response
                // after an explicit tap. Remote checkpoints restore paused.
                if (restore && !claim && epoch == cloudActionEpoch && !player.playWhenReady &&
                    revision > cloudSeenRevision && remote != null && cloudCatalog.isNotEmpty() &&
                    (session?.optString("device") != link.device || player.mediaItemCount == 0)) {
                    val queueSignature = JSONObject(remote.toString()).apply { remove("positionMs"); remove("playing"); remove("updatedAt") }.toString()
                    var restored = false
                    restoring = true
                    try {
                        val index = remote.optInt("index", -1)
                        val id = remote.optJSONArray("items")?.optString(index)
                        if (cloudRemoteQueue == queueSignature && index in 0 until player.mediaItemCount &&
                            player.currentMediaItemIndex == index && player.currentMediaItem?.mediaId == id) {
                            // For position-only updates, do not reconstruct the
                            // queue or rolling pool every ten seconds.
                            player.seekTo(index, remote.optLong("positionMs").coerceIn(0L, 86400000L))
                            restored = true
                        } else {
                            restored = rollingShuffle?.let { CloudPlaybackLink.restore(remote, player, it, cloudCatalog, cloudLikes, luckChance(), this) } == true
                        }
                    } finally { restoring = false }
                    if (restored) {
                        cloudRemoteQueue = queueSignature
                        cloudSeenRevision = revision
                        queueDirty = true
                        cloudEngaged = false
                        saveResume()
                    }
                }
                if (session?.optString("device") == link.device)
                    cloudSeenRevision = maxOf(cloudSeenRevision, revision)
                cloudObserver?.invoke(JSONObject().put("luck", cloudLuck ?: JSONObject.NULL)
                    .put("lifetimeMs", cloudLifetime ?: JSONObject.NULL))
            }
            // Keep a user's explicit playback claim until the server acknowledges
            // it, but retry on the paced poll/playing loop instead of spinning.
            if (claim && result?.optBoolean("sessionAccepted") != true &&
                epoch == cloudActionEpoch && cloudEngaged && snapshot != null) cloudClaim = true
            // An initial check discovers remote playback; its short lease keeps
            // a visible follower updated only while the other device is playing.
            if (cloudForeground && (activePlayer?.isPlaying == true || SystemClock.elapsedRealtime() < cloudFollowUntil)) {
                mainHandler.removeCallbacks(cloudPoll)
                mainHandler.postDelayed(cloudPoll, cloudHeartbeatMs)
            }
            val deferred = cloudDeferred
            val restoreAgain = cloudRestoreDeferred
            cloudDeferred = false; cloudRestoreDeferred = false
            if (deferred || restoreAgain) mainHandler.postDelayed({ cloudPulse(force = true, restore = restoreAgain) }, 250L)
        }) return
        cloudLastPulse = now
        if (claim) cloudClaim = false
    }

    private fun luckChance(): Double? = cloudLuck?.takeIf { it.optBoolean("enabled") }
        ?.optDouble("multiplier")?.takeIf { it.isFinite() }?.times(.025)

    private fun cloudReport(month: String, callback: (JSONObject?) -> Unit) {
        refreshPlaybackProfile()
        accumulateListeningTime()
        val local = memory?.report(month)
        val link = cloudLink
        if (link == null || local == null) { callback(local); return }
        val selected = local.optString("month")
        link.report(selected, memory?.exportCloudStats(all = cloudLastStats == 0L, requested = selected).orEmpty()) { report ->
            if (cloudLink !== link) return@report
            if (report == null) { callback(local.put("cloudSynced", false)); return@report }
            val rows = report.optJSONArray("top") ?: org.json.JSONArray()
            for (i in 0 until rows.length()) {
                val row = rows.optJSONObject(i) ?: continue
                val song = cloudCatalog[row.optString("id")]
                row.put("title", song?.title ?: "Unavailable song").put("artist", song?.artist.orEmpty())
            }
            cloudLifetime = report.optLong("lifetimeMs")
            callback(report.put("months", local.optJSONArray("months")).put("cloudSynced", true))
        }
    }

    private var profile: PlaybackProfile? = null
    private var memory: ListeningMemory? = null
    private var resumeStore: PlaybackResumeStore? = null
    private var lastListenedItem: MediaItem? = null
    private var queueDirty = false
    private var restoring = false
    private val resumeTick = Runnable { saveResume() }
    private var lastResumeMs = 0L

    private fun refreshPlaybackProfile() {
        val next = PlaybackProfile.current(this)
        if (next == profile) return
        // Attribute the final fraction of listening to the old profile, not
        // the account which just signed in.
        accumulateListeningTime()
        memory?.flush()
        mainHandler.removeCallbacks(resumeTick)
        lastListeningTickMs = 0L
        lastListenedItem = null
        queueDirty = false
        profile = next
        memory = next?.let { ListeningMemory(this, it) }
        resumeStore = next?.let { PlaybackResumeStore(this, it) }
        // Never serialize a stale cloud queue under new account credentials.
        // Existing source switching stops the old queue; also guard service-only changes.
        if ((activePlayer?.mediaItemCount ?: 0) > 0) rollingShuffle?.clearPlayback()
    }

    private fun scheduleResume(queueChanged: Boolean = false) {
        if (restoring) return
        queueDirty = queueDirty || queueChanged
        mainHandler.removeCallbacks(resumeTick)
        mainHandler.postDelayed(resumeTick, 450L)
    }

    private fun saveResume() {
        if (restoring) return
        val player = activePlayer ?: return
        mainHandler.removeCallbacks(resumeTick)
        try { resumeStore?.save(player, rollingShuffle, queueDirty) }
        catch (_: Exception) { return }
        queueDirty = false
        lastResumeMs = SystemClock.elapsedRealtime()
        cloudPulse()
    }

    // Persist actual playback time in the audio service, including background listening.
    private val listeningPrefs by lazy { getSharedPreferences("wrld-listening", MODE_PRIVATE) }
    private var lastListeningTickMs = 0L
    private var listeningMs = 0L
    private var lastListeningSaveMs = 0L
    private val listeningTick = object : Runnable {
        override fun run() {
            accumulateListeningTime()
            if (SystemClock.elapsedRealtime() - lastResumeMs >= 5000L) saveResume()
            if (activePlayer?.isPlaying == true) mainHandler.postDelayed(this, 1000L)
        }
    }

    private fun accumulateListeningTime() {
        val now = SystemClock.elapsedRealtime()
        if (lastListeningTickMs != 0L) {
            val elapsed = (now - lastListeningTickMs).coerceIn(0L, 5000L)
            listeningMs += elapsed
            lastListenedItem?.let { item ->
                memory?.add(item, elapsed)
            }
        }
        val playing = activePlayer?.takeIf { it.isPlaying }?.currentMediaItem
            ?.takeIf { profile?.allows(it) == true }
        if (playing?.mediaId != lastListenedItem?.mediaId) {
            memory?.flush()
            if (playing != null) memory?.heard(playing.mediaId)
        }
        lastListenedItem = playing
        lastListeningTickMs = if (activePlayer?.isPlaying == true) now else 0L
        if (now - lastListeningSaveMs >= 5000L || lastListeningTickMs == 0L) {
            memory?.flush()
            listeningPrefs.edit().putLong("totalMs", listeningMs).apply()
            lastListeningSaveMs = now
        }
    }

    private fun refreshListeningLoop() {
        accumulateListeningTime()
        mainHandler.removeCallbacks(listeningTick)
        if (activePlayer?.isPlaying == true) mainHandler.postDelayed(listeningTick, 1000L)
    }


    private val fadeTick = object : Runnable {
        override fun run() {
            applyVolumeEnvelope()
            if (activePlayer?.isPlaying == true &&
                (audioSettings.fadeIn || audioSettings.fadeOut)) {
                mainHandler.postDelayed(this, 50L)
            }
        }
    }

    private val preferenceListener = SharedPreferences.OnSharedPreferenceChangeListener { prefs, key ->
        if (key == "fadeIn" || key == "fadeOut" ||
            key == "gapless" || key == "fadeDurationMs") {
            audioSettings = audioStore.read()
            activePlayer?.setPauseAtEndOfMediaItems(!audioSettings.gapless)
        }
        refreshEnvelopeLoop()
    }

    override fun onCreate() {
        super.onCreate()
        listeningMs = listeningPrefs.getLong("totalMs", 0L).coerceAtLeast(0L)
        audioStore = AudioSettingsStore(applicationContext)
        audioSettings = audioStore.read()

        cloudCache = CloudPlaybackCache(applicationContext)
        refreshCloudAuthorization()
        // Use proper container seek maps when available, with indexed MP3 seeking
        // for tracks that lack a usable VBR table and CBR seeking for supported formats.
        val extractors = DefaultExtractorsFactory()
            .setConstantBitrateSeekingEnabled(true)
            .setMp3ExtractorFlags(Mp3Extractor.FLAG_ENABLE_INDEX_SEEKING)
        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(cloudCache.dataSourceFactory, extractors))
            // Change streaming buffer policy only; on-device playback retains its defaults.
            .setLoadControl(DefaultLoadControl.Builder()
                .setBufferDurationsMsForStreaming(45_000, 90_000, 1_500, 4_000)
                .build())
            .build().apply {
            setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true
            )
            setHandleAudioBecomingNoisy(true)
            setPauseAtEndOfMediaItems(!audioSettings.gapless)
            volume = 1f
        }
        activePlayer = player
        instance = this
        rollingShuffle = RollingShuffle(player) { scheduleResume(true) }
        refreshPlaybackProfile()
        updateCloudLink()
        audioStore.prefs.registerOnSharedPreferenceChangeListener(preferenceListener)
        cloudPrefs.registerOnSharedPreferenceChangeListener(cloudListener)

        // History continues to be tracked independently of the Activity/UI.
        val history = HistoryStore(applicationContext)
        player.addListener(object : Player.Listener {
            override fun onEvents(player: Player, events: Player.Events) {
                if (profile == null && player.mediaItemCount > 0 && !restoring) {
                    val next = PlaybackProfile.current(this@PlaybackService)
                    if (next != null && player.currentMediaItem?.let(next::allows) == true) {
                        profile = next
                        memory = ListeningMemory(this@PlaybackService, next)
                        resumeStore = PlaybackResumeStore(this@PlaybackService, next)
                        updateCloudLink()
                    }
                }
                // History belongs to the service, not the Activity or the car.
                // A paused remote checkpoint is not a listening event.
                if (!restoring && player.isPlaying &&
                    (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION) ||
                        events.contains(Player.EVENT_IS_PLAYING_CHANGED))) {
                    val item = player.currentMediaItem
                    val scope = profile
                    if (item != null && scope != null && scope.allows(item)) {
                        if (scope.cloud && ::autoLibrary.isInitialized)
                            autoLibrary.recordCloudHistory(item.mediaId, syncToken)
                        else if (!scope.cloud) history.record(item.mediaId)
                    }
                }
                if (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION) ||
                    events.contains(Player.EVENT_TIMELINE_CHANGED)) {
                    try {
                        rollingShuffle?.reconcile()
                    } catch (error: Exception) {
                        android.util.Log.e("WRLDRollingShuffle", "Could not refill queue", error)
                        rollingShuffle?.cancel()
                    }
                }
                if (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION) ||
                    events.contains(Player.EVENT_TIMELINE_CHANGED) ||
                    events.contains(Player.EVENT_PLAYBACK_STATE_CHANGED) ||
                    events.contains(Player.EVENT_IS_PLAYING_CHANGED) ||
                    events.contains(Player.EVENT_PLAY_WHEN_READY_CHANGED) ||
                    events.contains(Player.EVENT_REPEAT_MODE_CHANGED) ||
                    events.contains(Player.EVENT_POSITION_DISCONTINUITY)) {
                    refreshCloudPrefetch()
                }
                if (events.contains(Player.EVENT_TIMELINE_CHANGED) ||
                    events.contains(Player.EVENT_REPEAT_MODE_CHANGED)) scheduleResume(true)
                else if (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION) ||
                    events.contains(Player.EVENT_POSITION_DISCONTINUITY) ||
                    events.contains(Player.EVENT_PLAY_WHEN_READY_CHANGED) ||
                    (events.contains(Player.EVENT_PLAYBACK_STATE_CHANGED) && player.playbackState == Player.STATE_ENDED)) scheduleResume()
                // Do not wait for the compatibility session's asynchronous
                // player-info/artwork updates to reach the phone WebView.
                try { phonePlaybackObserver?.invoke(events) }
                catch (error: Exception) { android.util.Log.w("WRLDPhone", "Could not refresh UI", error) }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) cancelNetworkRetry()
            }

            override fun onPlayerError(error: PlaybackException) {
                cloudCache.cancelPreload()
                scheduleNetworkRetry(player, error)
            }

            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                refreshCarFavorites()
                if (mediaItem?.mediaId != retryTrack) cancelNetworkRetry()
                refreshEnvelopeLoop()
                refreshListeningLoop()
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                refreshEnvelopeLoop()
                refreshListeningLoop()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (!playWhenReady) {
                    cancelNetworkRetry()
                    if (cloudEngaged && !restoring) {
                        mainHandler.removeCallbacks(cloudRetry)
                        mainHandler.postDelayed(cloudRetry, 300L)
                    }
                } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST) markCloudAction()
                // Non-gapless mode deliberately inserts a small pause between
                // automatically advancing tracks. Manual pause remains manual.
                if (!playWhenReady && !audioSettings.gapless &&
                    reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
                    mainHandler.postDelayed({
                        if (activePlayer === player &&
                            !audioSettings.gapless &&
                            player.playbackState != Player.STATE_ENDED &&
                            !player.playWhenReady) {
                            player.play()
                        }
                    }, 400L)
                }
            }
        })
        autoLibrary = AutoMediaLibrary(applicationContext) { token, snapshot ->
            if (syncToken == token && profile?.cloud == true) cloudHistoryObserver?.invoke(token, snapshot)
        }
        val activity = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        mediaSession = MediaLibrarySession.Builder(this, player, autoLibrary)
            .setSessionActivity(activity).build()
        restoring = true
        try {
            rollingShuffle?.let { resumeStore?.restore(player, it) }
        } finally { restoring = false }
        queueDirty = false
        refreshCarFavorites()
    }

    private fun refreshEnvelopeLoop() {
        mainHandler.removeCallbacks(fadeTick)
        applyVolumeEnvelope()
        if (activePlayer?.isPlaying == true &&
            (audioSettings.fadeIn || audioSettings.fadeOut)) {
            mainHandler.postDelayed(fadeTick, 50L)
        }
    }

    private fun applyVolumeEnvelope() {
        val player = activePlayer ?: return
        var gain = 1f
        if (player.currentMediaItem != null) {
            val position = player.currentPosition.coerceAtLeast(0L)
            val duration = player.duration
            val fadeLength = if (duration > 0L && duration != C.TIME_UNSET)
                minOf(audioSettings.fadeDurationMs.toLong(), duration / 2L).coerceAtLeast(1L)
                else audioSettings.fadeDurationMs.toLong()
            if (audioSettings.fadeIn && position < fadeLength)
                gain = minOf(gain, position.toFloat() / fadeLength)
            if (audioSettings.fadeOut && duration != C.TIME_UNSET &&
                duration > 0L && duration - position < fadeLength)
                gain = minOf(gain, (duration - position).coerceAtLeast(0L).toFloat() / fadeLength)
        }
        player.volume = gain.coerceIn(0f, 1f)
    }

    // Local, on-demand read-only diagnostic. Never include account details,
    // track IDs/titles, URLs, or credentials, and never perform network work.
    private fun mediaDiagnosticsSnapshot(): String = buildString {
        val player = activePlayer
        val session = mediaSession
        appendLine("Android SDK: ${android.os.Build.VERSION.SDK_INT}")
        appendLine("Player playing: ${player?.isPlaying}")
        appendLine("Player state: ${player?.playbackState}")
        appendLine("Player queue size: ${player?.mediaItemCount}")
        appendLine("Player source: ${if (player?.currentMediaItem?.mediaId?.startsWith("r2_") == true) "cloud" else "device"}")
        appendLine("Player duration ms: ${player?.duration}")
        appendLine("Item metadata duration ms: ${player?.currentMediaItem?.mediaMetadata?.durationMs}")
        appendLine("Player seekable: ${player?.isCurrentMediaItemSeekable}")
        appendLine("Player seek command: ${player?.isCommandAvailable(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)}")
        appendLine("Media session exists: ${session != null}")
        appendLine("Notification controller connected: ${session?.mediaNotificationControllerInfo != null}")
        if (::autoLibrary.isInitialized) appendLine(autoLibrary.notificationDiagnostics())
        if (session != null) {
            try {
                val platform = android.media.session.MediaController(this@PlaybackService, session.platformToken)
                val metadata = platform.metadata
                val state = platform.playbackState
                val durationKey = android.media.MediaMetadata.METADATA_KEY_DURATION
                val displayIcon = metadata?.getString(android.media.MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI)
                val albumArtwork = metadata?.getString(android.media.MediaMetadata.METADATA_KEY_ALBUM_ART_URI)
                appendLine("Platform metadata present: ${metadata != null}")
                appendLine("Platform separate thumbnail: ${!displayIcon.isNullOrBlank() && !albumArtwork.isNullOrBlank() && displayIcon != albumArtwork}")
                appendLine("Platform duration ms: ${metadata?.takeIf { it.containsKey(durationKey) }?.getLong(durationKey)}")
                appendLine("Platform playback state: ${state?.state}")
                appendLine("Platform action mask: ${state?.actions}")
                appendLine("Platform seek action: ${((state?.actions ?: 0L) and android.media.session.PlaybackState.ACTION_SEEK_TO) != 0L}")
                appendLine("Platform custom actions: ${state?.customActions?.size}")
            } catch (e: Exception) {
                appendLine("Platform diagnostic error: ${e.javaClass.simpleName}")
            }
        }
        try {
            val manager = getSystemService(android.app.NotificationManager::class.java) ?: error("NotificationManager is unavailable")
            val notifications = manager.activeNotifications
            val media = notifications.filter { it.notification.extras?.containsKey(android.app.Notification.EXTRA_MEDIA_SESSION) == true }
            appendLine("App notifications enabled: ${manager.areNotificationsEnabled()}")
            appendLine("Posted app notifications: ${notifications.size}")
            appendLine("Posted media notifications: ${media.size}")
            appendLine("Media channel importance: ${media.map { manager.getNotificationChannel(it.notification.channelId)?.importance }}")
        } catch (e: Exception) {
            appendLine("Notification diagnostic error: ${e.javaClass.simpleName}")
        }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = mediaSession

    override fun onDestroy() {
        saveResume()
        mainHandler.removeCallbacks(resumeTick)
        mainHandler.removeCallbacks(cloudRetry)
        mainHandler.removeCallbacks(cloudPoll)
        cloudForeground = false
        cloudLink?.close(); cloudLink = null
        mainHandler.removeCallbacks(fadeTick)
        mainHandler.removeCallbacks(listeningTick)
        mainHandler.removeCallbacks(prefetchTick)
        cancelNetworkRetry()
        if (::cloudCache.isInitialized) cloudCache.cancelPreload()
        accumulateListeningTime()
        memory?.flush()
        listeningPrefs.edit().putLong("totalMs", listeningMs).commit()
        if (::audioStore.isInitialized)
            audioStore.prefs.unregisterOnSharedPreferenceChangeListener(preferenceListener)
        cloudPrefs.unregisterOnSharedPreferenceChangeListener(cloudListener)
        rollingShuffle?.cancel()
        rollingShuffle = null
        if (instance === this) instance = null
        activePlayer = null
        mediaSession?.player?.release()
        mediaSession?.release()
        mediaSession = null
        if (::autoLibrary.isInitialized) autoLibrary.close()
        if (::cloudCache.isInitialized) cloudCache.close()
        super.onDestroy()
    }
}
