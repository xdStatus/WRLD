package com.wrld.player

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import androidx.work.WorkManager
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var collections: CollectionStore
    private lateinit var history: HistoryStore
    private lateinit var audioSettings: AudioSettingsStore
    private lateinit var cloudDurations: CloudDurationIndex
    private var durationIndexRunning = false
    private var durationCycle = 0L
    private val metadataExecutor = Executors.newSingleThreadExecutor()
    private var uploadGeneration = 0L
    private var durationUploadRunning = false
    private var durationUploadBlocked = false
    private var cloudDurationStore = false
    private var cloudInviteSupport = false
    private val playbackVerified = mutableSetOf<String>()
    private val rejectedUploads = mutableSetOf<String>()
    private var inviteInFlight = false
    private val executor = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    private var songs: List<Song> = emptyList()
    private var localSongs: List<Song> = emptyList()
    private var localSongsPayload: String? = null
    private var musicSource = "device"
    private var cloudAddress = ""
    private var webReady = false
    private var uiActive = false
    private var lastPlayerPayload: String? = null
    private var libraryLoading = false
    private var cloudRequestVersion = 0
    private var queueOpened = false
    private var sortMenuVisible = false
    private var sortBackCallback: android.window.OnBackInvokedCallback? = null
    private var cloudCollections = JSONObject().put("liked", JSONArray())
        .put("playlists", JSONArray()).put("history", JSONArray()).put("listeningMs", 0L)
    private var cloudCollectionsReady = false
    private var cloudSyncBusy = false
    private var cloudSyncEpoch = 0L
    private var lastCloudPlayedId = ""

    private fun refreshCloudCollections() {
        if (musicSource != "cloud" || cloudSyncBusy) return
        val token = CloudSecrets.read(this)
        if (token.isBlank()) return
        cloudSyncBusy = true
        val syncEpoch = cloudSyncEpoch
        executor.execute {
            try {
                val snapshot = CloudSync.fetch(token)
                runOnUiThread {
                    if (syncEpoch == cloudSyncEpoch && musicSource == "cloud" && CloudSecrets.read(this) == token) {
                        cloudCollections = CloudCollectionMerge.normalized(snapshot.data)
                        cloudCollectionsReady = true
                        sendCollections()
                        sendHistory()
                    }
                }
            } catch (error: Exception) {
                showError("Cloud sync unavailable: " + (error.message ?: "connection failed"))
            } finally {
                runOnUiThread { if (syncEpoch == cloudSyncEpoch) cloudSyncBusy = false }
            }
        }
    }

    private fun mutateCloudCollections(change: (JSONObject) -> JSONObject) {
        if (cloudSyncBusy) {
            showError("Cloud sync busy. Please try again.")
            return
        }
        val token = CloudSecrets.read(this)
        if (token.isBlank()) {
            showError("Connect WRLD Cloud first.")
            return
        }
        cloudSyncBusy = true
        val syncEpoch = cloudSyncEpoch
        executor.execute {
            try {
                var current = CloudSync.fetch(token)
                var saved: CloudSync.Snapshot? = null
                for (attempt in 0..2) {
                    try {
                        saved = CloudSync.save(token, current.revision,
                            CloudCollectionMerge.normalized(change(current.data)))
                        break
                    } catch (conflict: CloudSync.Conflict) {
                        current = conflict.current
                    }
                }
                val result = saved ?: throw IllegalStateException("Cloud changed repeatedly")
                runOnUiThread {
                    if (syncEpoch == cloudSyncEpoch && musicSource == "cloud" && CloudSecrets.read(this) == token) {
                        cloudCollections = CloudCollectionMerge.normalized(result.data)
                        cloudCollectionsReady = true
                        sendCollections()
                        sendHistory()
                    }
                }
            } catch (error: Exception) {
                showError("Cloud sync save failed: " + (error.message ?: "connection failed"))
            } finally {
                runOnUiThread { if (syncEpoch == cloudSyncEpoch) cloudSyncBusy = false }
            }
        }
    }

    // Isolated preview smoke verification of the direct-to-library startup.
    private fun logStartupProbe() {
        if (!webReady || isFinishing) return
        web.evaluateJavascript("""
            (function() {
                var brand = document.querySelector('.brand-text strong');
                return window.WRLD && document.getElementById('list') &&
                    brand && getComputedStyle(brand).opacity === '1' &&
                    !document.getElementById('wrldIntro') ? 'ready' : 'failed';
            })();
        """.trimIndent()) { value ->
            android.util.Log.i("WRLDStartupCheck", "launch: $value")
        }
    }
    @Volatile private var verifiedUpdateUrl: String? = null

    private fun appVersion(): String =
        packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"

    private val tick = object : Runnable {
        override fun run() {
            if (!uiActive || !webReady || controller?.isPlaying != true) return
            sendPlayerState()
            handler.postDelayed(this, 600L)
        }
    }

    // PlaybackService owns audio. The WebView only needs position ticks when
    // the Activity is visible and the song is actually advancing.
    private fun refreshPlayerTick() {
        handler.removeCallbacks(tick)
        if (uiActive && webReady && controller?.isPlaying == true) {
            handler.postDelayed(tick, 600L)
        }
    }

    // Only intercept Android Back while the floating sort panel is visible.
    // Leaving the popup restores the Activity's ordinary system-back behavior.
    private fun updateSortMenuBack(visible: Boolean) {
        sortMenuVisible = visible && uiActive && !isFinishing
        if (Build.VERSION.SDK_INT >= 33) {
            if (sortMenuVisible && sortBackCallback == null) {
                val callback = android.window.OnBackInvokedCallback {
                    updateSortMenuBack(false)
                    sendScript("window.WRLD.dismissSortMenu();")
                }
                onBackInvokedDispatcher.registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_OVERLAY, callback
                )
                sortBackCallback = callback
            } else if (!sortMenuVisible) {
                sortBackCallback?.let { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) }
                sortBackCallback = null
            }
        }
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (sortMenuVisible) {
            updateSortMenuBack(false)
            sendScript("window.WRLD.dismissSortMenu();")
        } else {
            super.onBackPressed()
        }
    }

    override fun onResume() {
        super.onResume()
        uiActive = true
        web.onResume()
        lastPlayerPayload = null
        sendScript("window.WRLD.setUiActive(true);")
        sendPlayerState()
        if (queueOpened) sendQueue()
        refreshPlayerTick()
        durationUploadBlocked = false
        uploadCloudDurations()
        startCloudDurations()
    }

    override fun onPause() {
        uiActive = false
        stopCloudDurations()
        updateSortMenuBack(false)
        handler.removeCallbacks(tick)
        sendScript("window.WRLD.setUiActive(false);")
        web.onPause()
        super.onPause()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Unregister legacy update-alert jobs from older WRLD versions and
        // dismiss their existing notifications. Manual update checks remain.
        clearLegacyUpdateNotifications()
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        collections = CollectionStore(this)
        history = HistoryStore(this)
        audioSettings = AudioSettingsStore(this)
        cloudDurations = CloudDurationIndex(applicationContext)
        val cloudPrefs = getSharedPreferences("wrld-cloud", MODE_PRIVATE)
        cloudAddress = CloudLibrary.BASE_URL
        musicSource = if (cloudPrefs.getString("source", "device") == "cloud") "cloud" else "device"
        web = WebView(this).apply {
            setBackgroundColor(Color.rgb(5, 5, 5))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = false
            settings.blockNetworkLoads = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            @Suppress("DEPRECATION")
            settings.allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            settings.allowUniversalAccessFromFileURLs = false
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?, request: WebResourceRequest?
                ): Boolean = true

                override fun onPageFinished(view: WebView?, url: String?) {
                    webReady = true
                    lastPlayerPayload = null
                    sendScript("window.WRLD.setUiActive(" + uiActive + ");")
                    sendCloudConfig()
                    sendCollections()
                    sendHistory()
                    sendAudioSettings()
                    sendListeningTime()
                    sendScript("window.WRLD.receiveAppVersion(" +
                        JSONObject.quote(appVersion()) + ");")
                    sendPlayerState()
                    refreshPlayerTick()
                    if (packageName == "com.wrld.player.preview" &&
                        intent.getBooleanExtra("wrld_smoke_startup", false)) {
                        handler.postDelayed({ logStartupProbe() }, 1_000)
                    }
                    if (!handleInviteIntent(intent)) loadInitialLibrary()
                }
            }
            addJavascriptInterface(NativeBridge(), "WRLDNative")
            loadUrl("file:///android_asset/index.html")
        }
        setContentView(web)
        enterImmersiveFullscreenSafely()
        connectPlayer()
    }

    /**
     * Apply fullscreen only after the decor view is attached. This avoids
     * changing window insets during Activity startup on some Android devices.
     * Use stable immersive system UI flags instead of early WindowInsets calls.
     * Android's swipe-from-edge escape hatch remains available.
     */
    private fun enterImmersiveFullscreenSafely() {
        window.decorView.post {
            if (isFinishing || isDestroyed) return@post
            try {
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility =
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                    View.SYSTEM_UI_FLAG_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                    View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            } catch (_: RuntimeException) {
                // Keep music usable if a vendor-specific fullscreen flag fails.
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enterImmersiveFullscreenSafely()
    }

    private fun hasAudioPermission(): Boolean {
        val permission = if (Build.VERSION.SDK_INT >= 33)
            Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun requestAudioPermission() {
        if (hasAudioPermission()) {
            loadLibrary()
            return
        }
        val permission = if (Build.VERSION.SDK_INT >= 33)
            Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE
        requestPermissions(arrayOf(permission), 100)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != 100) return
        if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED)
            loadLibrary()
        else sendScript("window.WRLD.permissionDenied();")
    }

    private fun clearLegacyUpdateNotifications() {
        val work = WorkManager.getInstance(this)
        for (name in listOf(
            "wrld-android-update-alert",
            "wrld-android-update-foreground",
            "wrld-android-update-manual-test"
        )) work.cancelUniqueWork(name)
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(21021)
        manager.cancel(21022)
    }

    private fun connectPlayer() {
        val token = SessionToken(this, ComponentName(this, PlaybackService::class.java))
        val future = MediaController.Builder(this, token).buildAsync()
        controllerFuture = future
        future.addListener({
            try {
                controller = future.get().also { player ->
                    player.addListener(object : Player.Listener {
                        override fun onEvents(player: Player, events: Player.Events) {
                            sendPlayerState()
                            refreshPlayerTick()
                            if (musicSource == "cloud" &&
                                events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION)) {
                                val id = player.currentMediaItem?.mediaId ?: ""
                                if (id.startsWith("r2_") && id != lastCloudPlayedId) {
                                    lastCloudPlayedId = id
                                    mutateCloudCollections { CloudCollectionMerge.addHistory(it, id) }
                                }
                            }
                            if (queueOpened &&
                                (events.contains(Player.EVENT_TIMELINE_CHANGED) ||
                                    events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION))) {
                                sendQueue()
                            }
                        }
                    })
                }
                sendPlayerState()
                refreshPlayerTick()
            } catch (error: Exception) {
                showError("Audio service could not start: " + (error.message ?: "unknown error"))
            }
        }, java.util.concurrent.Executor { command -> handler.post(command) })
    }

    private fun sendScript(script: String) {
        if (!webReady || isFinishing) return
        runOnUiThread {
            if (webReady && !isFinishing) web.evaluateJavascript(script, null)
        }
    }

    private fun currentCollections(): JSONObject =
        if (musicSource == "cloud") cloudCollections else collections.read()

    private fun likedIds(data: JSONObject = currentCollections()): Set<String> {
        val liked = data.optJSONArray("liked") ?: JSONArray()
        return (0 until liked.length()).map { liked.optString(it) }.filter { it.isNotBlank() }.toSet()
    }

    private fun sendCollections() {
        val data = currentCollections()
        if (musicSource != "cloud" || cloudCollectionsReady)
            PlaybackService.rollingShuffle?.updateLikes(likedIds(data))
        sendScript("window.WRLD.receiveCollections(" + data.toString() + ");")
    }

    private fun sendHistory() {
        sendScript("window.WRLD.receiveHistory(" + (if (musicSource == "cloud") cloudCollections.optJSONArray("history") ?: JSONArray() else history.read()).toString() + ");")
    }

    private fun sendAudioSettings() {
        sendScript("window.WRLD.receiveAudioSettings(" + audioSettings.read().toJson().toString() + ");")
    }

    private fun sendQueue() {
        if (!queueOpened || !uiActive || !webReady) return
        val player = controller ?: run {
            sendScript("window.WRLD.receiveQueue(" +
                JSONObject().put("items", JSONArray()).toString() + ");")
            return
        }
        val payload = JSONArray()
        val start = player.currentMediaItemIndex.coerceAtLeast(0)
        val rolling = PlaybackService.rollingShuffle
        val end = if (rolling?.active == true)
            minOf(player.mediaItemCount, start + RollingShuffle.UPCOMING_LIMIT + 1)
            else player.mediaItemCount
        for (i in start until end) {
            val item = player.getMediaItemAt(i)
            payload.put(JSONObject()
                .put("index", i)
                .put("id", item.mediaId)
                .put("title", item.mediaMetadata.title?.toString() ?: "Track " + (i + 1))
                .put("artist", item.mediaMetadata.artist?.toString() ?: "Unknown artist")
            )
        }
        sendScript("window.WRLD.receiveQueue(" +
            JSONObject().put("items", payload)
                .put("rolling", rolling?.active == true)
                .put("remaining", rolling?.remainingCount ?: 0)
                .toString() + ");")
    }

    private fun sendCloudConfig() {
        val key = CloudSecrets.read(this)
        sendScript("window.WRLD.receiveCloudConfig(" + JSONObject()
            .put("source", musicSource)
            .put("url", CloudLibrary.BASE_URL)
            .put("configured", key.isNotBlank())
            .put("role", if (key.startsWith("guest_")) "guest" else if (key.isNotBlank()) "owner" else "")
            .put("inviteSupport", cloudInviteSupport)
            .toString() + ");")
    }

    private fun libraryPayload(scanned: List<Song>): String =
        JSONObject().put("songs", JSONArray().apply {
            scanned.forEach { put(it.toJson()) }
        }).toString()

    private fun sendSongs(scanned: List<Song>, payload: String = libraryPayload(scanned),
                          loading: Boolean = false) {
        songs = scanned
        // Tag every payload, so the shared UI cannot display an inactive source.
        sendScript("window.WRLD.receiveLibrary(" + payload + "," +
            JSONObject.quote(musicSource) + "," + loading + ");")
    }

    private fun unmeteredNetwork(): Boolean =
        getSystemService(android.net.ConnectivityManager::class.java)?.isActiveNetworkMetered == false

    private fun stopCloudDurationUploads() {
        uploadGeneration++
        durationUploadRunning = false
        durationUploadBlocked = false
        cloudDurationStore = false
        cloudInviteSupport = false
        rejectedUploads.clear()
        playbackVerified.clear()
    }

    private fun stopCloudDurations() {
        durationCycle++
        durationIndexRunning = false
        if (::cloudDurations.isInitialized) cloudDurations.cancel()
    }

    private fun sendDurationProgress(message: String) {
        if (musicSource != "cloud") return
        sendScript("window.WRLD.receiveDurationProgress(" + JSONObject.quote(message) + ");")
    }

    private fun sendSharedDurationProgress() {
        if (musicSource != "cloud") return
        val known = songs.count { it.cloudDurationMs > 0 }
        val message = if (cloudDurationStore) "$known/${songs.size} song lengths shared in cloud"
            else "Shared duration storage unavailable"
        sendScript("window.WRLD.receiveSharedDurationProgress(" + JSONObject.quote(message) + ");")
    }

    private fun uploadCloudDurations() {
        if (!uiActive || !webReady || musicSource != "cloud" || !cloudDurationStore ||
            durationUploadRunning || durationUploadBlocked) return
        val token = CloudSecrets.read(this)
        if (token.isBlank()) return
        val batch = songs.asSequence().filter { song ->
            CloudDurationPolicy.valid(song.durationMs) && song.cloudKey.isNotBlank() &&
                song.objectVersion.isNotBlank() && song.sizeBytes > 0 && song.id !in rejectedUploads &&
                (song.cloudDurationQuality == 0 || (song.id in playbackVerified && song.cloudDurationQuality < 2))
        }.take(20).map { CloudGateway.DurationRecord(it, if (it.id in playbackVerified) 2 else 1) }.toList()
        if (batch.isEmpty()) return
        durationUploadRunning = true
        val generation = uploadGeneration
        metadataExecutor.execute {
            try {
                val result = CloudGateway.uploadLengths(token, batch)
                runOnUiThread {
                    if (generation != uploadGeneration || musicSource != "cloud" || CloudSecrets.read(this) != token) return@runOnUiThread
                    durationUploadRunning = false
                    val stored = result.stored.associateBy { it.key }
                    val changed = JSONObject()
                    val submitted = batch.associateBy { it.song.id }
                    songs = songs.map { song ->
                        val record = submitted[song.id]
                        if (record == null || song.objectVersion != record.song.objectVersion) song
                        else {
                            val canonical = stored[song.cloudKey]
                            if (canonical == null) {
                                rejectedUploads.add(song.id)
                                song
                            } else {
                                val useLocal = song.id in playbackVerified && canonical.quality < 2
                                val value = if (useLocal) song.durationMs else canonical.durationMs
                                if (value != song.durationMs) changed.put(song.id, value)
                                song.copy(durationMs = value, cloudDurationMs = canonical.durationMs,
                                    cloudDurationQuality = canonical.quality)
                            }
                        }
                    }
                    if (changed.length() > 0) sendScript("window.WRLD.receiveDurations(" + changed.toString() + ");")
                    sendSharedDurationProgress()
                    uploadCloudDurations()
                }
            } catch (_: Exception) {
                runOnUiThread {
                    if (generation == uploadGeneration) {
                        durationUploadRunning = false
                        durationUploadBlocked = true
                        sendScript("window.WRLD.receiveSharedDurationProgress(" +
                            JSONObject.quote("Lengths saved locally · cloud upload will retry on reconnect") + ");")
                    }
                }
            }
        }
    }

    private fun applyCloudDurations(updates: Map<String, Long>, playback: Boolean = false) {
        if (musicSource != "cloud" || updates.isEmpty()) return
        val changed = JSONObject()
        songs = songs.map { song ->
            val value = updates[song.id]
            if (value != null && CloudDurationPolicy.valid(value) && (song.durationMs == 0L ||
                        playback && kotlin.math.abs(song.durationMs - value) >= 1000)) {
                changed.put(song.id, value)
                song.copy(durationMs = value)
            } else song
        }
        if (changed.length() > 0) {
            sendScript("window.WRLD.receiveDurations(" + changed.toString() + ");")
        }
        uploadCloudDurations()
    }

    private fun startCloudDurations(manual: Boolean = false) {
        if (!uiActive || !webReady || musicSource != "cloud" || songs.isEmpty() || durationIndexRunning) return
        if (manual) durationUploadBlocked = false
        uploadCloudDurations()
        val missing = songs.count { it.durationMs == 0L }
        if (missing == 0) {
            sendDurationProgress("All song lengths available")
            return
        }
        if (!manual && !unmeteredNetwork()) {
            sendDurationProgress("$missing lengths pending · automatic indexing on Wi-Fi")
            return
        }
        if (!cloudDurations.hasWork(songs, retryFailed = manual)) {
            sendDurationProgress("$missing lengths unavailable · learned when played")
            return
        }
        val token = CloudSecrets.read(this)
        if (token.isBlank()) return
        val version = ++durationCycle
        durationIndexRunning = true
        sendDurationProgress("Finding song lengths · $missing remaining")
        cloudDurations.start(songs, token, allowed = { manual || unmeteredNetwork() },
            deliver = { updates, checked, total ->
                runOnUiThread {
                    if (version == durationCycle && musicSource == "cloud" && uiActive) {
                        applyCloudDurations(updates)
                        sendDurationProgress("Finding song lengths · $checked/$total checked · ${songs.count { it.durationMs == 0L }} remaining")
                    }
                }
            },
            complete = { blocked ->
                runOnUiThread {
                    if (version == durationCycle && musicSource == "cloud") {
                        durationIndexRunning = false
                        val remaining = songs.count { it.durationMs == 0L }
                        sendDurationProgress(if (remaining == 0) "All song lengths available"
                            else if (!manual && !unmeteredNetwork()) "$remaining lengths pending · automatic indexing on Wi-Fi"
                            else if (blocked) "$remaining lengths pending · check your connection and try again"
                            else "$remaining lengths not found · learned when played")
                    }
                }
            }, retryFailed = manual)
    }

    private fun loadCloudLibrary() {
        stopCloudDurations()
        stopCloudDurationUploads()
        val version = ++cloudRequestVersion
        val token = CloudSecrets.read(this)
        if (token.isBlank()) {
            sendScript("window.WRLD.receiveCloudStatus(" +
                JSONObject.quote("Open a WRLD invitation link, or use owner setup in Settings.") + ");")
            sendSongs(emptyList())
            return
        }
        sendScript("window.WRLD.receiveCloudStatus(" +
            JSONObject.quote("Connecting to WRLD Cloud…") + ");")
        val requestedAddress = cloudAddress
        val canReadLocal = hasAudioPermission()
        executor.execute {
            try {
                val catalog = CloudLibrary.fetch(token)
                val remote = catalog.songs
                val local = if (canReadLocal) runCatching { LibraryRepository.scan(applicationContext) }.getOrDefault(emptyList()) else emptyList()
                val scanned = cloudDurations.hydrate(remote, local)
                val payload = libraryPayload(scanned)
                runOnUiThread {
                    // Ignore responses from stale connections and source switches.
                    if (musicSource != "cloud" || cloudAddress != requestedAddress ||
                        version != cloudRequestVersion) return@runOnUiThread
                    cloudDurationStore = catalog.durationStore
                    cloudInviteSupport = catalog.invites
                    sendSongs(scanned, payload)
                    sendCloudConfig()
                    sendSharedDurationProgress()
                    uploadCloudDurations()
                    refreshCloudCollections()
                    sendScript("window.WRLD.receiveCloudStatus(" +
                        JSONObject.quote("Connected · ${scanned.size} songs") + ");")
                    startCloudDurations()
                }
            } catch (error: Exception) {
                runOnUiThread {
                    if (musicSource != "cloud" || cloudAddress != requestedAddress ||
                        version != cloudRequestVersion) return@runOnUiThread
                    sendSongs(emptyList())
                    val message = error.message ?: "Could not contact WRLD Cloud."
                    sendScript("window.WRLD.receiveCloudStatus(" +
                        JSONObject.quote("Connection failed: " + message) + ");")
                }
            }
        }
    }

    private fun loadLibrary() {
        if (!hasAudioPermission()) {
            sendScript("window.WRLD.permissionDenied();")
            return
        }
        if (libraryLoading) return
        libraryLoading = true
        executor.execute {
            try {
                val scanned = LibraryRepository.scan(applicationContext)
                val payload = libraryPayload(scanned)
                runOnUiThread {
                    localSongs = scanned
                    localSongsPayload = payload
                    libraryLoading = false
                    if (musicSource == "device") sendSongs(scanned, payload)
                }
            } catch (error: Exception) {
                runOnUiThread {
                    libraryLoading = false
                    showError("Couldn't scan music: " + (error.message ?: "unknown error"))
                }
            }
        }
    }

    private fun sendPlayerState() {
        if (!uiActive || !webReady || isFinishing) return
        val player = controller
        val duration = player?.duration ?: 0L
        if (musicSource == "cloud" && CloudDurationPolicy.valid(duration)) {
            val id = player?.currentMediaItem?.mediaId
            val track = songs.firstOrNull { it.id == id && it.id.startsWith("r2_") }
            if (track != null) {
                val newlyVerified = playbackVerified.add(track.id)
                if (track.durationMs == 0L || kotlin.math.abs(track.durationMs - duration) >= 1000) {
                cloudDurations.recordPlayback(track, duration)
                applyCloudDurations(mapOf(track.id to duration), playback = true)
                if (!durationIndexRunning) {
                    val remaining = songs.count { it.durationMs == 0L }
                    sendDurationProgress(if (remaining == 0) "All song lengths available"
                        else "$remaining lengths pending")
                }
                }
                if (newlyVerified) uploadCloudDurations()
            }
        }
        val result = JSONObject()
            .put("id", player?.currentMediaItem?.mediaId ?: "")
            .put("playing", player?.isPlaying == true)
            .put("position", (player?.currentPosition ?: 0L).coerceAtLeast(0L))
            .put("duration", if (duration == C.TIME_UNSET) 0L else duration.coerceAtLeast(0L))
            .put("repeat", when (player?.repeatMode) {
                Player.REPEAT_MODE_ALL -> "all"
                Player.REPEAT_MODE_ONE -> "one"
                else -> "off"
            })
        val payload = result.toString()
        if (payload == lastPlayerPayload) return
        lastPlayerPayload = payload
        sendScript("window.WRLD.receivePlayer(" + payload + ");")
    }

    private fun showError(message: String) {
        runOnUiThread {
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
            sendScript("window.WRLD.showMessage(" + JSONObject.quote(message) + ");")
        }
    }

    private fun sendListeningTime() {
        val totalMs = getSharedPreferences("wrld-listening", MODE_PRIVATE)
            .getLong("totalMs", 0L).coerceAtLeast(0L)
        sendScript("window.WRLD.receiveListeningTime(" + totalMs + ");")
    }

    private fun loadInitialLibrary() {
        if (musicSource == "cloud") loadCloudLibrary()
        else if (hasAudioPermission()) loadLibrary() else requestAudioPermission()
    }

    private fun inviteCode(data: android.net.Uri?): String? {
        if (data == null || !data.isHierarchical || data.userInfo != null || data.query != null || data.fragment != null) return null
        val segments = data.pathSegments
        val code = when {
            data.scheme == "https" && data.host == android.net.Uri.parse(CloudLibrary.BASE_URL).host &&
                (data.port == -1 || data.port == 443) && segments.size == 2 && segments[0] == "join" -> segments[1]
            data.scheme == "wrld" && data.host == "join" && data.port == -1 && segments.size == 1 -> segments[0]
            else -> return null
        }
        return code.takeIf { it.matches(Regex("[a-f0-9]{64}")) }
    }

    private fun handleInviteIntent(incoming: Intent?): Boolean {
        val code = inviteCode(incoming?.data) ?: return false
        incoming?.data = null
        if (inviteInFlight) return true
        if (CloudSecrets.read(this).isNotBlank()) {
            android.app.AlertDialog.Builder(this)
                .setTitle("Join a new WRLD profile?")
                .setMessage("This replaces the saved cloud connection on this phone. Your previous cloud profile stays intact, but you will need its original access to reconnect.")
                .setNegativeButton("Cancel") { _, _ -> if (songs.isEmpty()) loadInitialLibrary() }
                .setPositiveButton("Join") { _, _ -> redeemGuestInvitation(code) }
                .show()
        } else redeemGuestInvitation(code)
        return true
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (webReady) handleInviteIntent(intent)
    }

    private fun redeemGuestInvitation(code: String) {
        if (inviteInFlight) return
        inviteInFlight = true
        sendScript("window.WRLD.receiveCloudStatus(" + JSONObject.quote("Joining WRLD Cloud…") + ");")
        metadataExecutor.execute {
            try {
                val guest = CloudSecrets.pendingGuest(this, code)
                CloudGateway.redeemInvite(code, guest)
                runOnUiThread {
                    inviteInFlight = false
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    try {
                        connectCloudCredential(guest)
                        CloudSecrets.clearPendingGuest(this)
                    } catch (_: Exception) { showError("Could not securely save the new cloud profile.") }
                }
            } catch (error: Exception) {
                runOnUiThread {
                    inviteInFlight = false
                    if (!isDestroyed) {
                        showError(error.message ?: "Invitation unavailable. Open the link again to retry.")
                        if (songs.isEmpty() && CloudSecrets.read(this).isNotBlank()) loadInitialLibrary()
                    }
                }
            }
        }
    }

    private fun connectCloudCredential(value: String) {
        val previous = CloudSecrets.read(this)
        CloudSecrets.save(this, value)
        val changed = previous != value || musicSource != "cloud"
        stopCloudDurations()
        stopCloudDurationUploads()
        if (changed) {
            ++cloudRequestVersion
            val serviceQueue = PlaybackService.rollingShuffle
            if (serviceQueue != null) serviceQueue.clearPlayback() else {
                controller?.stop()
                controller?.clearMediaItems()
            }
            songs = emptyList()
            // Never display the previous profile's likes or history.
            cloudSyncEpoch++
            cloudSyncBusy = false
            cloudCollectionsReady = false
            cloudCollections = JSONObject().put("liked", JSONArray()).put("playlists", JSONArray())
                .put("history", JSONArray()).put("listeningMs", 0L)
            lastCloudPlayedId = ""
        }
        musicSource = "cloud"
        getSharedPreferences("wrld-cloud", MODE_PRIVATE).edit().putString("source", "cloud").apply()
        sendCloudConfig()
        if (changed) { sendSongs(emptyList(), loading = true); sendPlayerState() }
        sendCollections()
        sendHistory()
        loadCloudLibrary()
    }

    private fun ownerToken(): String = CloudSecrets.read(this).takeUnless { it.startsWith("guest_") }.orEmpty()

    private fun refreshGuests() {
        val token = ownerToken()
        if (token.isBlank()) return
        metadataExecutor.execute {
            try {
                val guests = CloudGateway.guests(token)
                runOnUiThread {
                    if (!isDestroyed && ownerToken() == token)
                        sendScript("window.WRLD.receiveCloudGuests(" + guests.toString() + ");")
                }
            } catch (error: Exception) { showError(error.message ?: "Guest access unavailable.") }
        }
    }

    inner class NativeBridge {
        @JavascriptInterface fun createCloudInvite() {
            runOnUiThread {
                val token = ownerToken()
                if (token.isBlank()) { showError("Owner connection required."); return@runOnUiThread }
                metadataExecutor.execute {
                    try {
                        val link = CloudGateway.createInvite(token)
                        runOnUiThread {
                            if (isDestroyed || ownerToken() != token) return@runOnUiThread
                            val share = Intent(Intent.ACTION_SEND).setType("text/plain")
                                .putExtra(Intent.EXTRA_TEXT, "Join WRLD Cloud after installing WRLD: $link")
                            startActivity(Intent.createChooser(share, "Share WRLD invitation"))
                        }
                    } catch (error: Exception) { showError(error.message ?: "Could not create invitation.") }
                }
            }
        }
        @JavascriptInterface fun requestCloudGuests() { runOnUiThread { refreshGuests() } }
        @JavascriptInterface fun revokeCloudGuest(profile: String) {
            runOnUiThread {
                val token = ownerToken()
                if (token.isBlank()) return@runOnUiThread
                metadataExecutor.execute {
                    try {
                        CloudGateway.revoke(token, profile)
                        runOnUiThread { if (!isDestroyed && ownerToken() == token) refreshGuests() }
                    } catch (error: Exception) { showError(error.message ?: "Could not revoke access.") }
                }
            }
        }
        @JavascriptInterface fun indexCloudDurations() {
            runOnUiThread { startCloudDurations(manual = true) }
        }

        @JavascriptInterface fun setSortMenuVisible(visible: Boolean) {
            runOnUiThread { if (!isDestroyed) updateSortMenuBack(visible) }
        }

        @JavascriptInterface fun requestListeningTime() {
            runOnUiThread { sendListeningTime() }
        }

        @JavascriptInterface fun requestCloudConfig() {
            runOnUiThread { sendCloudConfig() }
        }

        @JavascriptInterface fun setMusicSource(value: String) {
            runOnUiThread {
                if (value != "device" && value != "cloud") return@runOnUiThread
                if (musicSource == value) return@runOnUiThread
                // A Media3 queue survives library switches. Clear it so a cloud
                // stream cannot resume from the local library while offline.
                val serviceQueue = PlaybackService.rollingShuffle
                if (serviceQueue != null) serviceQueue.clearPlayback() else {
                    controller?.stop()
                    controller?.clearMediaItems()
                }
                ++cloudRequestVersion
                stopCloudDurations()
                stopCloudDurationUploads()
                songs = emptyList()
                musicSource = value
                if (value == "cloud") cloudCollectionsReady = false
                lastCloudPlayedId = ""
                getSharedPreferences("wrld-cloud", MODE_PRIVATE).edit()
                    .putString("source", value).apply()
                sendCloudConfig()
                sendSongs(emptyList(), loading = true)
                sendPlayerState()
                sendCollections()
                sendHistory()
                if (value == "cloud") loadCloudLibrary()
                else if (hasAudioPermission()) {
                    if (localSongs.isNotEmpty()) sendSongs(localSongs, localSongsPayload ?: libraryPayload(localSongs))
                    else loadLibrary()
                } else requestAudioPermission()
            }
        }

        @JavascriptInterface fun setCloudToken(value: String) {
            runOnUiThread {
                try { connectCloudCredential(value.trim()) }
                catch (_: Exception) { showError("Could not securely save the owner key.") }
            }
        }

        @JavascriptInterface fun requestQueue() {
            runOnUiThread {
                queueOpened = true
                sendQueue()
            }
        }

        @JavascriptInterface fun closeQueue() {
            runOnUiThread { queueOpened = false }
        }

        @JavascriptInterface fun removeQueued(index: Int, mediaId: String) {
            runOnUiThread {
                val player = controller ?: return@runOnUiThread
                if (PlaybackService.rollingShuffle?.removeQueued(index, mediaId) != true &&
                    index > player.currentMediaItemIndex &&
                    index >= 0 && index < player.mediaItemCount &&
                    player.getMediaItemAt(index).mediaId == mediaId) {
                    player.removeMediaItem(index)
                }
                sendQueue()
            }
        }

        @JavascriptInterface fun jumpToQueued(index: Int, mediaId: String) {
            runOnUiThread {
                val player = controller ?: return@runOnUiThread
                if (index > player.currentMediaItemIndex &&
                    index >= 0 && index < player.mediaItemCount &&
                    player.getMediaItemAt(index).mediaId == mediaId) {
                    player.seekTo(index, 0L)
                    player.play()
                }
                sendQueue()
            }
        }

        @JavascriptInterface fun requestAudioSettings() {
            runOnUiThread { sendAudioSettings() }
        }

        @JavascriptInterface fun setAudioSetting(key: String, value: String) {
            runOnUiThread {
                if (audioSettings.update(key, value)) sendAudioSettings()
                else showError("Invalid audio setting.")
            }
        }

        @JavascriptInterface fun requestHistory() {
            runOnUiThread {
                sendHistory()
                if (musicSource == "cloud") refreshCloudCollections()
            }
        }

        @JavascriptInterface fun requestLibrary() {
            runOnUiThread {
                if (musicSource == "cloud") loadCloudLibrary()
                else if (hasAudioPermission()) loadLibrary() else requestAudioPermission()
            }
        }

        // Reuse the same source filter as playQueue: no cloud URIs in device mode.
        private fun isAllowedSong(song: Song): Boolean =
            if (musicSource == "device") song.uri.scheme == "content"
            else song.id.startsWith("r2_") && song.uri.scheme == "https" &&
                song.uri.host == android.net.Uri.parse(CloudLibrary.BASE_URL).host

        private fun mediaItem(song: Song): MediaItem = MediaItem.Builder()
            .setMediaId(song.id)
            .setUri(song.uri)
            .setMediaMetadata(MediaMetadata.Builder()
                .setTitle(song.title)
                .setArtist(song.artist)
                .setAlbumTitle(song.album).build())
            .build()

        @JavascriptInterface fun playNext(id: String) {
            runOnUiThread {
                val player = controller ?: run {
                    showError("Audio service is still starting. Try again.")
                    return@runOnUiThread
                }
                val song = songs.firstOrNull { it.id == id && isAllowedSong(it) }
                if (song == null) {
                    showError("Song is not available in the selected music source.")
                    return@runOnUiThread
                }
                try {
                    if (PlaybackService.rollingShuffle?.playNext(mediaItem(song)) == true) {
                        // The service has already moved/inserted and refilled.
                    } else if (player.mediaItemCount == 0) {
                        player.setMediaItem(mediaItem(song))
                        player.prepare()
                        player.play()
                    } else {
                        val next = (player.currentMediaItemIndex + 1)
                            .coerceIn(0, player.mediaItemCount)
                        val existing = (next until player.mediaItemCount)
                            .firstOrNull { player.getMediaItemAt(it).mediaId == song.id }
                        if (existing == null) player.addMediaItem(next, mediaItem(song))
                        else if (existing != next) player.moveMediaItem(existing, next)
                        // Repeat-one would otherwise prevent the requested next song.
                        if (player.repeatMode == Player.REPEAT_MODE_ONE) {
                            player.repeatMode = Player.REPEAT_MODE_OFF
                        }
                    }
                    sendPlayerState()
                    sendQueue()
                    sendScript("window.WRLD.showMessage(" +
                        JSONObject.quote("Play next: " + song.title) + ");")
                } catch (_: Exception) {
                    showError("Could not queue selected song.")
                }
            }
        }

        private fun favoriteChance(chance: Double): Double? =
            if (!chance.isFinite() || chance < 0.0) null else chance.coerceIn(0.025, 0.25)

        @JavascriptInterface fun startShuffle(chance: Double) {
            runOnUiThread {
                val shuffle = PlaybackService.rollingShuffle
                if (controller == null || shuffle == null) {
                    showError("Audio service is still starting. Try again.")
                    return@runOnUiThread
                }
                val library = songs.filter { isAllowedSong(it) }.distinctBy { it.id }
                if (library.isEmpty()) {
                    showError("No songs to shuffle")
                    return@runOnUiThread
                }
                try {
                    shuffle.start(library.map { mediaItem(it) }, likedIds(), favoriteChance(chance))
                    sendPlayerState()
                    sendQueue()
                    sendScript("window.WRLD.showMessage(" +
                        JSONObject.quote("Shuffling " + library.size + " songs") + ");")
                } catch (_: Exception) {
                    showError("Could not start shuffle.")
                }
            }
        }

        @JavascriptInterface fun updateShuffleLuck(chance: Double) {
            runOnUiThread { PlaybackService.rollingShuffle?.updateLuck(favoriteChance(chance)) }
        }

        @JavascriptInterface fun playQueue(ids: String, index: Int) {
            runOnUiThread {
                val player = controller ?: return@runOnUiThread
                try {
                    val source = JSONArray(ids)
                    // Only queue songs from the currently selected source.
                    // Never let stale UI IDs route device playback through Cloud.
                    val allowedSongs = songs.filter { isAllowedSong(it) }
                    val mapped = allowedSongs.associateBy { it.id }
                    val playlist = mutableListOf<MediaItem>()
                    for (i in 0 until minOf(source.length(), 20000)) {
                        val song = mapped[source.optString(i)] ?: continue
                        playlist.add(mediaItem(song))
                    }
                    if (playlist.isEmpty()) return@runOnUiThread
                    PlaybackService.rollingShuffle?.cancel()
                    player.setMediaItems(playlist, index.coerceIn(0, playlist.lastIndex), 0L)
                    player.prepare()
                    player.play()
                    sendPlayerState()
                } catch (_: Exception) {
                    showError("Could not start selected song.")
                }
            }
        }

        @JavascriptInterface fun togglePlay() {
            runOnUiThread {
                val player = controller ?: return@runOnUiThread
                if (player.isPlaying) player.pause() else if (player.mediaItemCount > 0) player.play()
                sendPlayerState()
            }
        }

        @JavascriptInterface fun next() {
            runOnUiThread { controller?.seekToNextMediaItem(); sendPlayerState() }
        }

        @JavascriptInterface fun previous() {
            runOnUiThread {
                controller?.let {
                    if (it.currentPosition > 3000) it.seekTo(0)
                    else it.seekToPreviousMediaItem()
                }
                sendPlayerState()
            }
        }

        @JavascriptInterface fun seek(position: Long) {
            runOnUiThread { controller?.seekTo(position.coerceAtLeast(0L)); sendPlayerState() }
        }

        @JavascriptInterface fun setRepeat(mode: String) {
            runOnUiThread {
                controller?.repeatMode = when (mode) {
                    "all" -> Player.REPEAT_MODE_ALL
                    "one" -> Player.REPEAT_MODE_ONE
                    else -> Player.REPEAT_MODE_OFF
                }
                sendPlayerState()
            }
        }

        @JavascriptInterface fun setLike(id: String, enabled: Boolean) {
            runOnUiThread {
                if (songs.none { it.id == id }) return@runOnUiThread
                if (musicSource == "cloud") {
                    mutateCloudCollections { CloudCollectionMerge.setLike(it, id, enabled) }
                } else {
                    collections.like(id, enabled)
                    sendCollections()
                }
            }
        }

        @JavascriptInterface fun createPlaylist(name: String) {
            runOnUiThread {
                if (musicSource == "cloud") mutateCloudCollections { data ->
                    val copy = CloudCollectionMerge.normalized(data)
                    val lists = copy.getJSONArray("playlists")
                    if (lists.length() < 100 && name.trim().isNotBlank()) {
                        val next = JSONArray().put(JSONObject()
                            .put("id", java.util.UUID.randomUUID().toString().take(12))
                            .put("name", name.trim().take(70)).put("ids", JSONArray()))
                        for (i in 0 until lists.length()) next.put(lists.get(i))
                        copy.put("playlists", next)
                    }
                    copy
                } else { collections.create(name); sendCollections() }
            }
        }

        @JavascriptInterface fun deletePlaylist(id: String) {
            runOnUiThread {
                if (musicSource == "cloud") mutateCloudCollections { data ->
                    val copy = CloudCollectionMerge.normalized(data)
                    val old = copy.getJSONArray("playlists")
                    val next = JSONArray()
                    for (i in 0 until old.length()) {
                        val item = old.optJSONObject(i) ?: continue
                        if (item.optString("id") != id) next.put(item)
                    }
                    copy.put("playlists", next)
                } else { collections.delete(id); sendCollections() }
            }
        }

        @JavascriptInterface fun togglePlaylist(id: String, trackId: String) {
            runOnUiThread {
                if (songs.none { it.id == trackId }) return@runOnUiThread
                if (musicSource == "cloud") mutateCloudCollections { data ->
                    val copy = CloudCollectionMerge.normalized(data)
                    val lists = copy.getJSONArray("playlists")
                    for (i in 0 until lists.length()) {
                        val item = lists.optJSONObject(i) ?: continue
                        if (item.optString("id") != id) continue
                        val old = item.optJSONArray("ids") ?: JSONArray()
                        val next = JSONArray()
                        var found = false
                        for (j in 0 until old.length()) {
                            val value = old.optString(j)
                            if (value == trackId) found = true else next.put(value)
                        }
                        if (!found && trackId.startsWith("r2_")) next.put(trackId)
                        item.put("ids", next)
                        break
                    }
                    copy
                } else {
                    collections.toggleTrack(id, trackId)
                    sendCollections()
                }
            }
        }

        @JavascriptInterface fun checkForUpdates() {
            // The WebView itself is restricted to offline assets. Android performs
            // this public HTTPS request outside WebView on the existing executor.
            sendScript("window.WRLD.receiveUpdateStatus(" +
                JSONObject().put("state", "checking")
                    .put("message", "Checking GitHub for Android updates…").toString() + ");")
            verifiedUpdateUrl = null
            executor.execute {
                val current = appVersion()
                try {
                    val result = AndroidUpdateChecker.check(current)
                    verifiedUpdateUrl = result.downloadUrl
                    val payload = JSONObject()
                        .put("state", result.state)
                        .put("current", result.current)
                        .put("latest", result.latest)
                        .put("message", result.message)
                    sendScript("window.WRLD.receiveUpdateStatus(" + payload.toString() + ");")
                } catch (error: Exception) {
                    val payload = JSONObject()
                        .put("state", "error")
                        .put("message", "Update check unavailable. Check your connection and try again.")
                    sendScript("window.WRLD.receiveUpdateStatus(" + payload.toString() + ");")
                }
            }
        }

        @JavascriptInterface fun downloadUpdate() {
            runOnUiThread {
                val url = verifiedUpdateUrl
                if (url == null ||
                    !url.startsWith("https://github.com/xdStatus/WRLD/releases/download/android-v")) {
                    showError("Check for a WRLD Android update first.")
                    return@runOnUiThread
                }
                try {
                    // Android still requires confirmation to install a downloaded APK.
                    // Replacing an installed app preserves data only if signatures match.
                    startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)))
                } catch (_: Exception) {
                    showError("No browser is available to download the update.")
                }
            }
        }


    }

    override fun onDestroy() {
        updateSortMenuBack(false)
        webReady = false
        handler.removeCallbacks(tick)
        controllerFuture?.let { MediaController.releaseFuture(it) }
        executor.shutdownNow()
        metadataExecutor.shutdownNow()
        stopCloudDurationUploads()
        cloudDurations.close()
        web.removeJavascriptInterface("WRLDNative")
        web.destroy()
        super.onDestroy()
    }
}

