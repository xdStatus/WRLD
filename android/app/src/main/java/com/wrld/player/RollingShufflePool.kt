package com.wrld.player

import kotlin.random.Random

/**
 * A bag of unselected tracks plus tracks temporarily postponed from the queue.
 * Selecting removes an item from the bag: no automatic duplicates in a pass.
 * A non-null favorite chance selects a category first, then a uniform track
 * within that category. It is independent of the library's favorite ratio.
 */
internal class RollingShufflePool<T>(
    items: List<T>,
    private val idOf: (T) -> String,
    private val random: Random = Random.Default,
    likedIds: Set<String> = emptySet(),
    favoriteChance: Double? = null,
    val recentIds: Set<String> = emptySet()
) {
    private val remaining = items.distinctBy(idOf).toMutableList()
    private val postponed = mutableListOf<T>()
    var likedIds: Set<String> = likedIds
    var favoriteChance: Double? = favoriteChance
    val count: Int get() = remaining.size + postponed.size

    fun remainingItems(): List<T> = remaining.toList()
    fun postponedItems(): List<T> = postponed.toList()

    fun take(): T? {
        if (postponed.isNotEmpty()) return postponed.removeAt(0)
        if (remaining.isEmpty()) return null
        val chance = favoriteChance
        // Choose the luck category first, so remembered favorites do not
        // silently reduce the requested 25% probability. Prefer fresh songs
        // within that category, falling back only when it is exhausted.
        val category = if (chance == null) remaining.indices.toList() else {
            val liked = remaining.indices.filter { idOf(remaining[it]) in likedIds }
            val regular = remaining.indices.filter { idOf(remaining[it]) !in likedIds }
            val choices = when {
                liked.isEmpty() -> regular
                regular.isEmpty() -> liked
                random.nextDouble() < chance.coerceIn(0.0, 0.25) -> liked
                else -> regular
            }
            choices
        }
        val fresh = category.filter { idOf(remaining[it]) !in recentIds }
        val eligible = fresh.ifEmpty { category }
        val index = eligible[random.nextInt(eligible.size)]
        return remaining.removeAt(index)
    }

    fun take(count: Int): List<T> = buildList {
        repeat(count.coerceAtLeast(0)) {
            val next = take() ?: return@buildList
            add(next)
        }
    }

    // Explicit Play Next consumes a track from the unselected/rescheduled pool.
    fun remove(id: String) {
        remaining.removeAll { idOf(it) == id }
        postponed.removeAll { idOf(it) == id }
    }

    // A manual insertion or Previous may temporarily displace the tail. Keep
    // that already-selected order ahead of fresh draws; never lose the tracks.
    fun postpone(items: List<T>) {
        if (items.isEmpty()) return
        postponed.addAll(0, items)
    }
}

