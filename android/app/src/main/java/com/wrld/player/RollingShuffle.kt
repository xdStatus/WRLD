package com.wrld.player

import androidx.media3.common.MediaItem
import androidx.media3.common.Player

/**
 * Main-thread, service-owned rolling queue. Past tracks remain in Media3 for
 * Previous/Repeat All, but at most ten tracks are scheduled after the current
 * track. Refill is independent of the Activity and WebView lifetime.
 */
internal class RollingShuffle(private val player: Player, private val onChanged: () -> Unit = {}) {
    companion object { const val UPCOMING_LIMIT = 10 }

    private var pool: RollingShufflePool<MediaItem>? = null
    private var mutating = false
    private var pendingInitial: List<String>? = null
    val active: Boolean get() = pool != null
    val remainingCount: Int get() = pool?.count ?: 0

    data class Snapshot(val remaining: List<MediaItem>, val postponed: List<MediaItem>,
        val likedIds: Set<String>, val recentIds: Set<String>, val favoriteChance: Double?)

    fun snapshot(): Snapshot? = pool?.let {
        Snapshot(it.remainingItems(), it.postponedItems(), it.likedIds, it.recentIds, it.favoriteChance)
    }

    fun restore(items: List<MediaItem>, index: Int, position: Long, saved: Snapshot) {
        pendingInitial = null
        pool = RollingShufflePool(saved.remaining, { it.mediaId }, likedIds = saved.likedIds,
            favoriteChance = saved.favoriteChance, recentIds = saved.recentIds)
        pool?.postpone(saved.postponed)
        mutating = true
        try {
            player.playWhenReady = false
            player.setMediaItems(items, index, position)
        } finally { mutating = false }
    }

    fun start(items: List<MediaItem>, likedIds: Set<String>, favoriteChance: Double?,
              recentIds: Set<String> = emptySet()) {
        require(items.isNotEmpty())
        val initial = prepareForController(items, likedIds, favoriteChance, recentIds)
        pendingInitial = null
        mutating = true
        try {
            player.setMediaItems(initial, 0, 0L)
            player.prepare()
            player.play()
        } catch (error: Exception) {
            cancel()
            throw error
        } finally {
            mutating = false
        }
    }

    // Media3 sets the returned queue after its asynchronous browse callback.
    // Do not refill the previously playing timeline while waiting for that set.
    fun prepareForController(items: List<MediaItem>, likedIds: Set<String>, favoriteChance: Double?,
                             recentIds: Set<String>): List<MediaItem> {
        require(items.isNotEmpty())
        val bag = RollingShufflePool(items, { it.mediaId }, likedIds = likedIds,
            favoriteChance = favoriteChance, recentIds = recentIds)
        val initial = bag.take(UPCOMING_LIMIT + 1)
        pool = bag
        pendingInitial = initial.map { it.mediaId }
        return initial
    }

    fun cancel() { pool = null; pendingInitial = null }

    // The service may already be playing while a recreated Activity connects.
    fun clearPlayback() {
        cancel()
        player.stop()
        player.clearMediaItems()
    }

    fun updateLuck(chance: Double?) {
        pool?.let { if (it.favoriteChance != chance) { it.favoriteChance = chance; onChanged() } }
    }
    fun updateLikes(ids: Set<String>) {
        pool?.let { if (it.likedIds != ids) { it.likedIds = ids; onChanged() } }
    }

    fun reconcile() {
        val bag = pool ?: return
        if (mutating) return
        pendingInitial?.let { expected ->
            if (player.mediaItemCount != expected.size ||
                expected.indices.any { player.getMediaItemAt(it).mediaId != expected[it] }) return
            pendingInitial = null
        }
        if (player.mediaItemCount == 0) { cancel(); return }
        val current = player.currentMediaItemIndex
        if (current !in 0 until player.mediaItemCount) return
        mutating = true
        try {
            val limit = current + 1 + UPCOMING_LIMIT
            // E.g. Previous, a manual Play Next, or Repeat All wrapping around.
            if (player.mediaItemCount > limit) {
                val tail = (limit until player.mediaItemCount).map { player.getMediaItemAt(it) }
                bag.postpone(tail)
                player.removeMediaItems(limit, player.mediaItemCount)
            }
            val needed = (limit - player.mediaItemCount).coerceAtLeast(0)
            val next = bag.take(needed)
            if (next.isNotEmpty()) player.addMediaItems(next)
        } finally {
            mutating = false
        }
    }

    fun playNext(item: MediaItem): Boolean {
        val bag = pool ?: return false
        if (player.mediaItemCount == 0) { cancel(); return false }
        val next = (player.currentMediaItemIndex + 1).coerceIn(0, player.mediaItemCount)
        val existing = (next until player.mediaItemCount)
            .firstOrNull { player.getMediaItemAt(it).mediaId == item.mediaId }
        mutating = true
        try {
            if (existing == null) {
                bag.remove(item.mediaId)
                player.addMediaItem(next, item)
            } else if (existing != next) {
                player.moveMediaItem(existing, next)
            }
            if (player.repeatMode == Player.REPEAT_MODE_ONE)
                player.repeatMode = Player.REPEAT_MODE_OFF
        } finally {
            mutating = false
        }
        reconcile()
        return true
    }

    fun removeQueued(index: Int, id: String): Boolean {
        if (pool == null) return false
        if (index > player.currentMediaItemIndex && index in 0 until player.mediaItemCount &&
            player.getMediaItemAt(index).mediaId == id) {
            mutating = true
            try { player.removeMediaItem(index) } finally { mutating = false }
            reconcile()
        }
        return true
    }
}

