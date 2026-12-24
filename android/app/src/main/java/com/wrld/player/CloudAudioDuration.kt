package com.wrld.player

import java.util.Locale
import kotlin.math.roundToLong

/**
 * Read container duration metadata from a seekable, byte-budgeted source.
 * Most formats need only a header and sometimes a tail. No audio decoding.
 */
internal object CloudAudioDuration {
    private fun ByteArray.u(i: Int) = this[i].toInt() and 255
    private fun ByteArray.tag(i: Int, value: String) =
        i >= 0 && i + value.length <= size && value.indices.all { u(i + it) == value[it].code }
    private fun ByteArray.be(i: Int, n: Int): Long {
        var result = 0L
        for (j in 0 until n) result = (result shl 8) or u(i + j).toLong()
        return result
    }
    private fun ByteArray.le(i: Int, n: Int): Long {
        var result = 0L
        for (j in n - 1 downTo 0) result = (result shl 8) or u(i + j).toLong()
        return result
    }
    private fun milliseconds(samples: Long, rate: Long): Long {
        if (samples <= 0 || rate <= 0) return 0
        val duration = (samples.toDouble() * 1000.0 / rate).roundToLong()
        return if (CloudDurationPolicy.valid(duration)) duration else 0
    }
    private class Reader(val size: Long, val read: (Long, Int) -> ByteArray?) {
        fun get(at: Long, count: Int): ByteArray? {
            if (at < 0 || at >= size || count <= 0) return null
            return read(at, minOf(count.toLong(), size - at).toInt())
        }
        fun exact(at: Long, count: Int): ByteArray? = get(at, count)?.takeIf { it.size == count }
        fun id3Start(): Long {
            var offset = 0L
            repeat(3) {
                val h = exact(offset, 10) ?: return offset
                if (!h.tag(0, "ID3")) return offset
                if ((6..9).any { h.u(it) > 127 }) return offset
                val bytes = (h.u(6).toLong() shl 21) or (h.u(7).toLong() shl 14) or
                    (h.u(8).toLong() shl 7) or h.u(9).toLong()
                offset += 10 + bytes + if (h.u(3) == 4 && h.u(5) and 16 != 0) 10 else 0
                if (offset >= size) return size
            }
            return offset
        }
    }
    fun duration(name: String, bytes: Long, read: (Long, Int) -> ByteArray?): Long {
        if (bytes < 12) return 0
        val reader = Reader(bytes, read)
        val start = reader.id3Start()
        val header = reader.get(start, 12) ?: return 0
        val ext = name.substringAfterLast('.').lowercase(Locale.ROOT)
        return when {
            header.tag(0, "fLaC") -> flac(reader, start)
            header.tag(0, "OggS") -> ogg(reader, start)
            header.tag(0, "RIFF") && header.tag(8, "WAVE") -> wave(reader, start)
            header.tag(4, "ftyp") || ext in setOf("m4a", "mp4") -> mp4(reader, start)
            ext == "mp3" || (header.size > 1 && header.u(0) == 255 && header.u(1) and 224 == 224) -> mp3(reader, start)
            else -> 0
        }
    }

    private fun flac(r: Reader, start: Long): Long {
        val h = r.exact(start, 42) ?: return 0
        if (h.u(4) and 127 != 0 || h.be(5, 3) != 34L) return 0
        val rate = (h.be(18, 3) shr 4)
        val samples = ((h.u(21) and 15).toLong() shl 32) or h.be(22, 4)
        return milliseconds(samples, rate)
    }

    private fun ogg(r: Reader, start: Long): Long {
        val h = r.get(start, 1024) ?: return 0
        if (h.size < 28 || h.u(4) != 0) return 0
        val serial = h.le(14, 4)
        val packet = 27 + h.u(26)
        val opus = h.tag(packet, "OpusHead")
        val vorbis = h.tag(packet, "\u0001vorbis")
        val rate = when {
            opus && packet + 19 <= h.size -> 48000L
            vorbis && packet + 16 <= h.size -> h.le(packet + 12, 4)
            else -> return 0
        }
        val preSkip = if (opus) h.le(packet + 10, 2) else 0L
        val tailAt = maxOf(start, r.size - 65_536)
        val tail = r.get(tailAt, (r.size - tailAt).toInt()) ?: return 0
        var eos = -1L
        var lastSerial = -1L
        for (i in 0..tail.size - 27) {
            if (!tail.tag(i, "OggS") || tail.u(i + 4) != 0) continue
            val count = tail.u(i + 26)
            if (i + 27 + count > tail.size) continue
            var payload = 0
            for (j in 0 until count) payload += tail.u(i + 27 + j)
            if (i + 27 + count + payload > tail.size) continue
            if (tail.u(i + 5) and 4 != 0) {
                lastSerial = tail.le(i + 14, 4)
                eos = tail.le(i + 6, 8)
            }
        }
        // A chained stream needs a whole-stream index, not a guessed length.
        return if (lastSerial == serial && eos >= preSkip) milliseconds(eos - preSkip, rate) else 0
    }

    private fun wave(r: Reader, start: Long): Long {
        var at = start + 12
        var byteRate = 0L
        var dataBytes = 0L
        repeat(64) {
            val h = r.exact(at, 8) ?: return 0
            val length = h.le(4, 4)
            val payload = at + 8
            if (length > r.size - payload) return 0
            if (h.tag(0, "fmt ") && length >= 16) {
                val fmt = r.exact(payload, 16) ?: return 0
                if (fmt.le(0, 2) !in listOf(1L, 3L)) return 0
                byteRate = fmt.le(8, 4)
            } else if (h.tag(0, "data")) dataBytes = length
            if (byteRate > 0 && dataBytes > 0) return milliseconds(dataBytes, byteRate)
            at = payload + length + (length and 1)
        }
        return 0
    }

    private data class Box(val kind: String, val payload: Long, val end: Long)
    private fun box(r: Reader, at: Long, limit: Long): Box? {
        val h = r.exact(at, 8) ?: return null
        val len32 = h.be(0, 4)
        val header = if (len32 == 1L) 16 else 8
        val length = when (len32) {
            0L -> limit - at
            1L -> r.exact(at + 8, 8)?.be(0, 8) ?: return null
            else -> len32
        }
        if (length < header || length > limit - at) return null
        val kind = String(h, 4, 4, Charsets.US_ASCII)
        return Box(kind, at + header, at + length)
    }
    private fun mp4(r: Reader, start: Long): Long {
        var at = start
        repeat(128) {
            val top = box(r, at, r.size) ?: return 0
            if (top.kind == "moov") {
                var childAt = top.payload
                repeat(128) {
                    val child = box(r, childAt, top.end) ?: return 0
                    if (child.kind == "mvhd") {
                        val h = r.get(child.payload, minOf(32L, child.end - child.payload).toInt()) ?: return 0
                        val v = h.u(0)
                        return when {
                            v == 0 && h.size >= 20 -> milliseconds(h.be(16, 4), h.be(12, 4))
                            v == 1 && h.size >= 32 -> milliseconds(h.be(24, 8), h.be(20, 4))
                            else -> 0
                        }
                    }
                    childAt = child.end
                }
                return 0
            }
            at = top.end
        }
        return 0
    }

    private data class Frame(val version: Int, val rate: Int, val bitrate: Int,
                             val length: Int, val samples: Int, val side: Int, val crc: Int)
    private val rates1 = intArrayOf(0,32,40,48,56,64,80,96,112,128,160,192,224,256,320,0)
    private val rates2 = intArrayOf(0,8,16,24,32,40,48,56,64,80,96,112,128,144,160,0)
    private fun frame(b: ByteArray, i: Int): Frame? {
        if (i < 0 || i + 4 > b.size || b.u(i) != 255 || b.u(i + 1) and 224 != 224) return null
        val version = (b.u(i + 1) shr 3) and 3
        val layer = (b.u(i + 1) shr 1) and 3
        val index = b.u(i + 2) shr 4
        val frequency = (b.u(i + 2) shr 2) and 3
        if (version == 1 || layer != 1 || index == 0 || index == 15 || frequency == 3) return null
        val rate = intArrayOf(44100,48000,32000)[frequency] / if (version == 3) 1 else if (version == 2) 2 else 4
        val bitrate = (if (version == 3) rates1 else rates2)[index]
        val padding = (b.u(i + 2) shr 1) and 1
        val length = (if (version == 3) 144000 else 72000) * bitrate / rate + padding
        val mono = b.u(i + 3) shr 6 == 3
        val side = if (version == 3) { if (mono) 17 else 32 } else { if (mono) 9 else 17 }
        return Frame(version,rate,bitrate,length,if (version == 3) 1152 else 576,side,
            if (b.u(i + 1) and 1 == 0) 2 else 0)
    }
    private fun sameFormat(a: Frame, b: Frame) = a.version == b.version && a.rate == b.rate && a.samples == b.samples
    private fun findFrame(b: ByteArray, expected: Frame? = null, run: Int = 3): Pair<Int, Frame>? {
        for (i in 0..b.size - 4) {
            val first = frame(b, i) ?: continue
            if (expected != null && (!sameFormat(expected, first) || first.bitrate != expected.bitrate)) continue
            var pos = i
            var valid = true
            repeat(run) {
                val f = frame(b, pos)
                if (f == null || !sameFormat(first, f) || (expected != null && f.bitrate != expected.bitrate)) {
                    valid = false
                } else pos += f.length
            }
            if (valid) return i to first
        }
        return null
    }
    private fun consistentCbr(b: ByteArray, at: Int, expected: Frame): Boolean {
        var position = at
        var checked = 0
        while (position + 4 <= b.size) {
            val next = frame(b, position) ?: return false
            if (!sameFormat(expected, next) || next.bitrate != expected.bitrate) return false
            position += next.length
            checked++
        }
        return checked >= 8
    }
    private fun mp3(r: Reader, start: Long): Long {
        val head = r.get(start, 16_384) ?: return 0
        val (offset, first) = findFrame(head) ?: return 0
        val xing = offset + 4 + first.crc + first.side
        if (xing + 12 <= head.size && (head.tag(xing, "Xing") || head.tag(xing, "Info"))) {
            val flags = head.be(xing + 4, 4)
            if (flags and 1L != 0L) return milliseconds(head.be(xing + 8, 4) * first.samples, first.rate.toLong())
            // Explicit VBR metadata without a frame count is not a CBR file.
            if (head.tag(xing, "Xing")) return 0
        }
        val vbri = offset + 36
        if (vbri + 18 <= head.size && head.tag(vbri, "VBRI"))
            return milliseconds(head.be(vbri + 14, 4) * first.samples, first.rate.toLong())

        // Without a frame-count index, only use the standard CBR length
        // estimate if multiple distant frame runs agree on the bitrate.
        // Headerless VBR remains unknown rather than showing a fabricated time.
        if (!consistentCbr(head, offset, first)) return 0
        var end = r.size
        val tail = r.get(maxOf(start, end - 256), minOf(256L, end - start).toInt()) ?: return 0
        if (tail.size >= 128 && tail.tag(tail.size - 128, "TAG")) end -= 128L
        val footer = r.exact(end - 32, 32)
        if (footer != null && footer.tag(0, "APETAGEX")) {
            val tagBytes = footer.le(12, 4)
            if (tagBytes in 32L..(end - start)) end -= tagBytes
        }
        val audioStart = start + offset
        val length = end - audioStart
        if (length <= 0) return 0
        for (part in 1..5) {
            val at = audioStart + length * part / 6
            val sample = r.get(at, minOf(16_384L, end - at).toInt()) ?: return 0
            val found = findFrame(sample) ?: return 0
            if (!sameFormat(found.second, first) || !consistentCbr(sample, found.first, first)) return 0
        }
        val result = (length.toDouble() * 8.0 / first.bitrate).roundToLong()
        return if (CloudDurationPolicy.valid(result)) result else 0
    }
}
