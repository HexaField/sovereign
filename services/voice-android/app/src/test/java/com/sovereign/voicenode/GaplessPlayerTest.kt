package com.sovereign.voicenode

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val RATE = 8_000

/** A RIFF WAV with the given chunks, in order. */
private fun riff(vararg chunks: Pair<String, ByteArray>): ByteArray {
    fun ByteArrayOutputStream.le(value: Int, bytes: Int) = repeat(bytes) { write(value shr (8 * it) and 0xFF) }
    val body = ByteArrayOutputStream()
    for ((id, data) in chunks) {
        body.write(id.toByteArray())
        body.le(data.size, 4)
        body.write(data)
        if (data.size % 2 == 1) body.write(0)
    }
    return ByteArrayOutputStream().apply {
        write("RIFF".toByteArray())
        le(4 + body.size(), 4)
        write("WAVE".toByteArray())
        write(body.toByteArray())
    }.toByteArray()
}

private fun fmt(rate: Int, channels: Int, bits: Int, tag: Int = 1): ByteArray {
    val out = ByteArrayOutputStream()
    fun le(value: Int, bytes: Int) = repeat(bytes) { out.write(value shr (8 * it) and 0xFF) }
    le(tag, 2)
    le(channels, 2)
    le(rate, 4)
    le(rate * channels * bits / 8, 4)
    le(channels * bits / 8, 2)
    le(bits, 2)
    return out.toByteArray()
}

/** A mono 16-bit WAV whose every byte is [marker], so a test can tell clips apart. */
private fun wav(marker: Char, ms: Int, rate: Int = RATE): ByteArray =
    riff("fmt " to fmt(rate, 1, 16), "data" to ByteArray(rate * ms / 1000 * 2) { marker.code.toByte() })

/**
 * An output stand-in that plays in real time. Like an AudioTrack in streaming mode it
 * takes only what fits its buffer, and starts once [startFrames] are in it.
 */
private class FakeOutput(val format: PcmFormat, private val capacity: Int, private val startFrames: Int) : PcmOutput {
    private var written = 0L
    private var head = 0.0
    private var last = 0L
    private var started = false
    @Volatile var frozen = false
    @Volatile var failWrites = false
    @Volatile var released: Boolean? = null // the drain flag
    /** The first byte of every write, silence (0) included. */
    val writes: MutableList<Char> = Collections.synchronizedList(mutableListOf<Char>())

    private fun advance() {
        val now = System.nanoTime()
        if (started && !frozen) head = minOf(written.toDouble(), head + (now - last) / 1e9 * format.sampleRate)
        last = now
    }

    @Synchronized
    override fun write(data: ByteArray, offset: Int, length: Int): Int {
        check(released == null) { "write after release" }
        if (failWrites) return -6
        advance()
        val space = capacity - (written - head.toLong())
        val frames = minOf((length / format.frameBytes).toLong(), space)
        if (frames <= 0) return 0
        written += frames
        if (written >= startFrames) started = true
        writes.add(data[offset].toInt().toChar())
        return (frames * format.frameBytes).toInt()
    }

    @Synchronized
    override fun playedFrames(): Long {
        advance()
        return head.toLong()
    }

    @Synchronized
    override fun release(drain: Boolean) {
        released = drain
    }

    /** What was written, in order, each clip once per run of its writes; silence shows as a dot. */
    fun markers(silence: Boolean = false): String {
        val all = synchronized(writes) { writes.toList() }.filter { silence || it.code != 0 }
        return all.filterIndexed { i, c -> i == 0 || all[i - 1] != c }
            .joinToString("") { if (it.code == 0) "." else it.toString() }
    }
}

class GaplessPlayerTest {
    private val outputs = Collections.synchronizedList(mutableListOf<FakeOutput>())
    @Volatile private var failOpens = 0
    @Volatile private var startFrames = RATE / 10
    private val player = GaplessPlayer(
        openOutput = { format ->
            if (failOpens > 0) {
                failOpens--
                throw IllegalStateException("no output")
            }
            FakeOutput(format, capacity = RATE / 5, startFrames = startFrames).also { outputs.add(it) }
        },
        lingerMs = 300,
        stuckMs = 600,
    )

    @After
    fun closePlayer() = player.close()

    private inner class Clip(wav: ByteArray) {
        private val writtenLatch = CountDownLatch(1)
        private val heardLatch = CountDownLatch(1)
        val results: MutableList<Boolean> = Collections.synchronizedList(mutableListOf<Boolean>())
        @Volatile var writtenCalls = 0
        @Volatile var heardAt = 0L
        @Volatile var writtenAt = 0L

        init {
            player.play(
                wav,
                onWritten = {
                    writtenCalls++
                    writtenAt = System.nanoTime()
                    writtenLatch.countDown()
                },
                onHeard = {
                    heardAt = System.nanoTime()
                    results.add(it)
                    heardLatch.countDown()
                },
            )
        }

        fun written() = assertTrue("not written", writtenLatch.await(3, TimeUnit.SECONDS))

        fun result(): Boolean {
            assertTrue("no result", heardLatch.await(3, TimeUnit.SECONDS))
            return results.first()
        }
    }

    private fun millisSince(start: Long, end: Long = System.nanoTime()) = (end - start) / 1_000_000

    @Test
    fun consecutiveClipsShareOneOutputWithNothingBetweenThem() {
        val a = Clip(wav('a', 400))
        val b = Clip(wav('b', 100))
        assertTrue(b.result())
        assertTrue(a.result())
        assertEquals(1, outputs.size)
        assertTrue("b was written only after a had played", b.writtenAt < a.heardAt)
        assertEquals("ab", outputs[0].markers(silence = true))
    }

    @Test
    fun aClipThatArrivesWhileOneStillPlaysFollowsItWithoutSilence() {
        val a = Clip(wav('a', 400))
        a.written()
        Thread.sleep(50)
        assertTrue(a.results.isEmpty())
        val b = Clip(wav('b', 100))
        assertTrue(b.result())
        assertEquals("ab", outputs[0].markers(silence = true))
    }

    @Test
    fun heardComesWhenTheLastFrameHasPlayedNotWhenItWasWritten() {
        val start = System.nanoTime()
        val a = Clip(wav('a', 500))
        a.written()
        assertTrue(a.results.isEmpty())
        assertTrue(a.result())
        val heard = millisSince(start, a.heardAt)
        assertTrue("heard after ${heard}ms", heard in 495..700)
        assertTrue(millisSince(a.writtenAt, a.heardAt) >= 150)
        assertEquals(1, a.writtenCalls)
        assertEquals(listOf(true), a.results.toList())
    }

    @Test
    fun aClipTooShortToStartTheOutputIsPaddedAndHeard() {
        startFrames = RATE / 5 // the whole buffer
        val a = Clip(wav('a', 40))
        assertTrue(a.result())
        assertEquals("a.", outputs[0].markers(silence = true))
    }

    @Test
    fun cutStopsTheOutputFastAndFailsWhatWasNotHeard() {
        val a = Clip(wav('a', 50))
        val b = Clip(wav('b', 2_000))
        val c = Clip(wav('c', 100))
        assertTrue(a.result())
        val start = System.nanoTime()
        player.cut()
        assertEquals(false, b.result())
        assertEquals(false, c.result())
        assertTrue("cut took ${millisSince(start)}ms", millisSince(start) < 150)
        assertEquals(false, outputs[0].released)
        assertTrue('c' !in outputs[0].markers())
        assertEquals(listOf(true), a.results.toList())
        assertEquals(1, b.writtenCalls)
        assertTrue(Clip(wav('d', 100)).result()) // new speech plays
    }

    @Test
    fun cutAfterTheLastWriteDropsTheUnheardTail() {
        val a = Clip(wav('a', 150))
        a.written()
        player.cut()
        assertEquals(false, a.result())
        assertEquals(false, outputs[0].released)
    }

    @Test
    fun theOutputIsReleasedWhenIdleAndTheNextClipGetsANewOne() {
        assertTrue(Clip(wav('a', 100)).result())
        Thread.sleep(50)
        assertNull(outputs[0].released)
        Thread.sleep(500)
        assertEquals(true, outputs[0].released)
        assertTrue(Clip(wav('b', 100)).result())
        assertEquals(2, outputs.size)
    }

    @Test
    fun aNewFormatPlaysOutTheOldOutputFirst() {
        val a = Clip(wav('a', 150))
        val b = Clip(wav('b', 100, rate = 16_000))
        assertTrue(b.result())
        assertEquals(listOf(true), a.results.toList())
        assertEquals(listOf(RATE, 16_000), outputs.map { it.format.sampleRate })
        assertEquals(true, outputs[0].released)
    }

    @Test
    fun anOutputThatDoesNotOpenFailsThatClipOnly() {
        failOpens = 1
        assertEquals(false, Clip(wav('a', 100)).result())
        assertTrue(Clip(wav('b', 100)).result())
    }

    @Test
    fun aWriteErrorFailsTheClipAndTheNextOneGetsANewOutput() {
        val a = Clip(wav('a', 2_000))
        Thread.sleep(100)
        outputs[0].failWrites = true
        assertEquals(false, a.result())
        assertEquals(false, outputs[0].released)
        assertTrue(Clip(wav('b', 100)).result())
        assertEquals(2, outputs.size)
    }

    @Test
    fun anOutputThatStopsPlayingFailsItsClips() {
        val a = Clip(wav('a', 2_000))
        Thread.sleep(100)
        outputs[0].frozen = true
        assertEquals(false, a.result())
        assertEquals(false, outputs[0].released)
    }

    @Test
    fun whatIsNotAWavFails() {
        assertEquals(false, Clip("no wav here".toByteArray()).result())
        assertTrue(Clip(wav('b', 100)).result())
    }

    @Test
    fun closeFailsWhatIsLeftAndRefusesMore() {
        val a = Clip(wav('a', 2_000))
        Thread.sleep(100)
        player.close()
        assertEquals(false, a.result())
        assertEquals(false, outputs[0].released)
        assertEquals(false, Clip(wav('b', 100)).result())
    }

    @Test
    fun parsesTheFormatAndFindsTheDataBehindOtherChunks() {
        val file = riff(
            "fmt " to fmt(24_000, 2, 16),
            "LIST" to ByteArray(7) { 1 },
            "data" to ByteArray(40) { 2 },
        )
        val clip = parseWav(file)!!
        assertEquals(PcmFormat(24_000, 2, 16), clip.format)
        assertEquals(40, clip.length)
        assertEquals(2.toByte(), file[clip.offset])
    }

    @Test
    fun aTruncatedFileKeepsItsWholeFrames() {
        val file = wav('a', 100)
        assertEquals(100, parseWav(file.copyOf(44 + 101))!!.length)
    }

    @Test
    fun rejectsWhatItCannotPlay() {
        assertNull(parseWav(ByteArray(0)))
        assertNull(parseWav(wav('a', 10).copyOf(20)))
        assertNull(parseWav(riff("fmt " to fmt(24_000, 1, 32, tag = 3), "data" to ByteArray(8))))
        assertNull(parseWav(riff("data" to ByteArray(8))))
    }
}
