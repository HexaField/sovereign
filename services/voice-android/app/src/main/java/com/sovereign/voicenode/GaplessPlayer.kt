package com.sovereign.voicenode

import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** What the speech queue plays through. */
interface ClipPlayer {
    /**
     * Play a WAV clip after the clips already given. Both callbacks come once each, on the
     * player's thread: [onWritten] when all of the clip is in the output (the next one can
     * follow it without a gap), then [onHeard] with true when its last frame has played,
     * or with false when it was cut or could not play.
     */
    fun play(wav: ByteArray, onWritten: () -> Unit, onHeard: (Boolean) -> Unit)

    /** Stop the sound now and drop every clip given so far that was not heard. */
    fun cut()
}

data class PcmFormat(val sampleRate: Int, val channels: Int, val bits: Int) {
    val frameBytes: Int get() = channels * bits / 8
}

/** One audio output (an AudioTrack in streaming mode). Used from one thread. */
interface PcmOutput {
    /** Take as much as fits now, without blocking: the bytes taken, 0 when full, below 0 on error. */
    fun write(data: ByteArray, offset: Int, length: Int): Int

    /** Frames that have played since the output opened. */
    fun playedFrames(): Long

    /** Close it. With [drain], play out what was written first; without, drop it. */
    fun release(drain: Boolean)
}

/** The audio of a WAV file: [length] bytes of [format] frames, from [offset]. */
class WavClip(val format: PcmFormat, val offset: Int, val length: Int)

/** Read an 8- or 16-bit, mono or stereo PCM WAV; null for anything else. */
fun parseWav(wav: ByteArray): WavClip? {
    fun le(at: Int, bytes: Int) = (0 until bytes).fold(0) { v, i -> v or ((wav[at + i].toInt() and 0xFF) shl (8 * i)) }
    fun tag(at: Int) = String(wav, at, 4, Charsets.ISO_8859_1)
    if (wav.size < 12 || tag(0) != "RIFF" || tag(8) != "WAVE") return null
    var format: PcmFormat? = null
    var at = 12
    while (at + 8 <= wav.size) {
        val size = le(at + 4, 4)
        val body = at + 8
        if (size < 0) return null
        when (tag(at)) {
            "fmt " -> {
                if (size < 16 || body + 16 > wav.size || le(body, 2) != 1) return null
                val channels = le(body + 2, 2)
                val sampleRate = le(body + 4, 4)
                val bits = le(body + 14, 2)
                if (sampleRate <= 0 || channels !in 1..2 || (bits != 8 && bits != 16)) return null
                format = PcmFormat(sampleRate, channels, bits)
            }
            "data" -> {
                val f = format ?: return null
                val length = minOf(size, wav.size - body)
                return WavClip(f, body, length - length % f.frameBytes)
            }
        }
        if (size > wav.size - body) return null
        at = body + size + size % 2
    }
    return null
}

/**
 * Plays clips back to back through one output, which stays open while speech plays: the
 * next clip's frames follow the current one's, with no open, close or wait between them.
 * One thread owns the output. The output is released after [lingerMs] without a clip, and
 * before a clip in another format (once what it holds has played).
 *
 * A clip counts as heard when the output's playback position passes its last frame. An
 * output that has not moved for [padAfterMs] gets silence: a streaming output does not
 * start before enough frames are in it. One that has not moved for [stuckMs] is given up.
 */
class GaplessPlayer(
    private val openOutput: (PcmFormat) -> PcmOutput,
    private val lingerMs: Long = 500,
    private val stuckMs: Long = 2_000,
    private val padAfterMs: Long = 200,
    private val log: (String, Throwable?) -> Unit = { _, _ -> },
) : ClipPlayer {
    private class Job(
        val wav: ByteArray,
        val onWritten: () -> Unit,
        val onHeard: (Boolean) -> Unit,
        val cuts: Int,
    ) {
        var written = false
    }

    /** A written clip waiting for the playback position to reach [endFrame]. */
    private class Mark(val endFrame: Long, val job: Job)

    /** The open output and how far it has got. */
    private class Stream(val output: PcmOutput, val format: PcmFormat) {
        var frames = 0L // written, silence included
        var head = 0L // played
        var movedAt = nowMs()
    }

    private val lock = Any()
    private val jobs = LinkedBlockingQueue<Any>() // Job, or WAKE
    @Volatile private var cuts = 0
    @Volatile private var closed = false

    // Owned by the player thread.
    private var stream: Stream? = null
    private val marks = ArrayDeque<Mark>()
    private var seenCuts = 0
    private var idleSince = 0L

    private val thread = Thread(::run, "tts-output").apply {
        isDaemon = true
        start()
    }

    override fun play(wav: ByteArray, onWritten: () -> Unit, onHeard: (Boolean) -> Unit) {
        synchronized(lock) {
            if (!closed) {
                jobs.add(Job(wav, onWritten, onHeard, cuts))
                return
            }
        }
        onWritten()
        onHeard(false)
    }

    override fun cut() {
        synchronized(lock) {
            cuts++
            jobs.add(WAKE)
        }
    }

    /** Cut what plays and end the thread. Later clips fail at once. */
    fun close() {
        synchronized(lock) {
            if (!closed) {
                closed = true
                cuts++
                jobs.add(WAKE)
            }
        }
        thread.join(2_000)
    }

    private fun run() {
        while (true) {
            val next = if (stream == null) jobs.take() else jobs.poll(POLL_MS, TimeUnit.MILLISECONDS)
            applyCut()
            if (next is Job) {
                perform(next)
                continue
            }
            if (closed && jobs.isEmpty()) break
            val s = stream ?: continue
            if (marks.isNotEmpty()) {
                tend(s)
            } else if (nowMs() - idleSince >= lingerMs) {
                release(drain = true)
            }
        }
        release(drain = false)
    }

    /** After a cut, drop the output and fail every written clip that was not heard. */
    private fun applyCut() {
        val now = cuts
        if (now == seenCuts) return
        seenCuts = now
        stream?.let { advance(it) } // what has played by now was heard
        abandon()
    }

    private fun perform(job: Job) {
        if (job.cuts != cuts) return finish(job, false)
        val clip = parseWav(job.wav) ?: return finish(job, false)
        val previous = stream
        if (previous != null && previous.format != clip.format) {
            // Play out the old format first.
            while (marks.isNotEmpty() && job.cuts == cuts) {
                tend(previous)
                Thread.sleep(POLL_MS)
            }
            applyCut()
            if (job.cuts != cuts) return finish(job, false)
            release(drain = true)
        }
        val s = stream ?: try {
            Stream(openOutput(clip.format), clip.format).also { stream = it }
        } catch (e: Exception) {
            log("Audio output did not open", e)
            return finish(job, false)
        }
        // An output with nothing left to play has been still for a while: count from now.
        if (marks.isEmpty()) s.movedAt = nowMs()
        val chunk = chunkBytes(s.format)
        var at = clip.offset
        val end = clip.offset + clip.length
        while (at < end) {
            applyCut()
            if (job.cuts != cuts) return finish(job, false)
            val taken = write(s, job.wav, at, minOf(chunk, end - at))
            if (taken < 0) return fail(job)
            at += taken
            if (!advance(s)) return fail(job)
            if (taken == 0) Thread.sleep(POLL_MS)
        }
        marks.addLast(Mark(s.frames, job))
        job.written = true
        job.onWritten()
        resolve(s)
    }

    /** Between writes: report what has played, and keep a still output going. */
    private fun tend(s: Stream) {
        if (!advance(s)) return abandon()
        if (marks.isNotEmpty() && nowMs() - s.movedAt >= padAfterMs) {
            val silence = ByteArray(chunkBytes(s.format))
            if (s.format.bits == 8) silence.fill(0x80.toByte()) // unsigned: the middle is silence
            if (write(s, silence, 0, silence.size) < 0) abandon()
        }
    }

    private fun write(s: Stream, data: ByteArray, offset: Int, length: Int): Int = try {
        val taken = s.output.write(data, offset, length)
        if (taken < 0) log("Audio write returned $taken", null) else s.frames += taken / s.format.frameBytes
        taken
    } catch (e: Exception) {
        log("Audio write failed", e)
        -1
    }

    /** Read the playback position and report what it passed. False: the output is stuck. */
    private fun advance(s: Stream): Boolean {
        val head = try {
            s.output.playedFrames()
        } catch (e: Exception) {
            log("Audio position unavailable", e)
            return false
        }
        if (head > s.head) {
            s.head = head
            s.movedAt = nowMs()
            resolve(s)
        }
        if (nowMs() - s.movedAt < stuckMs) return true
        log("Audio output stopped playing", null)
        return false
    }

    private fun resolve(s: Stream) {
        while (marks.isNotEmpty() && marks.first().endFrame <= s.head) {
            finish(marks.removeFirst().job, true)
        }
    }

    private fun finish(job: Job, heard: Boolean) {
        if (!job.written) {
            job.written = true
            job.onWritten()
        }
        idleSince = nowMs()
        job.onHeard(heard)
    }

    /** The output failed while [job] was being written. */
    private fun fail(job: Job) {
        abandon()
        finish(job, false)
    }

    /** Drop the output and what it had not played. */
    private fun abandon() {
        release(drain = false)
        while (marks.isNotEmpty()) finish(marks.removeFirst().job, false)
    }

    private fun release(drain: Boolean) {
        val s = stream ?: return
        stream = null
        try {
            s.output.release(drain)
        } catch (e: Exception) {
            log("Audio output did not close cleanly", e)
        }
    }

    private companion object {
        val WAKE = Any()
        const val CHUNK_MS = 20
        const val POLL_MS = 5L

        fun nowMs() = System.nanoTime() / 1_000_000

        fun chunkBytes(format: PcmFormat) = format.sampleRate * CHUNK_MS / 1000 * format.frameBytes
    }
}
