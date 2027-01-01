package com.wrld.player

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import androidx.work.WorkManager
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.exceptions.ClearCredentialException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialCancellationException
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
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
    private var cloudDurationStore = false
    private var cloudConnectionSupport = false
    private val executor = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private val cloudMetadataTick = Runnable { refreshCloudMetadata() }
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    // Same-process service owns the authoritative timeline. The MediaController
    // still keeps the session connected, but its replicated state can lag when
    // external controllers or artwork cause compatibility-session updates.
    private fun phonePlayer(): Player? = PlaybackService.phonePlayer()
    private val tvConnect = TvConnect()
    @Volatile private var tvDevice: String? = null
    @Volatile private var tvToken = ""
    @Volatile private var tvScope = ""
    private var tvState: JSONObject? = null
    private var tvPolling = false
    private var tvPickerLoading = false
    private var lastTvCollectionSync = 0L
    private val tvTick = Runnable { pollTv() }

    private fun renderTvLink() {
        sendScript("window.WRLD.receiveTv(" + JSONObject().put("connected", tvDevice != null)
            .put("available", tvState != null).toString() + ");")
    }

    private fun detachTv(notify: Boolean = true) {
        val target = tvDevice
        val token = tvToken
        val scope = tvScope
        tvDevice = null
        tvToken = ""
        tvScope = ""
        tvState = null
        handler.removeCallbacks(tvTick)
        if (notify && target != null && scope.isNotBlank() && token.isNotBlank())
            tvConnect.action(token, JSONObject().put("action", "detach").put("device", target).put("scope", scope)) { _, _ -> }
        lastPlayerPayload = null
        renderTvLink()
        sendPlayerState()
        sendQueue()
    }

    private fun tvPickerResult(ok: Boolean, message: String) {
        sendScript("window.WRLD.receiveTvResult(" + JSONObject().put("ok", ok).put("message", message) + ");")
    }

    private fun chooseTv() {
        if (musicSource != "cloud" || !CloudSecrets.read(this).startsWith("gacct_")) {
            tvPickerResult(false, "Select WRLD Cloud and sign in first.")
            return
        }
        if (tvPickerLoading) return
        val token = CloudSecrets.read(this)
        tvPickerLoading = true
        tvConnect.discover(token) { result ->
            tvPickerLoading = false
            if (isFinishing || isDestroyed || musicSource != "cloud" || CloudSecrets.read(this) != token) return@discover
            val devices = result?.optJSONArray("devices") ?: JSONArray()
            val rows = (0 until devices.length()).mapNotNull { devices.optJSONObject(it) }
            val sanitized = JSONArray()
            for ((i, row) in rows.withIndex()) {
                val id = row.optString("id")
                if (!id.matches(Regex("[a-f0-9]{32}"))) continue
                sanitized.put(JSONObject().put("id", id)
                    .put("name", row.optString("name", "WRLD TV") + if (rows.size > 1) " " + (i + 1) else "")
                    .put("selected", id == tvDevice))
            }
            sendScript("window.WRLD.receiveTvDevices(" + JSONObject().put("devices", sanitized)
                .put("connected", tvDevice != null).put("available", tvState != null)
                .put("error", if (result == null) "Could not refresh devices." else "") + ");")
        }
    }

    private fun disconnectTvSession() {
        val device = tvDevice ?: run { tvPickerResult(true, "Playing on this phone"); return }
        val token = tvToken
        val scope = tvScope
        if (tvPickerLoading) { tvPickerResult(false, "Please wait a moment."); return }
        tvPickerLoading = true
        tvConnect.action(token, JSONObject().put("action", "detach").put("device", device).put("scope", scope)) { result, message ->
            tvPickerLoading = false
            if (tvDevice != device || tvToken != token || tvScope != scope) return@action
            if (result != null || message == "Session already ended") {
                detachTv(false)
                tvPickerResult(true, "Disconnected from WRLD TV")
            } else tvPickerResult(false, message ?: "Could not disconnect; try again.")
        }
    }

    private fun requestTvSession(token: String, request: JSONObject) {
        if (tvPickerLoading || musicSource != "cloud" || !token.startsWith("gacct_") || CloudSecrets.read(this) != token) { tvPickerResult(false, "Sign in to WRLD Cloud or wait for the current request."); return }
        tvPickerLoading = true
        tvConnect.action(token, request) { response, message ->
            tvPickerLoading = false
            if (isFinishing || isDestroyed || musicSource != "cloud" || CloudSecrets.read(this) != token) return@action
            val device = response?.optJSONObject("device")
            if (device == null) { tvPickerResult(false, message ?: "Could not connect to TV."); return@action }
            val id = device.optString("id")
            val scope = device.optString("scope")
            if (!id.matches(Regex("[a-f0-9]{32}")) || !scope.matches(Regex("[a-f0-9]{32}"))) {
                tvPickerResult(false, "Invalid TV session."); return@action
            }
            val priorTarget = tvDevice
            if (priorTarget != null && priorTarget != id) detachTv()
            val player = phonePlayer()
            val snapshot = if (player != null && player.mediaItemCount in 1..12000 &&
                player.currentMediaItemIndex in 0 until player.mediaItemCount &&
                (player.playWhenReady || (device.optJSONObject("state")?.optJSONArray("ids")?.length() ?: 0) == 0)) {
                val ids = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }
                if (ids.all { it.matches(Regex("r2_[a-f0-9]{24}")) })
                    JSONObject().put("ids", JSONArray(ids)).put("index", player.currentMediaItemIndex)
                        .put("position", player.currentPosition.coerceAtLeast(0L))
                        .put("playing", player.playWhenReady)
                else null
            } else null
            player?.pause()
            tvToken = token
            tvDevice = id
            tvScope = scope
            tvState = device.optJSONObject("state")
            lastPlayerPayload = null
            lastTvCollectionSync = 0L
            renderTvLink()
            sendPlayerState()
            sendQueue()
            if (snapshot != null) tvCommand("queue", snapshot)
            pollTv()
            tvPickerResult(true, "Connected to WRLD TV")
        }
    }

    private fun pollTv() {
        handler.removeCallbacks(tvTick)
        val target = tvDevice ?: return
        val token = tvToken
        val scope = tvScope
        if (!uiActive || isDestroyed || isFinishing || tvPolling) return
        if (musicSource != "cloud" || CloudSecrets.read(this) != token) { detachTv(); return }
        tvPolling = true
        tvConnect.discover(token) { result ->
            tvPolling = false
            if (tvDevice != target || tvToken != token || tvScope != scope) { if (tvDevice != null) pollTv(); return@discover }
            val devices = result?.optJSONArray("devices") ?: JSONArray()
            tvState = (0 until devices.length()).mapNotNull { devices.optJSONObject(it) }
                .firstOrNull { it.optString("id") == target && it.optString("scope") == scope }?.optJSONObject("state")
            renderTvLink()
            sendPlayerState()
            if (queueOpened) sendQueue()
            val now = android.os.SystemClock.elapsedRealtime()
            if (tvState != null && now - lastTvCollectionSync >= 12000L) {
                lastTvCollectionSync = now
                refreshCloudCollections()
            }
            if (uiActive) handler.postDelayed(tvTick, 2000)
        }
    }

    private fun tvCommand(op: String, args: JSONObject = JSONObject()): Boolean {
        val target = tvDevice ?: return false
        val token = tvToken
        val scope = tvScope
        if (musicSource != "cloud" || CloudSecrets.read(this) != token) { detachTv(); return true }
        if (tvState == null) { showError("TV is offline. Open WRLD on your TV, or choose This phone."); return true }
        args.put("op", op)
        tvConnect.command(token, target, scope, args, { tvDevice == target && tvToken == token && tvScope == scope }) { message ->
            if (tvDevice == target && tvToken == token && tvScope == scope) {
                if (message != null) showError(message)
                pollTv()
            }
        }
        return true
    }

    private fun tvPlayerState(): JSONObject {
        val state = tvState ?: JSONObject()
        val id = state.optJSONArray("ids")?.optString(state.optInt("index", -1)).orEmpty()
        val song = songs.firstOrNull { it.id == id }
        return JSONObject().put("id", id).put("title", song?.title ?: if (tvState == null) "TV unavailable" else "")
            .put("artist", song?.artist.orEmpty()).put("playing", state.optBoolean("playing"))
            .put("playRequested", state.optBoolean("playing") || state.optBoolean("buffering"))
            .put("buffering", state.optBoolean("buffering")).put("position", state.optLong("position"))
            .put("duration", state.optLong("duration")).put("repeat", state.optString("repeat", "off"))
    }

    private fun sendTvQueue() {
        val state = tvState ?: JSONObject()
        val ids = state.optJSONArray("ids") ?: JSONArray()
        val mapped = songs.associateBy { it.id }
        val payload = JSONArray()
        for (i in state.optInt("index", -1).coerceAtLeast(0) until ids.length()) {
            val id = ids.optString(i)
            val s = mapped[id] ?: continue
            payload.put(JSONObject().put("index", i).put("id", id).put("title", s.title).put("artist", s.artist))
        }
        sendScript("window.WRLD.receiveQueue(" + JSONObject().put("items", payload).put("rolling", false).put("remaining", 0) + ");")
    }

    private val phonePlaybackObserver: (Player.Events) -> Unit = { events ->
        if (!isDestroyed && !isFinishing) {
            sendPlayerState()
            refreshPlayerTick()
            if (queueOpened && (events.contains(Player.EVENT_TIMELINE_CHANGED) ||
                    events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION))) sendQueue()
        }
    }
    private var songs: List<Song> = emptyList()
    private var localSongs: List<Song> = emptyList()
    private var localSongsPayload: String? = null
    private var musicSource = "device"
    private var playerSetup = PlayerSetup.initial(false)
    private val setupPrefs by lazy { getSharedPreferences("wrld-onboarding", MODE_PRIVATE) }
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
    private var cloudCollectionsRevision = -1L

    // Service history saves and UI collection mutations can complete in either
    // order. Ignore old revisions rather than reverting newer likes/playlists.
    private fun acceptCloudCollections(token: String, snapshot: CloudSync.Snapshot) {
        if (musicSource != "cloud" || CloudSecrets.read(this) != token ||
            snapshot.revision < cloudCollectionsRevision) return
        cloudCollectionsRevision = snapshot.revision
        cloudCollections = CloudCollectionMerge.normalized(snapshot.data)
        cloudCollectionsReady = true
        sendCollections()
        sendHistory()
    }

    private fun refreshCloudCollections() {
        if (!playerSetup.complete || musicSource != "cloud" || cloudSyncBusy) return
        val token = CloudSecrets.read(this)
        if (token.isBlank()) return
        cloudSyncBusy = true
        val syncEpoch = cloudSyncEpoch
        executor.execute {
            try {
                val snapshot = CloudSync.fetch(token)
                runOnUiThread {
                    if (syncEpoch == cloudSyncEpoch && musicSource == "cloud" && CloudSecrets.read(this) == token) {
                        acceptCloudCollections(token, snapshot)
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
        if (!playerSetup.complete) return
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
                        acceptCloudCollections(token, result)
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
            if (!uiActive || !webReady || phonePlayer()?.isPlaying != true) return
            sendPlayerState()
            handler.postDelayed(this, 600L)
        }
    }

    // PlaybackService owns audio. The WebView only needs position ticks when
    // the Activity is visible and the song is actually advancing.
    private fun refreshPlayerTick() {
        handler.removeCallbacks(tick)
        if (uiActive && webReady && phonePlayer()?.isPlaying == true) {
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
        if (musicSource == "device") sendCollections()
        if (queueOpened) sendQueue()
        refreshPlayerTick()
        scheduleCloudMetadataRefresh(immediate = true)
        PlaybackService.setCloudForeground(true)
        pollTv()
    }

    override fun onPause() {
        uiActive = false
        stopCloudDurations()
        handler.removeCallbacks(tvTick)
        PlaybackService.setCloudForeground(false)
        PlaybackService.checkpoint()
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
        initializePlayerSetup()
        musicSource = if (!playerSetup.complete || !playerSetup.localEnabled ||
            cloudPrefs.getString("source", "device") == "cloud") "cloud" else "device"
        // The playback service reads the same persisted source.
        cloudPrefs.edit().putString("source", musicSource).apply()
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
                    loadInitialLibrary()
                }
            }
            addJavascriptInterface(NativeBridge(), "WRLDNative")
            loadUrl("file:///android_asset/index.html")
        }
        setContentView(web)
        enterImmersiveFullscreenSafely()
        PlaybackService.cloudObserver = { result ->
            if (musicSource == "cloud" && CloudSecrets.googleProfile(this) != null) {
                sendScript("window.WRLD.receiveCloudPlaybackSync(" + result.toString() + ");")
            }
        }
        PlaybackService.cloudHistoryObserver = { token, snapshot ->
            if (!isDestroyed) acceptCloudCollections(token, snapshot)
        }
        PlaybackService.phonePlaybackObserver = phonePlaybackObserver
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

    private fun initializePlayerSetup() {
        if (setupPrefs.contains("setup_complete")) {
            playerSetup = PlayerSetup(setupPrefs.getBoolean("setup_complete", false),
                setupPrefs.getBoolean("local_enabled", false))
            return
        }
        val installed = packageManager.getPackageInfo(packageName, 0)
        val previousCloud = getSharedPreferences("wrld-cloud", MODE_PRIVATE)
        val existing = installed.lastUpdateTime > installed.firstInstallTime ||
            previousCloud.contains("source") || CloudSecrets.read(this).isNotBlank()
        savePlayerSetup(PlayerSetup.initial(existing))
    }

    private fun savePlayerSetup(value: PlayerSetup) {
        playerSetup = value
        setupPrefs.edit().putBoolean("setup_complete", value.complete)
            .putBoolean("local_enabled", value.localEnabled).commit()
    }

    private fun finishPlayerSetup(enableLocal: Boolean) {
        if (!playerSetup.canFinish(CloudSecrets.googleProfile(this) != null)) {
            sendCloudConfig()
            return
        }
        savePlayerSetup(PlayerSetup(complete = true, localEnabled = enableLocal))
        musicSource = "cloud"
        getSharedPreferences("wrld-cloud", MODE_PRIVATE).edit().putString("source", "cloud").apply()
        sendCloudConfig()
        sendSongs(emptyList(), loading = true)
        sendCollections()
        sendHistory()
        // File permission is requested only when the optional local player is opened.
        loadCloudLibrary()
    }

    private fun setLocalPlayerAvailability(enabled: Boolean) {
        if (!playerSetup.complete || playerSetup.localEnabled == enabled) return
        savePlayerSetup(playerSetup.copy(localEnabled = enabled))
        if (!enabled && musicSource == "device") NativeBridge().setMusicSource("cloud")
        else sendCloudConfig()
    }

    private fun hasAudioPermission(): Boolean {
        val permission = if (Build.VERSION.SDK_INT >= 33)
            Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun requestAudioPermission() {
        if (!playerSetup.canUseSource("device") || musicSource != "device") return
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
        if (requestCode != 100 || !playerSetup.canUseSource("device") || musicSource != "device") return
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
                if (isDestroyed || isFinishing) return@addListener
                controller = future.get()
                sendPlayerState()
                sendListeningTime()
                if (musicSource == "cloud" && songs.isNotEmpty()) PlaybackService.cloudCatalog(songs, likedIds())
                PlaybackService.setCloudForeground(uiActive)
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
        if (musicSource == "cloud" && cloudCollectionsReady) PlaybackService.cloudLikes(likedIds(data))
        else if (musicSource == "device") PlaybackService.localFavoritesChanged()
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
        if (tvDevice != null) { sendTvQueue(); return }
        val player = phonePlayer() ?: run {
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
        val profile = CloudSecrets.googleProfile(this)
        sendScript("window.WRLD.receiveCloudConfig(" + JSONObject()
            .put("source", musicSource)
            .put("url", CloudLibrary.BASE_URL)
            .put("configured", key.isNotBlank())
            .put("role", profile?.optString("role") ?: if (key.startsWith("guest_") || key.startsWith("gacct_")) "guest" else if (key.isNotBlank()) "owner" else "")
            .put("profile", profile ?: JSONObject.NULL)
            .put("playbackScope", if (profile != null) PlaybackProfile.current(this)?.takeIf { it.cloud }?.key.orEmpty() else "")
            .put("setupStage", playerSetup.stage(profile != null))
            .put("localEnabled", playerSetup.localEnabled)
            .put("signingIn", googleSignInBusy)
            .put("connectionSupport", cloudConnectionSupport)
            .toString() + ");")
    }

    private fun libraryPayload(scanned: List<Song>): String =
        JSONObject().put("songs", JSONArray().apply {
            scanned.forEach { put(it.toJson()) }
        }).toString()

    private fun sendSongs(scanned: List<Song>, payload: String = libraryPayload(scanned),
                          loading: Boolean = false) {
        songs = scanned
        if (musicSource == "cloud" && scanned.isNotEmpty()) PlaybackService.cloudCatalog(scanned, likedIds())
        // Tag every payload, so the shared UI cannot display an inactive source.
        sendScript("window.WRLD.receiveLibrary(" + payload + "," +
            JSONObject.quote(musicSource) + "," + loading + ");")
    }

    private fun resetCloudMetadata() {
        cloudDurationStore = false
        cloudConnectionSupport = false
    }

    private fun stopCloudDurations() {
        durationCycle++
        durationIndexRunning = false
        handler.removeCallbacks(cloudMetadataTick)
    }

    private fun sendSharedDurationProgress() {
        if (musicSource != "cloud") return
        val known = songs.count { it.cloudDurationMs > 0 }
        val message = when {
            !cloudDurationStore -> "Cloud metadata unavailable; reconnect to retry"
            known == songs.size -> "Cloud metadata ready · ${songs.size} songs"
            else -> "Cloud is preparing ${songs.size - known} songs · $known/${songs.size} ready"
        }
        sendScript("window.WRLD.receiveSharedDurationProgress(" + JSONObject.quote(message) + ");")
    }

    // Only fetch the catalog. No per-track stream/header reads, no duration uploads.
    private fun scheduleCloudMetadataRefresh(immediate: Boolean = false) {
        handler.removeCallbacks(cloudMetadataTick)
        if (!uiActive || !webReady || musicSource != "cloud" || songs.isEmpty()) return
        val pending = songs.any { !CloudDurationPolicy.valid(it.cloudDurationMs) }
        handler.postDelayed(cloudMetadataTick, if (immediate) 1500L else if (pending) 90_000L else 300_000L)
    }

    private fun refreshCloudMetadata() {
        if (!uiActive || !webReady || musicSource != "cloud" || durationIndexRunning) return
        val token = CloudSecrets.read(this)
        if (token.isBlank()) return
        val cycle = durationCycle
        durationIndexRunning = true
        val local = localSongs
        executor.execute {
            try {
                val catalog = CloudLibrary.fetch(token)
                val remote = catalog.songs
                val hydrated = cloudDurations.hydrate(remote, local)
                runOnUiThread {
                    if (cycle != durationCycle || !uiActive || musicSource != "cloud" || CloudSecrets.read(this) != token)
                        return@runOnUiThread
                    durationIndexRunning = false
                    if (cloudDurationStore != catalog.durationStore || cloudConnectionSupport != catalog.connectionRequests) {
                        cloudDurationStore = catalog.durationStore
                        cloudConnectionSupport = catalog.connectionRequests
                        sendCloudConfig()
                    }
                    val previous = songs.associateBy { it.id }
                    val changed = JSONObject()
                    val next = hydrated.map { song ->
                        val old = previous[song.id]
                        val value = if (song.cloudDurationMs > 0L) song.durationMs
                            else if (old != null && old.objectVersion == song.objectVersion && old.durationMs > 0L) old.durationMs
                            else song.durationMs
                        if (old != null && value != old.durationMs && value > 0L) changed.put(song.id, value)
                        song.copy(durationMs = value)
                    }
                    val sameLibrary = next.size == songs.size && next.indices.all {
                        val before = songs[it]
                        val after = next[it]
                        before.id == after.id && before.objectVersion == after.objectVersion &&
                            before.title == after.title && before.artist == after.artist
                    }
                    if (sameLibrary) {
                        songs = next
                        if (changed.length() > 0) sendScript("window.WRLD.receiveDurations(" + changed.toString() + ");")
                    } else {
                        sendSongs(next)
                        sendScript("window.WRLD.receiveCloudStatus(" + JSONObject.quote("Connected · ${next.size} songs") + ");")
                    }
                    sendSharedDurationProgress()
                    scheduleCloudMetadataRefresh()
                }
            } catch (_: Exception) {
                runOnUiThread {
                    if (cycle == durationCycle && musicSource == "cloud") {
                        durationIndexRunning = false
                        scheduleCloudMetadataRefresh()
                    }
                }
            }
        }
    }

    private fun applyPlaybackDuration(song: Song, value: Long) {
        if (!CloudDurationPolicy.valid(value) || musicSource != "cloud") return
        if (song.durationMs != 0L && kotlin.math.abs(song.durationMs - value) < 1000L) return
        cloudDurations.recordPlayback(song, value)
        songs = songs.map { if (it.id == song.id) it.copy(durationMs = value) else it }
        sendScript("window.WRLD.receiveDurations(" + JSONObject().put(song.id, value).toString() + ");")
    }

    private fun loadCloudLibrary() {
        if (!playerSetup.complete || musicSource != "cloud") return
        stopCloudDurations()
        resetCloudMetadata()
        val version = ++cloudRequestVersion
        val token = CloudSecrets.read(this)
        if (token.isBlank()) {
            sendSongs(emptyList())
            sendScript("window.WRLD.receiveCloudStatus(\"Sign in with Google to connect to WRLD Cloud.\");")
            return
        }
        sendScript("window.WRLD.receiveCloudStatus(" +
            JSONObject.quote("Connecting to WRLD Cloud…") + ");")
        val requestedAddress = cloudAddress
        val local = localSongs
        executor.execute {
            try {
                val catalog = CloudLibrary.fetch(token)
                val remote = catalog.songs
                val scanned = cloudDurations.hydrate(remote, local)
                val payload = libraryPayload(scanned)
                runOnUiThread {
                    // Ignore responses from stale connections and source switches.
                    if (musicSource != "cloud" || cloudAddress != requestedAddress ||
                        version != cloudRequestVersion) return@runOnUiThread
                    cloudDurationStore = catalog.durationStore
                    cloudConnectionSupport = catalog.connectionRequests
                    sendSongs(scanned, payload)
                    sendCloudConfig()
                    sendSharedDurationProgress()
                    refreshCloudCollections()
                    sendScript("window.WRLD.receiveCloudStatus(" +
                        JSONObject.quote("Connected · ${scanned.size} songs") + ");")
                    scheduleCloudMetadataRefresh()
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
        if (!playerSetup.canUseSource("device") || musicSource != "device") return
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
        if (tvDevice != null) { val payload = tvPlayerState().toString(); if (lastPlayerPayload != payload) { lastPlayerPayload = payload; sendScript("window.WRLD.receivePlayer(" + payload + ");") }; return }
        val player = phonePlayer()
        val duration = player?.duration ?: 0L
        if (musicSource == "cloud" && CloudDurationPolicy.valid(duration)) {
            val id = player?.currentMediaItem?.mediaId
            val track = songs.firstOrNull { it.id == id && it.id.startsWith("r2_") }
            if (track != null) applyPlaybackDuration(track, duration)
        }
        val result = JSONObject()
            .put("id", player?.currentMediaItem?.mediaId ?: "")
            .put("title", player?.currentMediaItem?.mediaMetadata?.title?.toString().orEmpty())
            .put("artist", player?.currentMediaItem?.mediaMetadata?.artist?.toString().orEmpty())
            .put("playing", player?.isPlaying == true)
            .put("playRequested", player?.playWhenReady == true && player.mediaItemCount > 0 &&
                player.playbackState != Player.STATE_ENDED)
            .put("buffering", musicSource == "cloud" && player?.playWhenReady == true &&
                player.playbackState == Player.STATE_BUFFERING)
            .put("position", (player?.currentPosition ?: 0L).coerceAtLeast(0L))
            .put("duration", if (duration == C.TIME_UNSET || duration <= 0L)
                songs.firstOrNull { it.id == player?.currentMediaItem?.mediaId }?.durationMs ?: 0L
                else duration.coerceAtLeast(0L))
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
        val totalMs = PlaybackService.totalListeningMs()
        sendScript("window.WRLD.receiveListeningTime(" + totalMs + ");")
    }

    private fun loadInitialLibrary() {
        if (!playerSetup.complete) return
        if (musicSource == "cloud") loadCloudLibrary()
        else if (hasAudioPermission()) loadLibrary() else requestAudioPermission()
    }

    private var googleSignInBusy = false
    private var googleCancel: android.os.CancellationSignal? = null

    private fun startGoogleSignIn() {
        if (googleSignInBusy || isDestroyed || isFinishing) return
        val previous = CloudSecrets.read(this)
        if (previous.startsWith("gacct_")) return
        googleSignInBusy = true
        sendCloudConfig()
        val signal = android.os.CancellationSignal()
        googleCancel = signal
        fun finish(message: String? = null) {
            if (isDestroyed || isFinishing || googleCancel !== signal) return
            googleSignInBusy = false
            googleCancel = null
            sendCloudConfig()
            if (message != null) showError(message)
        }
        metadataExecutor.execute {
            try {
                val challenge = CloudGateway.googleChallenge()
                val clientId = challenge.getString("clientId")
                val nonce = challenge.getString("nonce")
                require(clientId.endsWith(".apps.googleusercontent.com") && nonce.matches(Regex("[a-f0-9]{64}")))
                runOnUiThread {
                    if (isDestroyed || isFinishing || signal.isCanceled) return@runOnUiThread
                    try {
                        val option = GetSignInWithGoogleOption.Builder(clientId).setNonce(nonce).build()
                        val request = GetCredentialRequest.Builder().addCredentialOption(option).build()
                        CredentialManager.create(this).getCredentialAsync(
                            this, request, signal, androidx.core.content.ContextCompat.getMainExecutor(this),
                            object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
                                override fun onResult(result: GetCredentialResponse) {
                                    if (signal.isCanceled || isDestroyed || isFinishing) return
                                    try {
                                        val credential = result.credential
                                        require(credential is CustomCredential &&
                                            credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL)
                                        val idToken = GoogleIdTokenCredential.createFrom(credential.data).idToken
                                        metadataExecutor.execute {
                                            try {
                                                val session = CloudGateway.signInGoogle(idToken, nonce, previous.takeIf { it.isNotBlank() })
                                                runOnUiThread {
                                                    if (signal.isCanceled || isDestroyed || isFinishing) return@runOnUiThread
                                                    if (CloudSecrets.read(this@MainActivity) != previous) {
                                                        finish("Connection changed. Please try again.")
                                                        return@runOnUiThread
                                                    }
                                                    try {
                                                        connectCloudCredential(session.getString("token"), session)
                                                        CloudSecrets.clearPendingConnection(this@MainActivity)
                                                        finish()
                                                    } catch (_: Exception) { finish("Could not securely save your Google session.") }
                                                }
                                            } catch (error: Exception) {
                                                runOnUiThread { finish(error.message ?: "Google sign-in failed.") }
                                            }
                                        }
                                    } catch (_: Exception) { finish("Google sign-in failed. Please try again.") }
                                }
                                override fun onError(e: GetCredentialException) {
                                    finish(if (e is GetCredentialCancellationException) null else "Google sign-in unavailable. Please try again.")
                                }
                            })
                    } catch (_: Exception) { finish("Could not open Google Sign-In.") }
                }
            } catch (error: Exception) {
                runOnUiThread { finish(error.message ?: "WRLD Cloud sign-in unavailable.") }
            }
        }
    }

    private fun signOutGoogle() {
        detachTv()
        val token = CloudSecrets.read(this)
        if (!token.startsWith("gacct_") || googleSignInBusy) return
        // Stop cloud playback and invalidate all in-flight account UI responses.
        // Device-local music/collections are not deleted or uploaded.
        val wasCloud = musicSource == "cloud"
        PlaybackService.checkpoint()
        if (wasCloud) {
            val serviceQueue = PlaybackService.rollingShuffle
            if (serviceQueue != null) serviceQueue.clearPlayback() else {
                phonePlayer()?.stop()
                phonePlayer()?.clearMediaItems()
            }
        }
        CloudSecrets.clear(this)
        cloudSyncEpoch++
        cloudSyncBusy = false
        cloudCollectionsReady = false
        cloudCollections = JSONObject().put("liked", JSONArray()).put("playlists", JSONArray())
            .put("history", JSONArray()).put("listeningMs", 0L)
        cloudCollectionsRevision = -1L
        if (wasCloud && playerSetup.canUseSource("device")) {
            NativeBridge().setMusicSource("device")
        } else {
            // Cloud-only users return to Google sign-in, never to a permission
            // prompt for a local player they did not choose.
            if (wasCloud) {
                ++cloudRequestVersion
                stopCloudDurations()
                resetCloudMetadata()
                sendSongs(emptyList())
                sendPlayerState()
                sendCollections()
                sendHistory()
            }
            sendCloudConfig()
        }
        sendListeningTime()
        metadataExecutor.execute {
            try { CloudGateway.signOutGoogle(token) }
            catch (_: Exception) { /* local session was already securely cleared */ }
        }
        try {
            CredentialManager.create(this).clearCredentialStateAsync(
                ClearCredentialStateRequest(), null, androidx.core.content.ContextCompat.getMainExecutor(this),
                object : CredentialManagerCallback<Void?, ClearCredentialException> {
                    override fun onResult(result: Void?) {}
                    override fun onError(e: ClearCredentialException) {}
                })
        } catch (_: Exception) { /* the local account is already signed out */ }
    }

    private fun connectCloudCredential(value: String, google: JSONObject? = null) {
        val previous = CloudSecrets.read(this)
        PlaybackService.checkpoint()
        if (google != null) CloudSecrets.saveGoogle(this, google) else CloudSecrets.save(this, value)
        val changed = previous != value || musicSource != "cloud"
        stopCloudDurations()
        resetCloudMetadata()
        if (changed) {
            ++cloudRequestVersion
            val serviceQueue = PlaybackService.rollingShuffle
            if (serviceQueue != null) serviceQueue.clearPlayback() else {
                phonePlayer()?.stop()
                phonePlayer()?.clearMediaItems()
            }
            songs = emptyList()
            // Never display the previous profile's likes or history.
            cloudSyncEpoch++
            cloudSyncBusy = false
            cloudCollectionsReady = false
            cloudCollections = JSONObject().put("liked", JSONArray()).put("playlists", JSONArray())
                .put("history", JSONArray()).put("listeningMs", 0L)
            cloudCollectionsRevision = -1L
        }
        musicSource = "cloud"
        getSharedPreferences("wrld-cloud", MODE_PRIVATE).edit().putString("source", "cloud").apply()
        sendCloudConfig()
        if (changed) { sendSongs(emptyList(), loading = true); sendPlayerState() }
        sendCollections()
        sendHistory()
        sendListeningTime()
        if (playerSetup.complete) loadCloudLibrary()
    }

    inner class NativeBridge {
        @JavascriptInterface fun connectToTv() { runOnUiThread { chooseTv() } }
        @JavascriptInterface fun selectTv(id: String) { runOnUiThread {
            if (id.matches(Regex("[a-f0-9]{32}"))) requestTvSession(CloudSecrets.read(this@MainActivity), JSONObject().put("action", "attach").put("device", id))
            else tvPickerResult(false, "Invalid TV selection.")
        } }
        @JavascriptInterface fun pairTv(code: String) { runOnUiThread {
            if (code.matches(Regex("[A-F0-9]{8}"))) requestTvSession(CloudSecrets.read(this@MainActivity), JSONObject().put("action", "pair").put("code", code))
            else tvPickerResult(false, "Enter the eight-character TV code.")
        } }
        @JavascriptInterface fun disconnectTv() { runOnUiThread { disconnectTvSession() } }
        @JavascriptInterface fun connectToCloud() { runOnUiThread { setMusicSource("cloud") } }
        @JavascriptInterface fun signInGoogle() { runOnUiThread { startGoogleSignIn() } }
        @JavascriptInterface fun signOutGoogle() { runOnUiThread { this@MainActivity.signOutGoogle() } }
        @JavascriptInterface fun completeOnboarding(enableLocal: Boolean) {
            runOnUiThread { finishPlayerSetup(enableLocal) }
        }
        @JavascriptInterface fun setLocalPlayerEnabled(enabled: Boolean) {
            runOnUiThread { setLocalPlayerAvailability(enabled) }
        }
        @JavascriptInterface fun setSortMenuVisible(visible: Boolean) {
            runOnUiThread { if (!isDestroyed) updateSortMenuBack(visible) }
        }

        // Use Android's haptic feedback API so system haptic preferences are respected.
        @JavascriptInterface fun luckTick() {
            runOnUiThread {
                if (!isDestroyed && uiActive)
                    web.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            }
        }

        @JavascriptInterface fun requestListeningTime() {
            runOnUiThread { sendListeningTime() }
        }

        @JavascriptInterface fun requestCloudConfig() {
            runOnUiThread { sendCloudConfig() }
        }

        @JavascriptInterface fun setMusicSource(value: String) {
            runOnUiThread {
                if (!playerSetup.canUseSource(value)) return@runOnUiThread
                if (value != "cloud" && tvDevice != null) detachTv()
                if (musicSource == value) {
                    if (value == "cloud") {
                        if (CloudSecrets.read(this@MainActivity).isBlank()) startGoogleSignIn()
                        else if (songs.isEmpty()) loadCloudLibrary()
                    }
                    return@runOnUiThread
                }
                PlaybackService.checkpoint()
                // A Media3 queue survives library switches. Clear it so a cloud
                // stream cannot resume from the local library while offline.
                val serviceQueue = PlaybackService.rollingShuffle
                if (serviceQueue != null) serviceQueue.clearPlayback() else {
                    phonePlayer()?.stop()
                    phonePlayer()?.clearMediaItems()
                }
                ++cloudRequestVersion
                stopCloudDurations()
                resetCloudMetadata()
                songs = emptyList()
                musicSource = value
                cloudSyncEpoch++
                cloudSyncBusy = false
                if (value == "cloud") cloudCollectionsReady = false
                cloudCollectionsRevision = -1L
                getSharedPreferences("wrld-cloud", MODE_PRIVATE).edit()
                    .putString("source", value).apply()
                sendCloudConfig()
                sendSongs(emptyList(), loading = true)
                sendPlayerState()
                sendCollections()
                sendHistory()
                sendListeningTime()
                if (value == "cloud") {
                    if (CloudSecrets.read(this@MainActivity).isBlank()) {
                        sendSongs(emptyList())
                        startGoogleSignIn()
                    } else loadCloudLibrary()
                }
                else if (hasAudioPermission()) {
                    if (localSongs.isNotEmpty()) sendSongs(localSongs, localSongsPayload ?: libraryPayload(localSongs))
                    else loadLibrary()
                } else requestAudioPermission()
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
                if (tvCommand("remove", JSONObject().put("index", index).put("id", mediaId))) return@runOnUiThread

                val player = phonePlayer() ?: return@runOnUiThread
                PlaybackService.claimCloudPlayback()
                if (PlaybackService.rollingShuffle?.removeQueued(index, mediaId) != true &&
                    index > player.currentMediaItemIndex &&
                    index >= 0 && index < player.mediaItemCount &&
                    player.getMediaItemAt(index).mediaId == mediaId) {
                    player.removeMediaItem(index)
                }
                sendQueue()
            }
        }

        @JavascriptInterface fun moveQueued(from: Int, id: String, to: Int, targetId: String) {
            runOnUiThread {
                if (tvCommand("move", JSONObject().put("index", from).put("id", id).put("to", to).put("target", targetId))) return@runOnUiThread

                val player = phonePlayer() ?: return@runOnUiThread
                val current = player.currentMediaItemIndex
                // A transition/removal may have happened during the drag. Only
                // move verified, still-upcoming rows, never the playing song.
                if (from != to && from > current && to > current &&
                    from in 0 until player.mediaItemCount && to in 0 until player.mediaItemCount &&
                    player.getMediaItemAt(from).mediaId == id &&
                    player.getMediaItemAt(to).mediaId == targetId) {
                    PlaybackService.claimCloudPlayback()
                    player.moveMediaItem(from, to)
                }
                sendQueue()
            }
        }

        @JavascriptInterface fun requestListeningStats(month: String) {
            runOnUiThread {
                val source = musicSource
                val token = CloudSecrets.read(this@MainActivity)
                if (source == "cloud" && CloudSecrets.googleProfile(this@MainActivity) != null) {
                    PlaybackService.requestCloudStats(month) { data ->
                        if (musicSource == source && CloudSecrets.read(this@MainActivity) == token)
                            sendScript("window.WRLD.receiveListeningStats(" + (data ?: JSONObject()).toString() + ");")
                    }
                } else {
                    val data = PlaybackService.listeningReport(month) ?: JSONObject()
                    sendScript("window.WRLD.receiveListeningStats(" + data.toString() + ");")
                }
            }
        }

        @JavascriptInterface fun jumpToQueued(index: Int, mediaId: String) {
            runOnUiThread {
                if (tvCommand("jump", JSONObject().put("index", index).put("id", mediaId))) return@runOnUiThread

                val player = phonePlayer() ?: return@runOnUiThread
                if (index > player.currentMediaItemIndex &&
                    index >= 0 && index < player.mediaItemCount &&
                    player.getMediaItemAt(index).mediaId == mediaId) {
                    PlaybackService.claimCloudPlayback()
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

        @JavascriptInterface fun requestLyrics(id: String, serial: Int) {
            runOnUiThread {
                if (!playerSetup.complete || musicSource != "cloud" ||
                    CloudSecrets.googleProfile(this@MainActivity) == null ||
                    songs.none { it.id == id && isAllowedSong(it) }) {
                    sendScript("window.WRLD.receiveLyrics(" + JSONObject.quote(id) + "," + serial + ",{\"error\":true});")
                    return@runOnUiThread
                }
                val token = CloudSecrets.read(this@MainActivity)
                val epoch = cloudSyncEpoch
                executor.execute {
                    val result = try { CloudSync.fetchLyrics(token, id) }
                        catch (_: Exception) { JSONObject().put("error", true) }
                    runOnUiThread {
                        if (musicSource == "cloud" && epoch == cloudSyncEpoch && CloudSecrets.read(this@MainActivity) == token)
                            sendScript("window.WRLD.receiveLyrics(" + JSONObject.quote(id) + "," + serial + "," + result.toString() + ");")
                    }
                }
            }
        }

        @JavascriptInterface fun requestSongTags() {
            runOnUiThread {
                if (!playerSetup.complete || musicSource != "cloud" || CloudSecrets.googleProfile(this@MainActivity) == null) return@runOnUiThread
                val token = CloudSecrets.read(this@MainActivity)
                val epoch = cloudSyncEpoch
                executor.execute {
                    try {
                        val result = CloudSync.fetchTags(token)
                        runOnUiThread {
                            if (musicSource == "cloud" && epoch == cloudSyncEpoch && CloudSecrets.read(this@MainActivity) == token)
                                sendScript("window.WRLD.receiveSongTags(" + result.toString() + ");")
                        }
                    } catch (_: Exception) {
                        runOnUiThread {
                            if (musicSource == "cloud" && epoch == cloudSyncEpoch && CloudSecrets.read(this@MainActivity) == token)
                                sendScript("window.WRLD.receiveSongTags({\"error\":true});")
                        }
                    }
                }
            }
        }

        @JavascriptInterface fun setSongTags(id: String, value: String) {
            runOnUiThread {
                if (musicSource != "cloud" || !playerSetup.complete || CloudSecrets.googleProfile(this@MainActivity) == null ||
                    songs.none { it.id == id && isAllowedSong(it) } || value.length > 1000) return@runOnUiThread
                val tags = try { JSONArray(value) } catch (_: Exception) { return@runOnUiThread }
                val token = CloudSecrets.read(this@MainActivity)
                val epoch = cloudSyncEpoch
                executor.execute {
                    try {
                        CloudSync.saveTags(token, id, tags)
                        val result = CloudSync.fetchTags(token)
                        runOnUiThread {
                            if (musicSource == "cloud" && epoch == cloudSyncEpoch && CloudSecrets.read(this@MainActivity) == token)
                                sendScript("window.WRLD.receiveSongTags(" + result.toString() + ");")
                        }
                    } catch (_: Exception) {
                        runOnUiThread {
                            if (musicSource == "cloud" && epoch == cloudSyncEpoch && CloudSecrets.read(this@MainActivity) == token)
                                showError("Could not save song tags")
                        }
                    }
                }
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
                if (!playerSetup.canUseSource(musicSource)) return@runOnUiThread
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
            .setUri(CloudPlaybackCache.mediaUri(song))
            .setMediaMetadata(MediaMetadata.Builder()
                .setTitle(song.title)
                .setArtist(song.artist)
                .setDurationMs(song.durationMs.takeIf { it > 0L })
                .setAlbumTitle(song.album).setArtworkUri(WrldCarArtwork.nowPlayingUri(this@MainActivity))
                .setExtras(WrldCarArtwork.thumbnailExtras(this@MainActivity, song.id)).build())
            .build()

        @JavascriptInterface fun playNext(id: String) {
            runOnUiThread {
                if (tvCommand("nextUp", JSONObject().put("id", id))) return@runOnUiThread

                val player = phonePlayer() ?: run {
                    showError("Audio service is still starting. Try again.")
                    return@runOnUiThread
                }
                val song = songs.firstOrNull { it.id == id && isAllowedSong(it) }
                if (song == null) {
                    showError("Song is not available in the selected music source.")
                    return@runOnUiThread
                }
                try {
                    PlaybackService.claimCloudPlayback()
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
                if (tvCommand("shuffle")) return@runOnUiThread

                val shuffle = PlaybackService.rollingShuffle
                if (phonePlayer() == null || shuffle == null) {
                    showError("Audio service is still starting. Try again.")
                    return@runOnUiThread
                }
                val library = songs.filter { isAllowedSong(it) }.distinctBy { it.id }
                if (library.isEmpty()) {
                    showError("No songs to shuffle")
                    return@runOnUiThread
                }
                try {
                    PlaybackService.claimCloudPlayback()
                    if (musicSource == "device") rememberCarLuck(chance)
                    shuffle.start(library.map { mediaItem(it) }, likedIds(), favoriteChance(chance),
                        PlaybackService.recentShuffleIds())
                    sendPlayerState()
                    sendQueue()
                    sendScript("window.WRLD.showMessage(" +
                        JSONObject.quote("Shuffling " + library.size + " songs") + ");")
                } catch (_: Exception) {
                    showError("Could not start shuffle.")
                }
            }
        }

        @JavascriptInterface fun startTaggedShuffle(ids: String, chance: Double) = startPageShuffle(ids, chance)

        @JavascriptInterface fun startPageShuffle(ids: String, chance: Double) {
            runOnUiThread {
                if (ids.length > 600000) return@runOnUiThread
                val requested = try {
                    val array = JSONArray(ids)
                    (0 until minOf(array.length(), 20000)).map { array.optString(it) }.toSet()
                } catch (_: Exception) { return@runOnUiThread }
                val library = songs.filter { it.id in requested && isAllowedSong(it) }.distinctBy { it.id }
                if (library.isEmpty()) { showError("No songs to shuffle on this page"); return@runOnUiThread }
                if (tvDevice != null) {
                    val chosen = RollingShufflePool(library, { it.id }, likedIds = likedIds(),
                        favoriteChance = favoriteChance(chance), recentIds = PlaybackService.recentShuffleIds())
                        .take(library.size).map { it.id }
                    tvCommand("queue", JSONObject().put("ids", JSONArray(chosen)).put("index", 0))
                    return@runOnUiThread
                }
                val shuffle = PlaybackService.rollingShuffle ?: return@runOnUiThread
                if (phonePlayer() == null) return@runOnUiThread
                try {
                    PlaybackService.claimCloudPlayback()
                    if (musicSource == "device") rememberCarLuck(chance)
                    shuffle.start(library.map { mediaItem(it) }, likedIds(), favoriteChance(chance), PlaybackService.recentShuffleIds())
                    sendPlayerState()
                    sendQueue()
                    sendScript("window.WRLD.showMessage(" + JSONObject.quote("Shuffling " + library.size + " songs") + ");")
                } catch (_: Exception) { showError("Could not shuffle songs on this page") }
            }
        }

        @JavascriptInterface fun setSyncedLuck(enabled: Boolean, multiplier: Double, initialize: Boolean) {
            runOnUiThread {
                if (musicSource == "cloud" && CloudSecrets.googleProfile(this@MainActivity) != null)
                    PlaybackService.setCloudLuck(JSONObject().put("enabled", enabled).put("multiplier", multiplier).put("initialize", initialize))
            }
        }

        private fun rememberCarLuck(chance: Double) {
            getSharedPreferences("wrld", MODE_PRIVATE).edit()
                .putString("car_local_luck", favoriteChance(chance)?.toString() ?: "").apply()
        }

        @JavascriptInterface fun updateShuffleLuck(chance: Double) {
            runOnUiThread {
                if (musicSource == "device") rememberCarLuck(chance)
                PlaybackService.rollingShuffle?.updateLuck(favoriteChance(chance))
            }
        }

        @JavascriptInterface fun playQueue(ids: String, index: Int) {
            runOnUiThread {
                if (tvDevice != null) { runCatching { tvCommand("queue", JSONObject().put("ids", JSONArray(ids)).put("index", index)) }; return@runOnUiThread }

                val player = phonePlayer() ?: return@runOnUiThread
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
                    PlaybackService.claimCloudPlayback()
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
                if (tvCommand(if (tvState?.optBoolean("playing") == true || tvState?.optBoolean("buffering") == true) "pause" else "play")) return@runOnUiThread

                val player = phonePlayer() ?: return@runOnUiThread
                if (player.playWhenReady && player.playbackState != Player.STATE_ENDED) player.pause()
                else if (player.mediaItemCount > 0) {
                    PlaybackService.claimCloudPlayback()
                    if (player.playbackState == Player.STATE_ENDED) player.seekToDefaultPosition()
                    if (player.playbackState == Player.STATE_IDLE) player.prepare()
                    player.play()
                }
                sendPlayerState()
            }
        }

        @JavascriptInterface fun next() {
            runOnUiThread {
                if (tvCommand("next")) return@runOnUiThread
 PlaybackService.claimCloudPlayback(); phonePlayer()?.seekToNextMediaItem(); sendPlayerState() }
        }

        @JavascriptInterface fun previous() {
            runOnUiThread {
                if (tvCommand("previous")) return@runOnUiThread

                phonePlayer()?.let {
                    PlaybackService.claimCloudPlayback()
                    if (it.currentPosition > 3000) it.seekTo(0)
                    else it.seekToPreviousMediaItem()
                }
                sendPlayerState()
            }
        }

        @JavascriptInterface fun seek(position: Long) {
            runOnUiThread {
                if (tvCommand("seek", JSONObject().put("position", position))) return@runOnUiThread

                val player = phonePlayer() ?: return@runOnUiThread
                if (!player.isCurrentMediaItemSeekable || !player.isCommandAvailable(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)) {
                    // An unsupported seek can reset a progressive extractor to byte zero.
                    showError("Seeking is not available for this track yet.")
                    sendPlayerState()
                    return@runOnUiThread
                }
                PlaybackService.claimCloudPlayback()
                val target = if (player.duration > 0L) position.coerceIn(0L, player.duration)
                    else position.coerceAtLeast(0L)
                player.seekTo(target)
                sendPlayerState()
            }
        }

        @JavascriptInterface fun setRepeat(mode: String) {
            runOnUiThread {
                if (tvCommand("repeat", JSONObject().put("mode", mode))) return@runOnUiThread

                PlaybackService.claimCloudPlayback()
                phonePlayer()?.repeatMode = when (mode) {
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

        @JavascriptInterface fun showMediaDiagnostics() {
            runOnUiThread {
                val report = "WRLD Android " + appVersion() + "\n" + PlaybackService.mediaDiagnostics()
                android.app.AlertDialog.Builder(this@MainActivity)
                    .setTitle("Media controls diagnostics")
                    .setMessage(report)
                    .setPositiveButton("Copy report") { _, _ ->
                        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                        clipboard.setPrimaryClip(android.content.ClipData.newPlainText("WRLD diagnostics", report))
                    }
                    .setNegativeButton("Close", null)
                    .show()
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
        PlaybackService.setCloudForeground(false)
        PlaybackService.cloudObserver = null
        PlaybackService.cloudHistoryObserver = null
        if (PlaybackService.phonePlaybackObserver === phonePlaybackObserver) PlaybackService.phonePlaybackObserver = null
        tvDevice = null; tvToken = ""; tvScope = ""; handler.removeCallbacks(tvTick); tvConnect.close()
        webReady = false
        googleCancel?.cancel()
        googleCancel = null
        handler.removeCallbacks(tick)
        controllerFuture?.let { MediaController.releaseFuture(it) }
        executor.shutdownNow()
        metadataExecutor.shutdownNow()
        stopCloudDurations()
        resetCloudMetadata()
        web.removeJavascriptInterface("WRLDNative")
        web.destroy()
        super.onDestroy()
    }
}

