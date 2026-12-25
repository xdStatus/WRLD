package com.wrld.player

import kotlin.random.Random
import org.junit.Assert.*
import org.junit.Test

class ShuffleMemoryTest {
    @Test fun freshSongsBeforeRecentWhenLuckDisabled() {
        val pool = RollingShufflePool((1..30).toList(), { it.toString() }, Random(42),
            recentIds = (1..10).map { it.toString() }.toSet())
        val fresh = pool.take(20)
        assertEquals((11..30).toSet(), fresh.toSet())
        assertEquals((1..10).toSet(), pool.take(10).toSet())
        assertEquals(0, pool.count)
    }

    @Test fun recentFavoritesDoNotChangeLuckProbability() {
        val items = (1..100).toList()
        val liked = (1..10).map { it.toString() }.toSet()
        val recent = liked + setOf("11", "12")
        val random = Random(23)
        val selected = (1..8000).count {
            val pool = RollingShufflePool(items, { it.toString() }, random,
                likedIds = liked, favoriteChance = .25, recentIds = recent)
            pool.take()!! <= 10
        }
        assertTrue("25% remains approximately 25% even if all favorites are recent: $selected",
            selected in 1830..2170)
    }

    @Test fun freshWithinCategoryAndSavedBagRetainOrder() {
        val pool = RollingShufflePool(listOf("a", "b", "c", "d"), { it }, Random(3),
            likedIds = setOf("a", "b"), favoriteChance = 0.25, recentIds = setOf("a", "c"))
        assertTrue(pool.take() in setOf("b", "d"))
        pool.postpone(listOf("manual"))
        val saved = RollingShufflePool(pool.remainingItems(), { it }, Random(3),
            likedIds = pool.likedIds, favoriteChance = pool.favoriteChance, recentIds = pool.recentIds)
        saved.postpone(pool.postponedItems())
        assertEquals("manual", saved.take())
        assertEquals(pool.count - 1, saved.count)
    }
}
