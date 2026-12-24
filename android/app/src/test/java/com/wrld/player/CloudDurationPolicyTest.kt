package com.wrld.player

import org.junit.Assert.*
import org.junit.Test

class CloudDurationPolicyTest {
    @Test fun catalogMetadataSupportsBothUnitsAndRejectsUnknown() {
        assertEquals(123456L, CloudDurationPolicy.catalogDuration(123456.0, 12.0))
        assertEquals(123450L, CloudDurationPolicy.catalogDuration(0.0, 123.45))
        assertEquals(0L, CloudDurationPolicy.catalogDuration(Double.NaN, Double.POSITIVE_INFINITY))
        assertEquals(0L, CloudDurationPolicy.catalogDuration(-1.0, 0.0))
        assertFalse(CloudDurationPolicy.valid(86_400_000L))
        assertTrue(CloudDurationPolicy.valid(60_000L))
    }
    @Test fun cacheInvalidatesWhenCloudObjectChangesAndBacksOffFailures() {
        val fingerprint = CloudDurationPolicy.fingerprint("2026-01-01", 100, 40_000)
        val good = CloudDurationPolicy.decode("$fingerprint|140000|1000", fingerprint)!!
        assertEquals(140000L, good.duration)
        assertFalse(CloudDurationPolicy.shouldProbe(good, 10000))
        assertNull(CloudDurationPolicy.decode("$fingerprint|140000|1000",
            CloudDurationPolicy.fingerprint("2026-01-02", 100, 40_000)))
        assertNull(CloudDurationPolicy.decode("$fingerprint|140000|1000",
            CloudDurationPolicy.fingerprint("2026-01-01", 100, 40001)))
        val failure = CloudDurationPolicy.decode("$fingerprint|0|1000", fingerprint)!!
        assertFalse(CloudDurationPolicy.shouldProbe(failure, 10000))
        assertTrue(CloudDurationPolicy.shouldProbe(failure, 1000 + CloudDurationPolicy.FAILURE_RETRY_MS))
    }
    @Test fun exactFileNameAndSizeMatchNotTitleAlone() {
        assertEquals(CloudDurationPolicy.fileKey("Song.ogg", 12300), CloudDurationPolicy.fileKey("SONG.ogg", 12300))
        assertNotEquals(CloudDurationPolicy.fileKey("Song.ogg", 12300), CloudDurationPolicy.fileKey("Song.ogg", 12301))
        assertNotEquals(CloudDurationPolicy.fileKey("Song.ogg", 12300), CloudDurationPolicy.fileKey("Song.mp3", 12300))
        assertNull(CloudDurationPolicy.fileKey("Song.ogg", 0))
    }
    @Test fun metadataRangesAreAlignedAndBoundedAtObjectEnd() {
        val first = CloudDurationPolicy.range(1, 100_000)!!
        assertEquals(0L, first.start)
        assertEquals(32768, first.length)
        assertEquals(32767L, first.end)
        val last = CloudDurationPolicy.range(99_999, 100_000)!!
        assertEquals(98304L, last.start)
        assertEquals(1696, last.length)
        assertEquals(99999L, last.end)
        assertNull(CloudDurationPolicy.range(-1, 100_000))
        assertNull(CloudDurationPolicy.range(100_000, 100_000))
        assertEquals(16L, CloudDurationPolicy.MAX_PROBE_BYTES / CloudDurationPolicy.CHUNK_BYTES)
    }
}
