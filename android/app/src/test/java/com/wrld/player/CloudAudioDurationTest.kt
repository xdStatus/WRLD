package com.wrld.player

import org.junit.Assert.*
import org.junit.Test

/** Synthetic container headers only. The fixtures contain no recorded music. */
class CloudAudioDurationTest {
    private class Sparse(val size: Long) {
        val segments = mutableListOf<Pair<Long, ByteArray>>()
        val reads = mutableListOf<Pair<Long, Int>>()
        fun put(at: Long, data: ByteArray) { segments += at to data }
        fun read(at: Long, count: Int): ByteArray {
            reads += at to count
            val out = ByteArray(count)
            for ((offset, data) in segments) {
                val from = maxOf(at, offset)
                val to = minOf(at + count, offset + data.size)
                if (to > from) data.copyInto(out, (from - at).toInt(), (from - offset).toInt(), (to - offset).toInt())
            }
            return out
        }
        fun duration(name: String) = CloudAudioDuration.duration(name, size, ::read)
    }
    private fun ByteArray.tag(at: Int, value: String) {
        value.toByteArray(Charsets.US_ASCII).copyInto(this, at)
    }
    private fun ByteArray.be(at: Int, length: Int, value: Long) {
        for (i in 0 until length) this[at + i] = (value shr (8 * (length - i - 1))).toByte()
    }
    private fun ByteArray.le(at: Int, length: Int, value: Long) {
        for (i in 0 until length) this[at + i] = (value shr (8 * i)).toByte()
    }
    @Test fun mp3XingFrameCountSkipsLargeId3Artwork() {
        val audio = 1_048_586L
        val source = Sparse(6_000_000)
        val id3 = ByteArray(10).apply {
            tag(0, "ID3"); this[3] = 3
            val length = audio - 10
            for (i in 0..3) this[6 + i] = ((length shr (7 * (3 - i))) and 127).toByte()
        }
        source.put(0, id3)
        val frames = ByteArray(1600)
        for (at in listOf(0, 417, 834)) byteArrayOf(0xff.toByte(), 0xfb.toByte(), 0x90.toByte(), 0).copyInto(frames, at)
        frames.tag(36, "Xing")
        frames.be(40, 4, 1)
        frames.be(44, 4, 7000)
        source.put(audio, frames)
        assertEquals(182857L, source.duration("track.mp3"))
        assertTrue(source.reads.any { it.first == audio })
        assertTrue(source.reads.sumOf { it.second } < 20_000)
    }
    @Test fun mp3InfoAndVbriUseDeclaredSampleCounts() {
        for (tag in listOf("Info", "VBRI")) {
            val source = Sparse(5_000_000)
            val h = ByteArray(1600)
            for (at in listOf(0,417,834)) byteArrayOf(0xff.toByte(),0xfb.toByte(),0x90.toByte(),0).copyInto(h,at)
            h.tag(36,tag)
            if (tag == "Info") { h.be(40,4,1); h.be(44,4,5000) }
            else h.be(50,4,5000)
            source.put(0,h)
            assertEquals(130612L,source.duration("song.mp3"))
        }
    }
    @Test fun flacUsesStreamInfoWithoutReadingPayload() {
        val source = Sparse(6_000_000)
        val h = ByteArray(42).apply {
            tag(0,"fLaC"); this[4] = 0x80.toByte(); be(5,3,34)
            be(18,8,(44100L shl 44) or (1L shl 41) or (15L shl 36) or (44100L * 180))
        }
        source.put(0,h)
        assertEquals(180000L,source.duration("song.flac"))
        assertTrue(source.reads.sumOf { it.second } < 100L)
    }
    private fun oggPage(serial: Long, granule: Long, flags: Int, payload: ByteArray): ByteArray =
        ByteArray(28+payload.size).apply {
            tag(0,"OggS");this[5]=flags.toByte();le(6,8,granule);le(14,4,serial)
            this[26]=1;this[27]=payload.size.toByte();payload.copyInto(this,28)
        }
    @Test fun oggOpusAndVorbisUseFinalGranule() {
        val opus = ByteArray(19).apply {tag(0,"OpusHead"); this[8]=1;this[9]=2;le(10,2,312)}
        val vorbis = ByteArray(30).apply {tag(0,"\u0001vorbis");le(12,4,44100)}
        for ((codec, rate, skip) in listOf(Triple(opus,48000L,312L),Triple(vorbis,44100L,0L))) {
            val source = Sparse(5_000_000)
            source.put(0,oggPage(77,0,2,codec))
            val ending = oggPage(77,rate*180+skip,4,ByteArray(0))
            source.put(source.size-ending.size,ending)
            assertEquals(180000L,source.duration("song.ogg"))
        }
    }
    @Test fun m4aSeeksPastLargeMediaAtom() {
        val moov = 5_000_000L
        val source=Sparse(moov+48)
        source.put(0,ByteArray(16).apply {be(0,4,16);tag(4,"ftyp")})
        source.put(16,ByteArray(8).apply {be(0,4,moov-16);tag(4,"mdat")})
        source.put(moov,ByteArray(48).apply {
            be(0,4,48);tag(4,"moov");be(8,4,40);tag(12,"mvhd")
            be(28,4,1000);be(32,4,180000)
        })
        assertEquals(180000L,source.duration("song.m4a"))
        assertTrue(source.reads.sumOf { it.second } < 200L)
    }
    @Test fun wavReadsPcmDataSizeAndByteRate() {
        val bytes=176400L*180
        val source=Sparse(44+bytes)
        source.put(0,ByteArray(44).apply {
            tag(0,"RIFF");le(4,4,source.size-8);tag(8,"WAVE");tag(12,"fmt ");le(16,4,16)
            le(20,2,1);le(22,2,2);le(24,4,44100);le(28,4,176400)
            le(32,2,4);le(34,2,16);tag(36,"data");le(40,4,bytes)
        })
        assertEquals(180000L,source.duration("song.wav"))
    }
    @Test fun constantBitrateRequiresAgreementAcrossFile() {
        val total=417L*8000
        val header=byteArrayOf(0xff.toByte(),0xfb.toByte(),0x90.toByte(),0)
        fun read(at:Long,count:Int,variable:Boolean):ByteArray=ByteArray(count).also { data ->
            for(i in data.indices) {
                val pos=at+i
                val off=(pos%417).toInt()
                if(off<4)data[i]=if(variable&&pos>total/2&&off==2)0xb0.toByte() else header[off]
            }
        }
        val duration=CloudAudioDuration.duration("song.mp3",total){at,count->read(at,count,false)}
        assertTrue(duration in 208_000L..209_000L)
        assertEquals(0L,CloudAudioDuration.duration("song.mp3",total){at,count->read(at,count,true)})
    }
    @Test fun unrecognizedOrTruncatedMetadataDoesNotInventDuration() {
        val source=Sparse(1000)
        assertEquals(0L,source.duration("unknown.mp3"))
        assertEquals(0L,source.duration("unknown.aac"))
    }
}
