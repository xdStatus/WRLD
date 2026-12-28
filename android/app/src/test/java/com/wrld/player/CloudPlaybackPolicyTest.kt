package com.wrld.player

import org.junit.Assert.*
import org.junit.Test

class CloudPlaybackPolicyTest {
    @Test fun cacheIsBoundedAndPrefetchIsMeteredAware() {
        val mib = 1024L * 1024
        assertEquals(500 * mib, CloudPlaybackPolicy.CACHE_BYTES)
        assertEquals(3, CloudPlaybackPolicy.UPCOMING_LIMIT)
        assertEquals(2 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 0, true))
        assertEquals(mib, CloudPlaybackPolicy.targetBytes(10 * mib, 1, true))
        assertEquals(8 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 0, false))
        assertEquals(4 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 1, false))
        assertEquals(mib / 2, CloudPlaybackPolicy.targetBytes(mib / 2, 0, false))
        assertEquals(0L, CloudPlaybackPolicy.targetBytes(0, 0, false))
        assertEquals(0L, CloudPlaybackPolicy.targetBytes(10 * mib, 2, false))
        assertEquals(4 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 0, true, 45000L))
        assertEquals(2 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 1, true, 45000L))
        assertEquals(0L, CloudPlaybackPolicy.targetBytes(10 * mib, 2, true, 90000L))
        assertEquals(3 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 2, false, 45000L))
        assertEquals(10 * mib, CloudPlaybackPolicy.targetBytes(10 * mib, 0, false, 45000L))
    }

    @Test fun remainingPlaybackLengthIsPositiveAndAccountsForOffset() {
        assertEquals(1000L, CloudPlaybackPolicy.remainingPlaybackBytes(1000L, 0L))
        assertEquals(750L, CloudPlaybackPolicy.remainingPlaybackBytes(1000L, 250L))
        assertNull(CloudPlaybackPolicy.remainingPlaybackBytes(0L, 0L))
        assertNull(CloudPlaybackPolicy.remainingPlaybackBytes(1000L, 1000L))
        assertNull(CloudPlaybackPolicy.remainingPlaybackBytes(1000L, 1001L))
        assertNull(CloudPlaybackPolicy.remainingPlaybackBytes(1000L, -1L))
    }

    @Test fun currentPlaybackTakesPriority() {
        assertFalse(CloudPlaybackPolicy.hasSafeBuffer(10_000, 34_999, 150_000))
        assertTrue(CloudPlaybackPolicy.hasSafeBuffer(10_000, 35_000, 150_000))
        assertTrue(CloudPlaybackPolicy.hasSafeBuffer(110_000, 119_900, 120_000))
        assertFalse(CloudPlaybackPolicy.hasSafeBuffer(100, 100, -1))
        assertFalse(CloudPlaybackPolicy.hasSafeBuffer(100, 100, 0))
    }

    @Test fun versionedAccountKeysCannotBeMixed() {
        val a = CloudPlaybackPolicy.accountScope("test-account-A")
        val b = CloudPlaybackPolicy.accountScope("test-account-B")
        assertTrue(CloudPlaybackPolicy.validRevision(a))
        assertNotEquals(a, b)
        assertEquals("", CloudPlaybackPolicy.accountScope(""))
        val rev = CloudPlaybackPolicy.revisionKey("song", "v1", 500, 12_345)
        assertEquals(rev, CloudPlaybackPolicy.revisionKey("song", "v1", 500, 12_345))
        assertNotEquals(rev, CloudPlaybackPolicy.revisionKey("song", "v2", 500, 12_345))
        assertNotEquals(rev, CloudPlaybackPolicy.revisionKey("song", "v1", 500, 12_346))
        assertNotEquals(CloudPlaybackPolicy.cacheKey(a, rev), CloudPlaybackPolicy.cacheKey(b, rev))
        assertFalse(CloudPlaybackPolicy.cacheKey(a, rev).contains("test-account-A"))
        assertFalse(CloudPlaybackPolicy.validRevision("../unsafe"))
    }

    @Test fun networkRetryHasBackoffAndCap() {
        assertEquals(2000L, CloudPlaybackPolicy.retryDelay(0))
        assertEquals(4000L, CloudPlaybackPolicy.retryDelay(1))
        assertEquals(30_000L, CloudPlaybackPolicy.retryDelay(5))
        assertEquals(30_000L, CloudPlaybackPolicy.retryDelay(100))
    }
}
