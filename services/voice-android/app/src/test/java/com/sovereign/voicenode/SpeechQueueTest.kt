package com.sovereign.voicenode

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SpeechQueueTest {
    private val log = Collections.synchronizedList(mutableListOf<String>())
    private val reports = Collections.synchronizedList(mutableListOf<String>())

    /**
     * Stands in for the gapless player: records what the queue hands over, in order, and
     * answers on one thread of its own. With [auto] on, a clip is written and heard 20 ms
     * after the one before; clips named long* (and every clip with [auto] off) stay until
     * the test finishes or cuts them.
     */
    private inner class FakePlayer : ClipPlayer {
        @Volatile var auto = true
        private inner class Sound(val name: String, val onWritten: () -> Unit, val onHeard: (Boolean) -> Unit) {
            var over = false
        }
        private val sounds = Collections.synchronizedList(mutableListOf<Sound>())
        val thread = Executors.newSingleThreadExecutor()
        @Volatile var cuts = 0 // calls of cut(), also with nothing to cut

        override fun play(wav: ByteArray, onWritten: () -> Unit, onHeard: (Boolean) -> Unit) {
            val sound = Sound(String(wav), onWritten, onHeard)
            log.add(sound.name)
            sounds.add(sound)
            if (auto && !sound.name.startsWith("long")) thread.execute { Thread.sleep(20); end(sound, true) }
        }

        override fun cut() {
            cuts++
            val open = synchronized(sounds) { sounds.filter { !it.over } }
            if (open.isEmpty()) return
            log.add("cut")
            thread.execute { open.forEach { end(it, false) } }
        }

        fun write(name: String) = onThread { find(name).onWritten() }
        fun finish(name: String, heard: Boolean = true) = onThread { end(find(name), heard) }
        private fun find(name: String) = synchronized(sounds) { sounds.last { it.name == name } }

        private fun end(sound: Sound, heard: Boolean) {
            if (sound.over) return
            sound.over = true
            sound.onWritten()
            sound.onHeard(heard)
        }

        private fun onThread(action: () -> Unit) {
            thread.submit(action).get(2, TimeUnit.SECONDS)
        }
    }

    private val player = FakePlayer()

    @After
    fun endPlayerThread() {
        player.thread.shutdownNow()
    }

    private fun queue(
        stallMs: Long = 5_000,
        cueWithinMs: Long = 3_000,
        onIdle: () -> Unit = {},
        onPlaying: () -> Unit = {},
    ) = SpeechQueue(
        player = player,
        cue = "cue".toByteArray(),
        report = { utterance, index, outcome -> reports.add("$utterance$index $outcome") },
        onPlaying = onPlaying,
        onIdle = onIdle,
        stallMs = stallMs,
        cueWithinMs = cueWithinMs,
    )

    private fun SpeechQueue.add(u: String, index: Int, last: Boolean = false, priority: Boolean = false, clip: String = "$u$index") =
        enqueue(u, clip.toByteArray(), last, priority, index)

    /** Let the queue and the player threads get through what they have. */
    private fun settle(ms: Long = 100) = Thread.sleep(ms)

    private fun SpeechQueue.finishAll() {
        val waiter = Thread { awaitIdle() }.apply { start() }
        waiter.join(3_000)
        assertTrue("the queue did not become idle: $log $reports", !waiter.isAlive)
    }

    // --- order ---

    @Test
    fun interleavedRepliesPlayWholeOneAtATimeWithACue() {
        val q = queue()
        q.add("A", 0)
        q.add("B", 0)
        q.add("A", 1)
        q.add("B", 1, last = true)
        q.add("A", 2, last = true)
        q.finishAll()
        assertEquals(listOf("A0", "A1", "A2", "cue", "B0", "B1"), log.toList())
    }

    @Test
    fun waitsForALateChunkInsteadOfJumpingAhead() {
        val q = queue()
        q.add("A", 0)
        q.add("B", 0, last = true)
        settle(200)
        assertEquals(listOf("A0"), log.toList())
        q.add("A", 1, last = true)
        q.finishAll()
        assertEquals(listOf("A0", "A1", "cue", "B0"), log.toList())
    }

    @Test
    fun givesUpOnAStalledReplyAndReportsItsLateChunkStopped() {
        val q = queue(stallMs = 100)
        q.add("A", 0)
        q.add("B", 0, last = true)
        settle(400)
        q.add("A", 1, last = true)
        q.finishAll()
        assertEquals(listOf("A0", "B0"), log.filter { it != "cue" })
        assertEquals(listOf("A0 ended", "A1 stopped", "B0 ended"), reports.sorted())
    }

    @Test
    fun theStallWaitStartsOnlyWhenTheAudioHasEnded() {
        val q = queue(stallMs = 50)
        player.auto = false
        q.add("A", 0)
        settle(200) // A0 still plays: nothing is late yet
        q.add("A", 1, last = true)
        settle()
        assertEquals(listOf("A0", "A1"), log.toList())
        player.finish("A0")
        player.finish("A1")
        q.finishAll()
    }

    @Test
    fun ackGoesAheadOfWaitingRepliesWithoutInterrupting() {
        val q = queue()
        q.add("A", 0, last = true)
        settle(5) // A starts playing
        q.add("B", 0, last = true)
        q.add("ack", 0, last = true, priority = true)
        q.finishAll()
        assertEquals(listOf("A0", "cue", "ack0", "cue", "B0"), log.toList())
    }

    @Test
    fun idleNeverLandsAfterANewReplyStarts() {
        // A slow onIdle (a broadcast) overlaps a new reply arriving.
        val q = queue(cueWithinMs = 0, onIdle = { Thread.sleep(150); log.add("idle") })
        q.add("A", 0, last = true)
        settle(70) // A0 played, onIdle under way
        q.add("B", 0, last = true)
        settle(400)
        q.finishAll()
        assertEquals(listOf("A0", "idle", "B0", "idle"), log.toList())
    }

    @Test
    fun noCueAfterAQuietGap() {
        val q = queue(cueWithinMs = 100)
        q.add("A", 0, last = true)
        q.finishAll()
        Thread.sleep(200)
        q.add("B", 0, last = true)
        q.finishAll()
        assertEquals(listOf("A0", "B0"), log.toList())
    }

    // --- no gaps ---

    @Test
    fun theNextChunkGoesToThePlayerBeforeTheCurrentOneEnds() {
        val q = queue()
        player.auto = false
        q.add("A", 0)
        settle()
        q.add("A", 1) // arrives while A0 plays
        settle()
        q.add("A", 2, last = true)
        settle()
        assertEquals(listOf("A0", "A1", "A2"), log.toList())
        assertEquals(emptyList<String>(), reports.toList())
        listOf("A0", "A1", "A2").forEach { player.finish(it) }
        q.finishAll()
    }

    @Test
    fun theNextReplyFollowsOnceTheLastClipIsWrittenNotOnceItIsHeard() {
        val q = queue()
        player.auto = false
        q.add("A", 0, last = true)
        q.add("B", 0, last = true)
        settle()
        assertEquals(listOf("A0"), log.toList()) // still open to an acknowledgement
        player.write("A0")
        settle()
        assertEquals(listOf("A0", "cue", "B0"), log.toList())
        assertEquals(emptyList<String>(), reports.toList())
        listOf("A0", "cue", "B0").forEach { player.finish(it) }
        q.finishAll()
    }

    // --- reports ---

    @Test
    fun eachClipReportsEndedOnceWhenHeardNotWhenWritten() {
        val q = queue()
        player.auto = false
        q.add("A", 0)
        q.add("A", 1, last = true)
        settle()
        player.write("A0")
        player.write("A1")
        settle()
        assertEquals(emptyList<String>(), reports.toList())
        player.finish("A0")
        settle()
        assertEquals(listOf("A0 ended"), reports.toList())
        player.finish("A1")
        q.finishAll()
        assertEquals(listOf("A0 ended", "A1 ended"), reports.toList())
    }

    @Test
    fun theCueAndAClipWithoutAnIndexReportNothing() {
        val q = queue()
        q.enqueue("legacy", "L0".toByteArray(), true)
        q.add("B", 0, last = true)
        q.finishAll()
        assertEquals(listOf("B0 ended"), reports.toList())
    }

    @Test
    fun aClipThePlayerCouldNotPlayReportsStopped() {
        val q = queue()
        player.auto = false
        q.add("A", 0, last = true)
        settle()
        player.finish("A0", heard = false)
        q.finishAll()
        assertEquals(listOf("A0 stopped"), reports.toList())
    }

    @Test
    fun anUndecodableClipReportsStoppedAndStillEndsItsReply() {
        val q = queue(stallMs = 60_000)
        q.add("A", 0)
        q.enqueue("A", null, true, index = 1)
        q.add("B", 0, last = true)
        q.finishAll()
        assertEquals(listOf("A0", "cue", "B0"), log.toList())
        assertEquals(listOf("A0 ended", "A1 stopped", "B0 ended"), reports.sorted())
    }

    @Test
    fun aChunkAfterTheLastOneReportsStopped() {
        val q = queue()
        player.auto = false
        q.add("A", 0, last = true)
        q.add("A", 1)
        settle()
        player.finish("A0")
        q.finishAll()
        assertEquals(listOf("A1 stopped", "A0 ended"), reports.toList())
    }

    // --- stop and mute ---

    @Test
    fun stopCutsThePlayingClipAndReportsItAndTheDroppedOnesStopped() {
        val q = queue(cueWithinMs = 0)
        q.add("A", 0, clip = "long-A0")
        q.add("B", 0)
        q.add("B", 1, last = true)
        settle()
        assertEquals(listOf("long-A0"), log.toList())
        q.stop()
        q.finishAll()
        assertEquals(listOf("long-A0", "cut"), log.toList())
        assertEquals(listOf("A0 stopped", "B0 stopped", "B1 stopped"), reports.sorted())
    }

    @Test
    fun lateChunksOfStoppedRepliesReportStoppedAndNewSpeechPlays() {
        val q = queue(cueWithinMs = 0)
        q.add("A", 0, clip = "long-A0")
        q.add("B", 0)
        settle()
        q.stop()
        q.add("A", 1, last = true)
        q.add("B", 1, last = true)
        q.add("C", 0, last = true)
        q.finishAll()
        assertEquals(listOf("long-A0", "cut", "C0"), log.toList())
        assertEquals(
            listOf("A0 stopped", "A1 stopped", "B0 stopped", "B1 stopped", "C0 ended"),
            reports.sorted(),
        )
    }

    @Test
    fun aClipHeardJustBeforeAStopReportsEnded() {
        val q = queue()
        player.auto = false
        q.add("A", 0, last = true)
        settle()
        player.finish("A0")
        q.stop()
        q.finishAll()
        assertEquals(listOf("A0 ended"), reports.toList())
    }

    @Test
    fun muteCutsThePlayingClipAndDropsNewSpeechReportingStopped() {
        val busy = Collections.synchronizedList(mutableListOf<String>())
        val q = queue(cueWithinMs = 0, onPlaying = { busy.add("playing") }, onIdle = { busy.add("idle") })
        q.add("A", 0, clip = "long-A0")
        settle()
        q.setMuted(true)
        q.finishAll()
        q.add("A", 1, last = true)
        q.add("B", 0, last = true)
        q.finishAll()
        assertEquals(listOf("long-A0", "cut"), log.toList())
        assertEquals(listOf("A0 stopped", "A1 stopped", "B0 stopped"), reports.sorted())
        // Dropped speech never shows as playing.
        assertEquals(listOf("playing", "idle"), busy.toList())
    }

    @Test
    fun unmutePlaysNoBacklogAndNoRestOfAMutedReply() {
        val q = queue(cueWithinMs = 0)
        q.setMuted(true)
        q.add("A", 0)
        q.add("B", 0, last = true)
        q.setMuted(false)
        q.add("A", 1, last = true) // the rest of a reply that began while muted
        q.add("C", 0, last = true)
        q.finishAll()
        assertEquals(listOf("C0"), log.toList())
        assertEquals(listOf("A0 stopped", "A1 stopped", "B0 stopped", "C0 ended"), reports.sorted())
    }

    @Test
    fun theSameMuteStateAgainChangesNothing() {
        val q = queue(cueWithinMs = 0)
        player.auto = false
        q.add("A", 0, last = true)
        settle()
        q.setMuted(false) // as sent on every connection
        assertEquals(0, player.cuts)
        player.finish("A0")
        q.finishAll()
        q.setMuted(true)
        q.setMuted(true)
        assertEquals(1, player.cuts)
        q.add("B", 0, last = true)
        q.setMuted(false)
        q.add("C", 0, last = true)
        settle()
        player.finish("C0")
        q.finishAll()
        assertEquals(listOf("A0", "C0"), log.toList())
        assertEquals(listOf("A0 ended", "B0 stopped", "C0 ended"), reports.toList())
    }
}
