"""Speech queue for the voice node — the same rules as the web client
(packages/client/src/features/voice/tts-queue.ts).

Whole replies play one after another, never cut off for another. A reply
(utterance) arrives as one clip or as streamed chunks; its chunks play in
order and the queue waits for late chunks instead of jumping ahead. A short
cue sounds between back-to-back replies. An acknowledgement goes ahead of
replies still waiting, but never interrupts the one playing.

While push-to-talk is held (hold() .. release()), nothing starts, so speech
never plays into the microphone. The player stops a clip that is playing when
the hold begins; that clip plays again, whole, after the release.

stop() ends speech now: it cuts the clip that plays (through `interrupt`),
drops every queued reply, and marks them finished, so their late chunks stay
silent. While muted (set_muted(True)), new speech is dropped, not queued: on
unmute nothing from the muted time plays, not even the rest of a reply.

Playback is injected (async play(clip), async cue()), so tests run without
audio hardware.
"""

from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Awaitable, Callable


@dataclass
class _Utterance:
    id: str
    priority: bool
    clips: list[bytes] = field(default_factory=list)
    done: bool = False
    wake: asyncio.Event = field(default_factory=asyncio.Event)


class SpeechQueue:
    def __init__(
        self,
        play: Callable[[bytes], Awaitable[None]],
        cue: Callable[[], Awaitable[None]],
        stall_s: float = 20.0,
        cue_within_s: float = 3.0,
        clock: Callable[[], float] = time.monotonic,
        interrupt: Callable[[], None] = lambda: None,
    ):
        self._play = play
        # Cuts the clip that plays now (stop and mute).
        self._interrupt = interrupt
        # Counts stops: a clip that a stop cut must not play again or count as played.
        self._stops = 0
        self._muted = False
        self._cue = cue
        self._stall_s = stall_s
        self._cue_within_s = cue_within_s
        self._clock = clock
        self._queue: list[_Utterance] = []
        self._current: _Utterance | None = None
        # Replies already played or given up on: a late chunk must not restart one.
        self._finished: OrderedDict[str, None] = OrderedDict()
        self._worker: asyncio.Task | None = None
        # When speech last finished playing: a reply starting soon after gets the cue.
        self._last_ended = float("-inf")
        # Set while speech may play; cleared while push-to-talk is held.
        self._open = asyncio.Event()
        self._open.set()
        # Counts holds, so a clip can tell that one began while it played.
        self._holds = 0

    def hold(self) -> None:
        self._holds += 1
        self._open.clear()

    def release(self) -> None:
        self._open.set()

    def held(self) -> bool:
        return not self._open.is_set()

    def stop(self) -> None:
        """Cut the clip that plays and drop every queued reply, with its late chunks."""
        self._stops += 1
        for u in [self._current, *self._queue]:
            if u is None:
                continue
            u.clips.clear()
            self._finish(u)
            u.wake.set()
        self._queue.clear()
        self._current = None
        self._last_ended = float("-inf")
        self._interrupt()

    def set_muted(self, muted: bool) -> None:
        """Mute: stop now and drop new speech until unmuted. Unmute plays no backlog."""
        self._muted = muted
        if muted:
            self.stop()

    def muted(self) -> bool:
        return self._muted

    def enqueue(self, utterance: str, clip: bytes, last: bool, priority: bool = False) -> None:
        if utterance in self._finished:
            return
        if self._muted:
            # Dropped whole: the rest of this reply stays silent after unmute too.
            self._finished[utterance] = None
            self._trim_finished()
            return
        u = self._find(utterance)
        if u is None:
            u = _Utterance(id=utterance, priority=priority)
            # Priority goes ahead of replies still waiting, after earlier priority ones.
            at = next((i for i, q in enumerate(self._queue) if not q.priority), len(self._queue)) if priority else len(self._queue)
            self._queue.insert(at, u)
        if u.done:
            return
        u.clips.append(clip)
        if last:
            u.done = True
        u.wake.set()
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

    async def _next_clip(self, u: _Utterance) -> bytes | None:
        while not u.clips:
            if u.done:
                return None
            u.wake.clear()
            try:
                await asyncio.wait_for(u.wake.wait(), self._stall_s)
            except asyncio.TimeoutError:
                return None  # stalled: give up on the rest of this reply
        return u.clips.pop(0)

    async def _run(self) -> None:
        while self._queue:
            u = self._queue.pop(0)
            self._current = u
            stops = self._stops
            started = False
            while (clip := await self._next_clip(u)) is not None:
                await self._open.wait()
                if self._stops != stops:
                    break  # stopped while held: drop the clip
                if not started:
                    started = True
                    if self._clock() - self._last_ended < self._cue_within_s:
                        await self._cue()
                        await self._open.wait()
                        if self._stops != stops:
                            break
                holds = self._holds
                await self._play(clip)
                if self._stops != stops:
                    break  # cut by stop: neither played again nor counted as played
                self._last_ended = self._clock()
                if self._holds != holds:
                    u.clips.insert(0, clip)  # cut by push-to-talk: play it again after the release
            if self._stops == stops:
                self._finish(u)
                self._current = None
