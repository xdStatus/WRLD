package com.wrld.player

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService.LibraryParams
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.media3.session.MediaSession
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/** The car uses the existing player, auth, source selection and smart-streaming data source.
 * The library exists even when the phone Activity has never been opened in this process. */
@OptIn(UnstableApi::class)
internal class AutoMediaLibrary(
    private val context: Context,
    private val historySaved: (String, CloudSync.Snapshot) -> Unit
) : MediaLibrarySession.Callback {
    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val historyExecutor = Executors.newSingleThreadExecutor()
    private val historyQueue = CloudHistoryQueue()
    private var historyAccount: Scope? = null
    private var historyInFlight = false
    private var historyRetryAt = 0L
    private var historyEpoch = 0L
    private val prefs = context.getSharedPreferences("wrld-cloud", Context.MODE_PRIVATE)
    private val setup = context.getSharedPreferences("wrld-onboarding", Context.MODE_PRIVATE)
    private val local = CollectionStore(context)
    private val history = HistoryStore(context)
    private data class Scope(val source: String, val token: String = "")
    private data class Snapshot(val scope: Scope, val songs: Map<String, Song>, val tree: CarBrowseTree, val at: Long)
    @Volatile private var cached: Snapshot? = null
    @Volatile private var closed = false
    private val addFavorite = SessionCommand("wrld.car.FAVORITE_ADD", Bundle.EMPTY)
    private val removeFavorite = SessionCommand("wrld.car.FAVORITE_REMOVE", Bundle.EMPTY)
    private val notificationShuffle = SessionCommand("wrld.notification.SHUFFLE_ALL", Bundle.EMPTY)
    private var notificationController: MediaSession.ControllerInfo? = null
    private var notificationButtons: Pair<Boolean?, Boolean>? = null
    private var notificationRefreshPosted = false
    private var notificationControlError: String? = null
    private var notificationPreferenceResult: String? = null

    fun notificationDiagnostics(): String = "Control registration: ${notificationController != null}\n" +
        "Notification controller trusted: ${notificationController?.isTrusted}\n" +
        "Notification controller own UID: ${notificationController?.let(::own)}\n" +
        "Custom controls requested: ${notificationButtons != null}\n" +
        "Control update result: ${notificationPreferenceResult ?: "not reported"}\n" +
        "Control error: ${notificationControlError ?: "none"}"
    private var knownFavorites: Pair<Scope, Set<String>>? = null
    private var favoriteBusy = false
    private val carControllers = mutableSetOf<MediaSession.ControllerInfo>()
    private var lastCarFavorite: Boolean? = null
    private var carButtonsVisible = false

    fun updateFavorites(session: MediaSession, likes: Set<String>? = null) {
        if (closed) return
        val account = scope()
        if (account != null && likes != null) {
            if (cached?.tree?.favoriteIds != likes) cached = null
            knownFavorites = account to likes
        }
        refreshNotificationControls(session)
        // Car controls remain separate from the platform notification controller.
        if (carControllers.isEmpty()) return
        val liked = if (account?.source == "device") ids(local.read().optJSONArray("liked")).toSet()
            else knownFavorites?.takeIf { it.first == account }?.second.orEmpty()
        val current = session.player.currentMediaItem?.mediaId
        val selected = current != null && current in liked
        val canLike = current != null && account != null &&
            (account.source == "device" || currentGoogleAccount(account))
        val desired = if (canLike) selected else null
        if (desired == lastCarFavorite && carButtonsVisible == canLike) return
        // Defer outside ExoPlayer's event dispatch so even a host-specific
        // compatibility failure cannot interrupt phone playback notifications.
        main.post {
            if (closed || carControllers.isEmpty()) return@post
            try {
                carControllers.toList().forEach { controller ->
                    session.setMediaButtonPreferences(controller,
                        if (desired != null) listOf(favoriteButton(desired)) else emptyList())
                }
                lastCarFavorite = desired
                carButtonsVisible = desired != null
            } catch (error: Exception) {
                android.util.Log.w("WRLDCar", "Could not update car controls", error)
            }
        }
    }

    // The notification controller is created internally by Media3. Configure it
    // only after connection, never change the phone Activity's handshake or
    // broadcast preferences to every controller.
    private fun refreshNotificationControls(session: MediaSession) {
        if (closed || notificationRefreshPosted) return
        notificationRefreshPosted = true
        main.post {
            notificationRefreshPosted = false
            if (closed) return@post
            val controller = session.mediaNotificationControllerInfo ?: return@post
            try {
                if (notificationController != controller) {
                    // Commands were granted in onConnect, before Media3 created
                    // the platform controller. Do not replace those commands here:
                    // the framework default may be read-only for an app-owned
                    // controller that the platform has not marked trusted.
                    notificationController = controller
                    notificationButtons = null
                }
                val account = scope()
                val current = session.player.currentMediaItem
                val canControl = account != null && current != null &&
                    PlaybackProfile.current(context)?.allows(current) == true &&
                    (account.source == "device" || currentGoogleAccount(account))
                val liked = if (account?.source == "device")
                    ids(local.read().optJSONArray("liked")).toSet()
                else knownFavorites?.takeIf { it.first == account }?.second
                val selected = if (canControl && liked != null && current != null) current.mediaId in liked else null
                val state = selected to canControl
                if (state == notificationButtons) return@post
                val buttons = mutableListOf<CommandButton>()
                if (selected != null) buttons.add(favoriteButton(selected, notification = true))
                if (canControl) buttons.add(
                    CommandButton.Builder(CommandButton.ICON_UNDEFINED)
                        .setCustomIconResId(R.drawable.ic_notification_shuffle)
                        .setDisplayName("Shuffle All")
                        .setSessionCommand(notificationShuffle)
                        .setSlots(CommandButton.SLOT_FORWARD_SECONDARY, CommandButton.SLOT_OVERFLOW)
                        .build()
                )
                val result = session.setMediaButtonPreferences(controller, buttons)
                notificationPreferenceResult = "pending"
                result.addListener({
                    notificationPreferenceResult = try {
                        val code = result.get().resultCode
                        if (code == SessionResult.RESULT_ERROR_NOT_SUPPORTED)
                            "$code (controller does not acknowledge preference updates; check platform actions)"
                        else code.toString()
                    }
                        catch (error: Exception) { error.javaClass.simpleName }
                }, java.util.concurrent.Executor { task -> main.post(task) })
                notificationButtons = state
                notificationControlError = null
            } catch (error: Exception) {
                notificationControlError = error.javaClass.simpleName
                android.util.Log.w("WRLDNotification", "Could not refresh system media controls", error)
            }
        }
    }

    private fun favoriteButton(selected: Boolean, notification: Boolean = false): CommandButton =
        CommandButton.Builder(CommandButton.ICON_UNDEFINED)
            .setCustomIconResId(if (selected) R.drawable.ic_car_heart_filled else R.drawable.ic_car_heart)
            .setDisplayName(if (selected) "Remove from liked songs" else "Like song")
            .setSessionCommand(if (selected) removeFavorite else addFavorite)
            .apply { if (notification) setSlots(CommandButton.SLOT_BACK_SECONDARY, CommandButton.SLOT_OVERFLOW) }
            .build()


    fun close() { closed = true; invalidate(); executor.shutdownNow(); historyExecutor.shutdownNow() }
    fun invalidate() {
        cached = null
        knownFavorites = null
        historyAccount = null
        historyQueue.clear()
        historyRetryAt = 0L
        historyEpoch++
    }

    private fun scope(): Scope? {
        // First-time login/setup and local media permission must happen on the phone.
        if (!setup.getBoolean("setup_complete", false)) return null
        val source = prefs.getString("source", "cloud")
        if (source == "device") {
            if (!setup.getBoolean("local_enabled", false)) return null
            val permission = if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE
            if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) return null
            return Scope("device")
        }
        if (source != "cloud") return null
        val token = CloudSecrets.read(context)
        return if (token.isBlank()) null else Scope("cloud", token)
    }

    private fun ids(rows: JSONArray?): List<String> =
        if (rows == null) emptyList() else (0 until rows.length()).map { rows.optString(it) }.filter { it.isNotBlank() }
    private fun allowed(song: Song, scope: Scope): Boolean =
        if (scope.source == "device") song.uri.scheme == "content" && !song.id.startsWith("r2_")
        else song.id.startsWith("r2_") && song.uri.scheme == "https" &&
            song.uri.host == android.net.Uri.parse(CloudLibrary.BASE_URL).host &&
            song.uri.encodedPath?.startsWith("/api/stream/") == true

    private fun snapshot(scope: Scope): Snapshot {
        cached?.let { if (it.scope == scope && SystemClock.elapsedRealtime() - it.at < 30_000) return it }
        val tracks = if (scope.source == "device") LibraryRepository.scan(context) else CloudLibrary.fetch(scope.token).songs
        val songs = tracks.filter { allowed(it, scope) }.associateBy { it.id }
        val data = if (scope.source == "device") local.read() else try { CloudSync.fetch(scope.token).data } catch (_: Exception) { JSONObject() }
        val raw = data.optJSONArray("playlists") ?: JSONArray()
        val playlists = (0 until minOf(raw.length(), 500)).mapNotNull { i ->
            val p = raw.optJSONObject(i) ?: return@mapNotNull null
            val id = p.optString("id")
            if (id.isBlank()) null else CarBrowseTree.Playlist(id, p.optString("name", "Playlist"), ids(p.optJSONArray("ids")))
        }
        val recent = if (scope.source == "device") history.read() else data.optJSONArray("history")
        val tree = CarBrowseTree(songs.values.map { CarBrowseTree.Track(it.id, it.title, it.artist) },
            ids(data.optJSONArray("liked")), playlists, ids(recent))
        return Snapshot(scope, songs, tree, SystemClock.elapsedRealtime()).also { if (!closed && scope() == scope) cached = it }
    }

    // Network/MediaStore work never runs on the player's main looper. Verify the
    // source and account again immediately before any result is given to the host.
    private fun <T> load(unavailable: () -> T, result: (Snapshot) -> T): ListenableFuture<T> {
        val future = SettableFuture.create<T>()
        if (closed) { future.set(unavailable()); return future }
        try {
            executor.execute {
                val data = try { scope()?.let(::snapshot) } catch (_: Exception) { null }
                main.post {
                    try {
                        future.set(if (!closed && !future.isCancelled && data != null && scope() == data.scope) result(data) else unavailable())
                    } catch (_: Exception) { future.set(unavailable()) }
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { future.set(unavailable()) }
        return future
    }

    private fun own(controller: MediaSession.ControllerInfo) = controller.uid == Process.myUid()
    private fun trusted(controller: MediaSession.ControllerInfo): Boolean {
        if (own(controller) || controller.isTrusted) return true
        // The Android Auto companion can use the legacy browser protocol. Do
        // not trust a package-name string alone: check its actual UID and signature.
        val pm = context.packageManager
        return controller.packageName == "com.google.android.projection.gearhead" &&
            pm.getPackagesForUid(controller.uid)?.contains(controller.packageName) == true &&
            pm.checkSignatures(controller.packageName, "com.google.android.gms") == PackageManager.SIGNATURE_MATCH
    }

    override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
        if (!trusted(controller)) return MediaSession.ConnectionResult.reject()
        // We already verified the caller above, including our own UID and
        // signature-checked Android Auto. The framework's default onConnect
        // can still return READ_ONLY commands for controllers it does not mark
        // trusted (notably the internal media notification controller).
        // Grant the full normal playback commands at connection time; Media3
        // intersects this set with the actual capabilities of the player.
        val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
            .add(addFavorite).add(removeFavorite)
        if (own(controller)) commands.add(notificationShuffle)
        return MediaSession.ConnectionResult.AcceptedResultBuilder(session, controller)
            .setAvailableSessionCommands(commands.build())
            .setAvailablePlayerCommands(MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS)
            .build()
    }

    override fun onPostConnect(session: MediaSession, controller: MediaSession.ControllerInfo) {
        super.onPostConnect(session, controller)
        if (controller.packageName == "com.google.android.projection.gearhead" && trusted(controller)) {
            if (carControllers.add(controller)) {
                lastCarFavorite = null
                carButtonsVisible = false
            }
            updateFavorites(session)
        }
        refreshNotificationControls(session)
    }

    override fun onDisconnected(session: MediaSession, controller: MediaSession.ControllerInfo) {
        super.onDisconnected(session, controller)
        if (carControllers.remove(controller) && carControllers.isEmpty()) {
            lastCarFavorite = null
            carButtonsVisible = false
        }
        if (notificationController == controller) {
            notificationController = null
            notificationButtons = null
        }
    }

    override fun onCustomCommand(session: MediaSession, controller: MediaSession.ControllerInfo,
        customCommand: SessionCommand, args: Bundle): ListenableFuture<SessionResult> {
        if (!trusted(controller)) return Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED))
        if (customCommand.customAction == notificationShuffle.customAction) {
            if (controller != session.mediaNotificationControllerInfo)
                return Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED))
            return shuffleFromNotification(session)
        }
        val enabled = when (customCommand.customAction) {
            addFavorite.customAction -> true
            removeFavorite.customAction -> false
            else -> return super.onCustomCommand(session, controller, customCommand, args)
        }
        val account = scope()
        val item = session.player.currentMediaItem
        val denied = SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED)
        if (account == null || item == null || favoriteBusy || closed ||
            PlaybackProfile.current(context)?.allows(item) != true ||
            (account.source == "cloud" && !currentGoogleAccount(account))) return Futures.immediateFuture(denied)
        val id = item.mediaId
        val future = SettableFuture.create<SessionResult>()
        favoriteBusy = true
        try {
            historyExecutor.execute {
                var saved: CloudSync.Snapshot? = null
                val data = try {
                    if (scope() != account || closed) null
                    else if (account.source == "device") local.like(id, enabled)
                    else {
                        saved = saveFavorite(account, id, enabled)
                        saved?.data
                    }
                } catch (_: Exception) { null }
                main.post {
                    favoriteBusy = false
                    if (closed || scope() != account || data == null) {
                        future.set(SessionResult(SessionResult.RESULT_ERROR_IO))
                        return@post
                    }
                    val likes = ids(data.optJSONArray("liked")).toSet()
                    cached = null
                    knownFavorites = account to likes
                    PlaybackService.rollingShuffle?.updateLikes(likes)
                    saved?.let { PlaybackService.cloudLikes(likes); historySaved(account.token, it) }
                    updateFavorites(session, likes)
                    if (session is MediaLibrarySession) session.notifyChildrenChanged("liked",
                        if (likes.size <= CarBrowseTree.LIMIT) likes.size else (likes.size + CarBrowseTree.LIMIT - 1) / CarBrowseTree.LIMIT, null)
                    future.set(SessionResult(SessionResult.RESULT_SUCCESS))
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            favoriteBusy = false
            future.set(SessionResult(SessionResult.RESULT_ERROR_IO))
        }
        return future
    }

    private fun shuffleFromNotification(session: MediaSession): ListenableFuture<SessionResult> {
        val requestedScope = scope()
        val requestedTrack = session.player.currentMediaItem
        val denied = SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED)
        if (requestedScope == null || requestedTrack == null ||
            PlaybackProfile.current(context)?.allows(requestedTrack) != true ||
            (requestedScope.source == "cloud" && !currentGoogleAccount(requestedScope))) {
            return Futures.immediateFuture(denied)
        }
        return load({ SessionResult(SessionResult.RESULT_ERROR_IO) }) { data ->
            // Don't replace a new track or a new account that was selected while loading.
            if (data.scope != requestedScope ||
                session.player.currentMediaItem?.mediaId != requestedTrack.mediaId ||
                (data.scope.source == "cloud" && !currentGoogleAccount(data.scope))) return@load denied
            val library = data.songs.values.map(::playable)
            val shuffle = PlaybackService.rollingShuffle
            if (library.isEmpty() || shuffle == null) return@load SessionResult(SessionResult.RESULT_ERROR_IO)
            val chance = if (data.scope.source == "cloud") PlaybackService.carLuckChance()
                else context.getSharedPreferences("wrld", Context.MODE_PRIVATE)
                    .getString("car_local_luck", "")?.toDoubleOrNull()?.coerceIn(.025, .25)
            PlaybackService.claimCloudPlayback()
            session.player.shuffleModeEnabled = false
            shuffle.start(library, data.tree.favoriteIds, chance, PlaybackService.recentShuffleIds())
            updateFavorites(session, data.tree.favoriteIds)
            SessionResult(SessionResult.RESULT_SUCCESS)
        }
    }

    private fun saveFavorite(account: Scope, id: String, enabled: Boolean): CloudSync.Snapshot? {
        var current = CloudSync.fetch(account.token)
        repeat(3) {
            if (!currentGoogleAccount(account)) return null
            val merged = CloudCollectionMerge.setLike(current.data, id, enabled)
            try { return CloudSync.save(account.token, current.revision, merged) }
            catch (conflict: CloudSync.Conflict) { current = conflict.current }
        }
        return null
    }

    private fun node(node: CarBrowseTree.Node): MediaItem = MediaItem.Builder().setMediaId(node.id)
        .setMediaMetadata(MediaMetadata.Builder().setTitle(node.title).setArtist(node.subtitle)
            .setArtworkUri(WrldCarArtwork.uri(context, node.artworkId, node.favorite))
            .setIsBrowsable(!node.playable).setIsPlayable(node.playable)
            .setMediaType(if (node.playable) MediaMetadata.MEDIA_TYPE_MUSIC else MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
            .build()).build()

    private fun playable(song: Song): MediaItem = MediaItem.Builder().setMediaId(song.id)
        .setUri(CloudPlaybackCache.mediaUri(song))
        .setMediaMetadata(MediaMetadata.Builder().setTitle(song.title).setArtist(song.artist)
            .setDurationMs(song.durationMs.takeIf { it > 0L })
            .setAlbumTitle(song.album).setArtworkUri(WrldCarArtwork.nowPlayingUri(context))
            .setExtras(WrldCarArtwork.thumbnailExtras(context, song.id)).setIsBrowsable(false).setIsPlayable(true)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC).build()).build()

    override fun onGetLibraryRoot(session: MediaLibrarySession, browser: MediaSession.ControllerInfo,
                                  params: LibraryParams?): ListenableFuture<LibraryResult<MediaItem>> =
        Futures.immediateFuture(if (trusted(browser)) LibraryResult.ofItem(node(CarBrowseTree.Node(CarBrowseTree.ROOT, "WRLD")), params)
            else LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))

    override fun onGetChildren(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String,
                               page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
        if (!trusted(browser)) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
        if (parentId == CarBrowseTree.ROOT)
            return Futures.immediateFuture(LibraryResult.ofItemList(CarBrowseTree.rootNodes().map(::node), params))
        // Android Auto ignores pagination, so the hierarchy itself bounds the list.
        return load({ LibraryResult.ofError(LibraryResult.RESULT_ERROR_IO) }) { data ->
            updateFavorites(session, data.tree.favoriteIds)
            data.tree.children(parentId)?.let { LibraryResult.ofItemList(it.map(::node), params) }
                ?: LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE)
        }
    }

    override fun onGetItem(session: MediaLibrarySession, browser: MediaSession.ControllerInfo,
                           mediaId: String): ListenableFuture<LibraryResult<MediaItem>> {
        if (!trusted(browser)) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
        return load({ LibraryResult.ofError(LibraryResult.RESULT_ERROR_IO) }) { data ->
            data.tree.item(mediaId)?.let { LibraryResult.ofItem(node(it), null) }
                ?: LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE)
        }
    }

    override fun onSearch(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String,
                          params: LibraryParams?): ListenableFuture<LibraryResult<Void>> {
        if (!trusted(browser)) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
        return load({ LibraryResult.ofError(LibraryResult.RESULT_ERROR_IO) }) { data ->
            session.notifySearchResultChanged(browser, query, data.tree.search(query).size, params)
            LibraryResult.ofVoid(params)
        }
    }

    override fun onGetSearchResult(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String,
                                   page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
        if (!trusted(browser)) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
        return load({ LibraryResult.ofError(LibraryResult.RESULT_ERROR_IO) }) { data ->
            LibraryResult.ofItemList(data.tree.search(query).map(::node), params)
        }
    }

    private fun selected(data: Snapshot, item: MediaItem): CarBrowseTree.Selection? {
        val query = item.requestMetadata.searchQuery
        return if (query != null) data.tree.search(query).firstOrNull()?.let { data.tree.selection(it.id) }
            else data.tree.selection(item.mediaId)
    }

    override fun onAddMediaItems(session: MediaSession, controller: MediaSession.ControllerInfo,
                                 mediaItems: List<MediaItem>): ListenableFuture<List<MediaItem>> {
        // The existing phone UI already resolves and filters its own catalog.
        if (own(controller)) return super.onAddMediaItems(session, controller, mediaItems)
        if (!trusted(controller)) return Futures.immediateFuture(emptyList())
        return load({ emptyList() }) { data ->
            mediaItems.mapNotNull { item -> selected(data, item)?.let { data.songs[it.ids[it.index]] }?.let(::playable) }
        }
    }

    override fun onSetMediaItems(session: MediaSession, controller: MediaSession.ControllerInfo,
                                 mediaItems: List<MediaItem>, startIndex: Int,
                                 startPositionMs: Long): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
        if (own(controller)) return super.onSetMediaItems(session, controller, mediaItems, startIndex, startPositionMs)
        if (!trusted(controller)) return Futures.immediateFailedFuture(SecurityException("Untrusted media controller"))
        val unavailable = { MediaSession.MediaItemsWithStartPosition(emptyList(), C.INDEX_UNSET, C.TIME_UNSET) }
        return load(unavailable) { data ->
            val chosen = mediaItems.getOrNull(startIndex.coerceAtLeast(0)) ?: return@load unavailable()
            updateFavorites(session, data.tree.favoriteIds)
            if (chosen.mediaId == CarBrowseTree.SHUFFLE) {
                val library = data.songs.values.map(::playable)
                if (library.isEmpty()) return@load unavailable()
                val shuffle = PlaybackService.rollingShuffle ?: return@load unavailable()
                val chance = if (data.scope.source == "cloud") PlaybackService.carLuckChance()
                    else context.getSharedPreferences("wrld", Context.MODE_PRIVATE)
                        .getString("car_local_luck", "")?.toDoubleOrNull()?.coerceIn(.025, .25)
                PlaybackService.claimCloudPlayback()
                session.player.shuffleModeEnabled = false
                val first = shuffle.prepareForController(library, data.tree.favoriteIds, chance, PlaybackService.recentShuffleIds())
                return@load MediaSession.MediaItemsWithStartPosition(first, 0, 0L)
            }
            val selection = selected(data, chosen) ?: return@load unavailable()
            val queue = selection.ids.mapNotNull { data.songs[it]?.let(::playable) }
            if (queue.isEmpty()) return@load unavailable()
            PlaybackService.rollingShuffle?.cancel()
            MediaSession.MediaItemsWithStartPosition(queue, selection.index, C.TIME_UNSET)
        }
    }

    // One writer for phone, notification, Bluetooth and Android Auto playback.
    // Called only by the service after a track actually starts playing. Token
    // and source checks prevent an old queue from writing to a new account.
    fun recordCloudHistory(id: String, token: String) {
        if (closed || !token.matches(Regex("gacct_[a-f0-9]{64}"))) return
        val account = Scope("cloud", token)
        if (!currentGoogleAccount(account)) return
        if (historyAccount != account) {
            historyQueue.clear()
            historyAccount = account
            historyRetryAt = 0L
            historyEpoch++
        }
        historyQueue.record(id)
        flushCloudHistory()
    }

    private fun currentGoogleAccount(account: Scope): Boolean =
        !closed && account.source == "cloud" && account.token.matches(Regex("gacct_[a-f0-9]{64}")) && scope() == account &&
            CloudSecrets.googleProfile(context) != null

    // Failed requests retain pending records. A later track, foreground
    // refresh or existing playback heartbeat retries after a short cooldown.
    // Never create an additional idle polling loop.
    fun flushCloudHistory() {
        if (closed || historyInFlight || !historyQueue.hasPending ||
            SystemClock.elapsedRealtime() < historyRetryAt) return
        val account = historyAccount ?: return
        if (!currentGoogleAccount(account)) return
        val batch = historyQueue.batch()
        val epoch = historyEpoch
        historyInFlight = true
        try {
            historyExecutor.execute {
                val saved = try {
                    if (currentGoogleAccount(account)) saveHistoryBatch(account, batch) else null
                } catch (_: Exception) { null }
                main.post {
                    historyInFlight = false
                    if (closed) return@post
                    if (epoch == historyEpoch && currentGoogleAccount(account)) {
                        if (saved != null) {
                            historyQueue.acknowledge(batch)
                            historyRetryAt = 0L
                            cached = null
                            historySaved(account.token, saved)
                        } else historyRetryAt = SystemClock.elapsedRealtime() + 30_000L
                    }
                    flushCloudHistory()
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { historyInFlight = false }
    }

    private fun saveHistoryBatch(account: Scope, batch: List<Pair<String, Long>>): CloudSync.Snapshot? {
        var current = CloudSync.fetch(account.token)
        repeat(3) {
            if (!currentGoogleAccount(account)) return null
            val merged = batch.fold(current.data) { data, entry ->
                CloudCollectionMerge.addHistory(data, entry.first)
            }
            if (merged.optJSONArray("history")?.toString() == current.data.optJSONArray("history")?.toString())
                return current
            try { return CloudSync.save(account.token, current.revision, merged) }
            catch (conflict: CloudSync.Conflict) { current = conflict.current }
        }
        return null
    }

}
