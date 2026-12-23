package com.wrld.player

import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RollingShufflePoolTest {
    private val library = (0 until 900).map { it.toString() }
    private val likes = library.take(50).toSet()

    @Test fun everySongExactlyOnceAcrossRollingRefills() {
        val pool = RollingShufflePool(library + library.first(), { it }, Random(14), likes, 0.25)
        val upcoming = pool.take(11).toMutableList()
        val played = mutableListOf<String>()
        assertEquals(11, upcoming.size)
        while (upcoming.isNotEmpty()) {
            played += upcoming.removeAt(0)
            upcoming += pool.take(11 - upcoming.size)
            assertTrue(upcoming.size <= 11)
            assertEquals(minOf(11, 900 - played.size), upcoming.size)
        }
        assertEquals(900, played.size)
        assertEquals(library.toSet(), played.toSet())
        assertEquals(0, pool.count)
    }

    @Test fun fixedProbabilityRatherThanRelativeWeight() {
        fun rate(chance: Double?, favoriteIds: Set<String>): Double {
            val rng = Random(123)
            var hits = 0
            repeat(10000) {
                val pool = RollingShufflePool(library, { it }, rng, favoriteIds, chance)
                val drawn = pool.take()
                if (drawn != null && drawn in favoriteIds) hits++
            }
            return hits / 10000.0
        }
        assertTrue(rate(null, likes) in 0.04..0.07)
        assertTrue(rate(0.25, likes) in 0.23..0.27)
        assertTrue(rate(0.075, likes) in 0.06..0.09)
        // A much bigger liked library still has the same fixed chance.
        assertTrue(rate(0.25, library.take(400).toSet()) in 0.23..0.27)
    }

    @Test fun emptyCategoryAlwaysFallsBackToRemainingTracks() {
        for (favoriteIds in listOf(emptySet<String>(), library.toSet())) {
            val pool = RollingShufflePool(library, { it }, Random(5), favoriteIds, 0.25)
            assertEquals(library.toSet(), pool.take(1000).toSet())
            assertEquals(0, pool.count)
        }
    }

    @Test fun manualQueueInsertionDoesNotLoseOrDuplicatePostponedSongs() {
        val pool = RollingShufflePool(library, { it }, Random(7), likes, 0.25)
        val initial = pool.take(11).toMutableList()
        val postponed = initial.removeAt(initial.lastIndex)
        pool.postpone(listOf(postponed))
        val chosen = library.first { it !in initial && it != postponed }
        pool.remove(chosen) // User manually requests it next.
        initial.add(1, chosen)
        assertEquals(postponed, pool.take())
        val rest = pool.take(900)
        assertEquals(900, (initial + postponed + rest).size)
        assertEquals(library.toSet(), (initial + postponed + rest).toSet())
        assertEquals(0, pool.count)
    }
}
