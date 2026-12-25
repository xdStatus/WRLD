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
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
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
    // Persist actual playback time in the audio service, including background listening.
    private val listeningPrefs by lazy { getSharedPreferences("wrld-listening", MODE_PRIVATE) }
    private var lastListeningTickMs = 0L
    private var listeningMs = 0L
    private var lastListeningSaveMs = 0L
    private val listeningTick = object : Runnable {
        override fun run() {
            accumulateListeningTime()
            if (activePlayer?.isPlaying == true) mainHandler.postDelayed(this, 1000L)
        }
    }

    private fun accumulateListeningTime() {
        val now = SystemClock.elapsedRealtime()
        if (lastListeningTickMs != 0L) {
            listeningMs += (now - lastListeningTickMs).coerceIn(0L, 5000L)
        }
        lastListeningTickMs = if (activePlayer?.isPlaying == true) now else 0L
        if (now - lastListeningSaveMs >= 5000L || lastListeningTickMs == 0L) {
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
        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(cloudCache.dataSourceFactory))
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
        rollingShuffle = RollingShuffle(player)
        audioStore.prefs.registerOnSharedPreferenceChangeListener(preferenceListener)
        cloudPrefs.registerOnSharedPreferenceChangeListener(cloudListener)

        // History continues to be tracked independently of the Activity/UI.
        val history = HistoryStore(applicationContext)
        player.addListener(object : Player.Listener {
            override fun onEvents(player: Player, events: Player.Events) {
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
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) cancelNetworkRetry()
            }

            override fun onPlayerError(error: PlaybackException) {
                cloudCache.cancelPreload()
                scheduleNetworkRetry(player, error)
            }

            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                if (mediaItem?.mediaId != retryTrack) cancelNetworkRetry()
                if (player.isPlaying && mediaItem != null) {
                    history.record(mediaItem.mediaId)
                    if (::autoLibrary.isInitialized) autoLibrary.recordCarHistory(mediaItem.mediaId)
                }
                refreshEnvelopeLoop()
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) {
                    player.currentMediaItem?.mediaId?.let {
                        history.record(it)
                        if (::autoLibrary.isInitialized) autoLibrary.recordCarHistory(it)
                    }
                }
                refreshEnvelopeLoop()
                refreshListeningLoop()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (!playWhenReady) cancelNetworkRetry()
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
        autoLibrary = AutoMediaLibrary(applicationContext)
        val activity = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        mediaSession = MediaLibrarySession.Builder(this, player, autoLibrary)
            .setSessionActivity(activity).build()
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

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = mediaSession

    override fun onDestroy() {
        mainHandler.removeCallbacks(fadeTick)
        mainHandler.removeCallbacks(listeningTick)
        mainHandler.removeCallbacks(prefetchTick)
        cancelNetworkRetry()
        if (::cloudCache.isInitialized) cloudCache.cancelPreload()
        accumulateListeningTime()
        listeningPrefs.edit().putLong("totalMs", listeningMs).commit()
        if (::audioStore.isInitialized)
            audioStore.prefs.unregisterOnSharedPreferenceChangeListener(preferenceListener)
        cloudPrefs.unregisterOnSharedPreferenceChangeListener(cloudListener)
        rollingShuffle?.cancel()
        rollingShuffle = null
        activePlayer = null
        mediaSession?.player?.release()
        mediaSession?.release()
        mediaSession = null
        if (::autoLibrary.isInitialized) autoLibrary.close()
        if (::cloudCache.isInitialized) cloudCache.close()
        super.onDestroy()
    }
}
