"""Speech queue for the voice node — the same rules as the web client
(packages/client/src/features/voice/tts-queue.ts).

Whole replies play one after another, never cut off for another. A reply
(utterance) arrives as one clip or as streamed chunks; its chunks play in
order and the queue waits for late chunks instead of jumping ahead. A short
cue sounds between back-to-back replies. An acknowledgement goes ahead of
replies still waiting, but never interrupts the one playing.

No gaps: each chunk goes to the player as soon as it is here, while the one
before still plays. The next reply follows once everything before it is written
to the output (until then an acknowledgement can still go ahead of it).

Every received clip that has an index gets exactly one report:

- "ended": its last frame has left the device;
- "stopped": stop or mute cut or dropped it, or it could not play (not
  decodable, output failed, or it arrived for a reply already over).

While push-to-talk is held (hold() .. release()), nothing starts, so speech
never plays into the microphone, and the player cuts what has not been heard.
Those clips play again, whole and in order, after the release; they report
then, not at the cut.

stop() ends speech now: it cuts the player, drops every queued reply, and
marks them finished, so their late chunks stay silent. While muted
(set_muted(True)), new speech is dropped, not queued: on unmute nothing from
the muted time plays, not even the rest of a reply.

The player is injected (play(clip) -> audio_out.Sound, cut()), so tests run
without audio hardware.
"""

from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from audio_out import CUT, HEARD, Sound

ENDED = "ended"
STOPPED = "stopped"


class Player(Protocol):
    def play(self, clip: Any) -> Sound:
        """Queue a clip behind everything given before."""

    def cut(self) -> None:
        """Stop now; every clip not heard yet ends as CUT."""


@dataclass
class _Utterance:
    id: str
    priority: bool
    # Received, not handed to the player yet: (index, clip).
    clips: list[tuple[int | None, Any]] = field(default_factory=list)
    done: bool = False
    started: bool = False  # its first clip is with the player
    # When the wait for a late chunk ends (loop time); None while the wait has not begun.
    deadline: float | None = None


@dataclass
class _Playing:
    """A clip handed to the player."""

    utterance: _Utterance
    index: int | None
    clip: Any
    sound: Sound
    opener: bool  # the clip that started its reply: a replay of it may need the cue again
    holds: int  # the hold and stop counts when it was handed over
    stops: int


class SpeechQueue:
    def __init__(
        self,
        player: Player,
        cue: Any,
        report: Callable[[str, int, str], None] = lambda utterance, index, outcome: None,
        stall_s: float = 20.0,
        cue_within_s: float = 3.0,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._player = player
        self._cue = cue
        self._report = report
        self._stall_s = stall_s
        self._cue_within_s = cue_within_s
        self._clock = clock
        self._muted = False
        self._queue: list[_Utterance] = []
        self._current: _Utterance | None = None
        # Replies already played or given up on: a late chunk must not restart one.
        self._finished: OrderedDict[str, None] = OrderedDict()
        self._playing: list[_Playing] = []  # with the player, oldest first
        self._replay: list[_Playing] = []  # cut by a hold: to play again, oldest first
        self._worker: asyncio.Task | None = None
        self._wake = asyncio.Event()
        # When speech last finished playing: a reply starting soon after gets the cue.
        self._last_ended = float("-inf")
        self._held = False
        # Count holds and stops, so a clip can tell that one began after it went out.
        self._holds = 0
        self._stops = 0

    def hold(self) -> None:
        self._holds += 1
        self._held = True
        if self._current is not None:
            self._current.deadline = None
        self._player.cut()
        self._wake.set()

    def release(self) -> None:
        self._held = False
        self._wake.set()

    def held(self) -> bool:
        return self._held

    def stop(self) -> None:
        """Cut what plays and drop every queued reply, with its late chunks."""
        self._stops += 1
        # Clips with the player report once it confirms the cut (or that they were heard first).
        replay, self._replay = self._replay, []
        for p in replay:
            self._tell(p.utterance.id, p.index, STOPPED)
        for u in [self._current, *self._queue]:
            if u is None:
                continue
            for index, _ in u.clips:
                self._tell(u.id, index, STOPPED)
            u.clips.clear()
            self._finish(u)
        self._queue.clear()
        self._current = None
        self._last_ended = float("-inf")
        self._player.cut()
        self._wake.set()

    def set_muted(self, muted: bool) -> None:
        """Mute: stop now and drop new speech until unmuted. Unmute plays no backlog."""
        self._muted = muted
        if muted:
            self.stop()

    def muted(self) -> bool:
        return self._muted

    def enqueue(
        self,
        utterance: str,
        clip: Any,
        last: bool,
        priority: bool = False,
        index: int | None = None,
    ) -> None:
        """Take one received clip. clip None: it cannot play. index None: it gets no report."""
        if utterance in self._finished:
            self._tell(utterance, index, STOPPED)
            return
        if self._muted:
            # Dropped whole: the rest of this reply stays silent after unmute too.
            self._finished[utterance] = None
            self._trim_finished()
            self._tell(utterance, index, STOPPED)
            return
        u = self._find(utterance)
        if u is None:
            u = _Utterance(id=utterance, priority=priority)
            # Priority goes ahead of replies still waiting, after earlier priority ones.
            at = next((i for i, q in enumerate(self._queue) if not q.priority), len(self._queue)) if priority else len(self._queue)
            self._queue.insert(at, u)
        if u.done:
            self._tell(utterance, index, STOPPED)
            return
        if last:
            u.done = True
        if clip is None:
            self._tell(utterance, index, STOPPED)
        else:
            u.clips.append((index, clip))
        u.deadline = None
        self._wake.set()
        if self._worker is None or self._worker.done():
            self._worker = asyncio.get_running_loop().create_task(self._run())

    def active(self) -> bool:
        return self._worker is not None and not self._worker.done()

    async def drain(self) -> None:
        """Wait until everything queued has played (tests)."""
        while self.active():
            await self._worker

    def _find(self, utterance: str) -> _Utterance | None:
        if self._current is not None and self._current.id == utterance:
            return self._current
        return next((u for u in self._queue if u.id == utterance), None)

    def _finish(self, u: _Utterance) -> None:
        u.done = True
        self._finished[u.id] = None
        self._trim_finished()

    def _trim_finished(self) -> None:
        while len(self._finished) > 200:
            self._finished.popitem(last=False)

    def _tell(self, utterance: str, index: int | None, outcome: str) -> None:
        if index is not None:
            self._report(utterance, index, outcome)

    async def _run(self) -> None:
        while True:
            self._wake.clear()
            self._settle()
            deadline = self._advance()
            if not (self._queue or self._current or self._playing or self._replay):
                return
            wait = None if deadline is None else max(0.0, deadline - asyncio.get_running_loop().time())
            try:
                await asyncio.wait_for(self._wake.wait(), wait)
            except asyncio.TimeoutError:
                pass

    def _settle(self) -> None:
        """Handle the clips the player is through with, oldest first."""
        while self._playing and self._playing[0].sound.heard.done():
            p = self._playing.pop(0)
            outcome = p.sound.heard.result()
            stopped = p.stops != self._stops
            if outcome == HEARD:
                if not stopped:
                    self._last_ended = self._clock()
                self._tell(p.utterance.id, p.index, ENDED)
            elif outcome == CUT and not stopped:
                # Only a hold cuts without a stop, even if hold() has yet to run: replay.
                if p.opener:
                    p.utterance.started = False
                self._replay.append(p)
            else:
                self._tell(p.utterance.id, p.index, STOPPED)

    def _advance(self) -> float | None:
        """Hand the player all that may go now. Returns when a wait for a late chunk ends."""
        if self._held:
            return None
        # A hold or stop cut these and the player has yet to say how far they got.
        if any(p.holds != self._holds or p.stops != self._stops for p in self._playing):
            return None
        if self._replay:
            if self._playing:
                return None
            replay, self._replay = self._replay, []
            for p in replay:
                self._hand_over(p.utterance, p.index, p.clip)
        while True:
            u = self._current
            if u is None:
                # Pick the next reply late, so that an acknowledgement can still go first.
                if not self._queue or not all(p.sound.written.done() for p in self._playing):
                    return None
                u = self._current = self._queue.pop(0)
            while u.clips:
                self._hand_over(u, *u.clips.pop(0))
            if not u.done:
                if self._playing:
                    u.deadline = None
                    return None  # nothing is late while audio still plays
                now = asyncio.get_running_loop().time()
                if u.deadline is None:
                    u.deadline = now + self._stall_s
                if now < u.deadline:
                    return u.deadline
            self._finish(u)  # complete, or stalled: give up on the rest of it
            self._current = None

    def _hand_over(self, u: _Utterance, index: int | None, clip: Any) -> None:
        opener = not u.started
        if opener:
            u.started = True
            quiet = 0.0 if self._playing else self._clock() - self._last_ended
            if quiet < self._cue_within_s:
                self._player.play(self._cue)  # nobody waits for the cue or hears of it
        sound = self._player.play(clip)
        sound.written.add_done_callback(lambda _: self._wake.set())
        sound.heard.add_done_callback(lambda _: self._wake.set())
        self._playing.append(_Playing(u, index, clip, sound, opener, self._holds, self._stops))
