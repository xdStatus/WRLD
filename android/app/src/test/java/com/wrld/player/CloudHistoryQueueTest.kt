package com.wrld.player

import org.junit.Assert.*
import org.junit.Test

class CloudHistoryQueueTest {
    private val a = "r2_" + "a".repeat(24)
    private val b = "r2_" + "b".repeat(24)
    private val c = "r2_" + "c".repeat(24)

    @Test fun onlyActualCloudIdsAndNoConsecutiveDuplicates() {
        val queue = CloudHistoryQueue()
        queue.record("local-song")
        queue.record("r2_invalid")
        assertFalse(queue.hasPending)
        queue.record(a)
        queue.record(a)
        queue.record(b)
        assertEquals(listOf(a, b), queue.batch().map { it.first })
        queue.acknowledge(queue.batch())
        queue.record(b)
        assertFalse(queue.hasPending)
        queue.record(a)
        assertTrue(queue.hasPending)
    }

    @Test fun failedBatchRemainsPendingAndLaterPlaysKeepTheirOrder() {
        val queue = CloudHistoryQueue()
        queue.record(a)
        queue.record(b)
        val first = queue.batch()
        assertEquals(first, queue.batch()) // No acknowledgement on a failed request.
        queue.record(c)
        queue.record(a) // New play of A during the first request.
        queue.acknowledge(first)
        assertEquals(listOf(c, a), queue.batch().map { it.first })
        queue.acknowledge(queue.batch())
        assertFalse(queue.hasPending)
    }

    @Test fun oldAccountAcknowledgementCannotDeleteNewAccountHistory() {
        val queue = CloudHistoryQueue()
        queue.record(a)
        val old = queue.batch()
        queue.clear()
        assertFalse(queue.hasPending)
        queue.record(a)
        queue.acknowledge(old)
        assertEquals(listOf(a), queue.batch().map { it.first })
    }

    @Test fun queueIsBoundedToTheServerHistoryLimit() {
        val queue = CloudHistoryQueue()
        repeat(550) { queue.record("r2_" + it.toString(16).padStart(24, '0')) }
        assertEquals(500, queue.batch().size)
        assertEquals("r2_" + 50.toString(16).padStart(24, '0'), queue.batch().first().first)
    }
}
