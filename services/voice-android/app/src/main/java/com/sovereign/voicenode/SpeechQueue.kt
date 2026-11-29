package com.sovereign.voicenode

/**
 * Speech queue — the same playback order as the web client (tts-queue.ts) and the voice
 * node (tts_queue.py).
 *
 * Whole replies play one after another, never cut off for another. A reply (utterance)
 * arrives as one clip or as streamed chunks; its chunks play in order and the queue waits
 * for late chunks instead of jumping ahead, giving up [stallMs] after the audio ran out.
 * A short cue sounds between back-to-back replies. A priority utterance (an
 * acknowledgement) goes ahead of replies still waiting, but never interrupts the one
 * playing.
 *
 * No gaps: each chunk goes to the [player] as soon as it is here, while the one before
 * still plays. The next reply follows once everything before it is written to the output
 * (until then an acknowledgement can still go ahead of it).
 *
 * Every received clip that has an index gets exactly one [report]: [ENDED] when its last
 * frame has played, [STOPPED] when stop or mute cut or dropped it, or it could not play
 * (not decodable, output failed, or it arrived for a reply already over).
 *
 * [stop] ends speech now: it cuts the player, drops every queued reply and marks them
 * finished, so their late chunks stay silent. While muted ([setMuted]) new speech is
 * dropped, not queued: on unmute nothing from the muted time plays.
 *
 * [onPlaying] runs when speech starts and [onIdle] when it is over. [report], [onPlaying]
 * and [onIdle] run under the queue's lock, so they must not block or call back in; so
 * idle can never land after a new reply has started.
 */
class SpeechQueue(
    private val player: ClipPlayer,
    private val cue: ByteArray,
    private val report: (utterance: String, index: Int, outcome: String) -> Unit,
    private val onPlaying: () -> Unit = {},
    private val onIdle: () -> Unit = {},
    private val stallMs: Long = 20_000,
    private val cueWithinMs: Long = 3_000,
    private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private class Clip(val index: Int?, val wav: ByteArray)

    private class Utterance(val id: String, val priority: Boolean) {
        val clips = ArrayDeque<Clip>() // received, not with the player yet
        var done = false
        var started = false // its first clip is with the player
        var deadline: Long? = null // end of the wait for a late chunk; null: not waiting
    }

    /** A clip with the player. */
    private class Playing {
        var written = false
        var cut = false // by a stop; the player has yet to say how far it got
    }

    private val lock = Object()
    private val queue = ArrayList<Utterance>()
    private var current: Utterance? = null

    // Replies already played, stopped or given up on: a late chunk must not restart one.
    private val finished = LinkedHashSet<String>()
    private val playing = ArrayList<Playing>()
    private var worker: Thread? = null
    private var muted = false

    // When speech last finished playing: a reply starting soon after gets the cue.
    private var lastEnded = NEVER

    /** Take one received clip. [clip] null: it cannot play. [index] null: it gets no report. */
    fun enqueue(utterance: String, clip: ByteArray?, last: Boolean, priority: Boolean = false, index: Int? = null) {
        synchronized(lock) {
            if (utterance in finished) return tell(utterance, index, STOPPED)
            if (muted) {
                // Dropped whole: the rest of this reply stays silent after unmute too.
                finish(utterance)
                return tell(utterance, index, STOPPED)
            }
            val u = find(utterance) ?: Utterance(utterance, priority).also { new ->
                // Priority goes ahead of replies still waiting, after earlier priority ones.
                val at = if (priority) queue.indexOfFirst { !it.priority } else -1
                if (at >= 0) queue.add(at, new) else queue.add(new)
            }
            if (u.done) return tell(utterance, index, STOPPED)
            if (last) u.done = true
            if (clip == null) tell(utterance, index, STOPPED) else u.clips.addLast(Clip(index, clip))
            u.deadline = null
            lock.notifyAll()
            if (worker == null) {
                onPlaying()
                worker = Thread(::run, "tts-queue").apply {
                    isDaemon = true
                    start()
                }
            }
        }
    }

    /** Cut what plays and drop every queued reply, with its late chunks. */
    fun stop() {
        synchronized(lock) {
            for (u in listOfNotNull(current) + queue) {
                u.clips.forEach { tell(u.id, it.index, STOPPED) }
                u.clips.clear()
                finish(u.id)
            }
            queue.clear()
            current = null
            lastEnded = NEVER
            playing.forEach { it.cut = true }
            player.cut() // clips with the player report when it confirms the cut
            lock.notifyAll()
        }
    }

    /**
     * Mute: stop now and drop new speech until unmuted. Unmute plays no backlog. The same
     * state again changes nothing: the server sends it on every connection.
     */
    fun setMuted(muted: Boolean) {
        synchronized(lock) {
            if (muted == this.muted) return
            this.muted = muted
            if (muted) stop()
        }
    }

    /** Wait until everything queued has played (tests). */
    fun awaitIdle() {
        synchronized(lock) { worker }?.join()
    }

    private fun run() {
        synchronized(lock) {
            while (true) {
                val waitMs = advance()
                if (queue.isEmpty() && current == null && playing.isEmpty()) break
                lock.wait(waitMs)
            }
            worker = null
            onIdle()
        }
    }

    /** Hand the player all that may go now. Returns how long to wait for news; 0: until some comes. */
    private fun advance(): Long {
        if (playing.any { it.cut }) return 0
        while (true) {
            var u = current
            if (u == null) {
                // Pick the next reply late, so that an acknowledgement can still go first.
                if (queue.isEmpty() || playing.any { !it.written }) return 0
                u = queue.removeAt(0)
                current = u
            }
            while (u.clips.isNotEmpty()) handOver(u, u.clips.removeFirst())
            if (!u.done) {
                if (playing.isNotEmpty()) {
                    u.deadline = null
                    return 0 // nothing is late while audio still plays
                }
                val now = clock()
                val deadline = u.deadline ?: (now + stallMs).also { u.deadline = it }
                if (now < deadline) return deadline - now
            }
            finish(u.id) // complete, or stalled: give up on the rest of it
            current = null
        }
    }

    private fun handOver(u: Utterance, clip: Clip) {
        if (!u.started) {
            u.started = true
            val quiet = if (playing.isEmpty()) clock() - lastEnded else 0
            // Nobody waits for the cue or hears of it.
            if (quiet < cueWithinMs) player.play(cue, onWritten = {}, onHeard = {})
        }
        val sound = Playing()
        playing.add(sound)
        player.play(
            clip.wav,
            onWritten = {
                synchronized(lock) {
                    sound.written = true
                    lock.notifyAll()
                }
            },
            onHeard = { heard ->
                synchronized(lock) {
                    if (playing.remove(sound)) {
                        if (heard && !sound.cut) lastEnded = clock()
                        tell(u.id, clip.index, if (heard) ENDED else STOPPED)
                        lock.notifyAll()
                    }
                }
            },
        )
    }

    private fun find(utterance: String): Utterance? =
        current?.takeIf { it.id == utterance } ?: queue.firstOrNull { it.id == utterance }

    private fun finish(utterance: String) {
        finished.add(utterance)
        while (finished.size > 200) finished.remove(finished.first())
    }

    private fun tell(utterance: String, index: Int?, outcome: String) {
        if (index != null) report(utterance, index, outcome)
    }

    companion object {
        const val ENDED = "ended"
        const val STOPPED = "stopped"
        private const val NEVER = Long.MIN_VALUE / 2
    }
}
