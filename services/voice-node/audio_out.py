"""Gapless speech output for the voice node.

One output stream stays open while speech plays, and clips go into it back to
back: the frames of the next clip follow the last frame of the one before, with
no stream open or close and no wait on the asyncio loop in between. One thread
of its own does all work on the stream (PortAudio streams are not safe to share
between threads), in writes of CHUNK_S, so a cut takes effect within one of them.

Each clip has two moments (Sound):

- written: all its frames are in the output buffer (or never will be);
- heard: its last frame has left the device (HEARD), or cut() or the silence
  gate stopped it first (CUT), or the device failed (FAILED).

A blocking write returns before the audio is heard, so "heard" is worked out
from what was written: the frames play at the sample rate from the first write
on, and the last one leaves the device the stream's output latency after that
(and never sooner than that latency after the last write returned). The result
is as exact as the latency the device reports.

The stream closes after linger_s without audio, so it does not hold the device
(or follow a stale default device) between conversations.

The volume (set_volume) scales the samples of each write just before it goes
out, so a change also reaches the clip that plays, from the next write on; what
the device already buffers keeps the old volume.
"""

from __future__ import annotations

import asyncio
import io
import logging
import queue
import threading
import time
import wave
from collections import deque
from dataclasses import dataclass
from typing import Callable, Protocol

import numpy as np

log = logging.getLogger("voice-node")

# Sound.heard results.
HEARD = "heard"
CUT = "cut"
FAILED = "failed"

# The length of one write: how long a cut can take to bite.
CHUNK_S = 0.04


@dataclass(frozen=True)
class Clip:
    """PCM frames and their format, ready to write to a stream."""

    rate: int
    channels: int
    width: int
    frames: bytes

    @property
    def bytes_per_s(self) -> int:
        return self.rate * self.channels * self.width

    @property
    def seconds(self) -> float:
        return len(self.frames) / self.bytes_per_s


def decode_wav(data: bytes) -> Clip:
    """The frames of a PCM WAV. Raises ValueError for anything else."""
    try:
        with wave.open(io.BytesIO(data), "rb") as wf:
            rate, channels, width = wf.getframerate(), wf.getnchannels(), wf.getsampwidth()
            frames = wf.readframes(wf.getnframes())
    except Exception as e:  # wave raises wave.Error, EOFError, struct.error and more
        raise ValueError(f"not a playable WAV: {e!r}") from e
    if rate <= 0 or channels <= 0 or width not in (1, 2, 3, 4):
        raise ValueError(f"not a playable WAV: {rate} Hz, {channels} channels, {width} bytes")
    # A truncated file can end inside a frame.
    return Clip(rate, channels, width, frames[: len(frames) - len(frames) % (channels * width)])


def scale(frames: bytes, width: int, gain: float) -> bytes:
    """PCM frames with every sample times `gain`, clipped to what `width` bytes hold.

    As in a WAV: 8-bit samples are unsigned, wider ones signed and little-endian.
    """
    if gain == 1:
        return frames
    sign = 0x80 if width == 1 else 0  # flips unsigned 8-bit to signed and back
    # Each sample in the high bytes of an int32, then shifted down to keep its sign.
    wide = np.zeros((len(frames) // width, 4), np.uint8)
    wide[:, 4 - width :] = np.frombuffer(frames, np.uint8).reshape(-1, width)
    wide[:, 3] ^= sign
    samples = wide.view("<i4")[:, 0] >> (32 - 8 * width)
    limit = 1 << (8 * width - 1)
    scaled = np.clip(np.rint(samples * gain), -limit, limit - 1).astype("<i4")
    out = scaled.view(np.uint8).reshape(-1, 4)[:, :width].copy()
    out[:, width - 1] ^= sign
    return out.tobytes()


@dataclass
class Sound:
    """A clip on its way out. Both futures belong to the loop that called play()."""

    written: asyncio.Future  # None, once no more of its frames will be written
    heard: asyncio.Future  # HEARD, CUT or FAILED


class Output(Protocol):
    """An open output stream."""

    def write(self, data: bytes) -> None:
        """Block until the device's buffer has taken `data`."""

    def latency(self) -> float:
        """Seconds between the end of a write to an empty buffer and the sound."""

    def close(self) -> None:
        """Play out what is buffered, then close."""

    def abort(self) -> None:
        """Close now and drop what is buffered."""


class PyAudioOutput:
    """A PyAudio output stream with a PyAudio instance of its own.

    A new instance per stream sees the current default device: PortAudio reads
    the device list once, when it starts.
    """

    def __init__(self, rate: int, channels: int, width: int):
        import pyaudio

        self._pa = pyaudio.PyAudio()
        try:
            self._stream = self._pa.open(
                format=self._pa.get_format_from_width(width),
                channels=channels,
                rate=rate,
                output=True,
            )
        except BaseException:
            self._pa.terminate()
            raise

    def write(self, data: bytes) -> None:
        self._stream.write(data)

    def latency(self) -> float:
        return self._stream.get_output_latency()

    def close(self) -> None:
        try:
            self._stream.stop_stream()  # returns once the buffered audio has played
        finally:
            self.abort()

    def abort(self) -> None:
        try:
            self._stream.close()  # closing a running stream discards its buffer
        finally:
            self._pa.terminate()


@dataclass
class _Job:
    clip: Clip
    sound: Sound
    loop: asyncio.AbstractEventLoop
    cuts: int  # the cut count when play() took it: a later cut() applies to it
    heard_at: float = 0.0


class GaplessPlayer:
    def __init__(
        self,
        open_output: Callable[[int, int, int], Output],
        silence: threading.Event | None = None,
        clock: Callable[[], float] = time.monotonic,
        linger_s: float = 0.5,
    ):
        self._open_output = open_output
        # Set while nothing may sound (push-to-talk); any thread may set it.
        self._silence = silence or threading.Event()
        self._clock = clock
        self._linger_s = linger_s
        self._jobs: queue.SimpleQueue[_Job | None] = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._cuts = 0
        self._closing = False
        self._gain = 1.0  # any thread may set it (set_volume)
        self._thread: threading.Thread | None = None
        # Everything below belongs to the output thread.
        self._seen_cuts = 0
        self._out: Output | None = None
        self._format: tuple[int, int, int] | None = None
        self._latency = 0.0
        self._tail = 0.0  # when the frames written so far will have played, without latency
        self._pending: deque[_Job] = deque()  # written, not heard yet; oldest first
        self._idle_since = 0.0

    def play(self, clip: Clip) -> Sound:
        """Queue `clip` behind everything given before. Call on the asyncio loop."""
        loop = asyncio.get_running_loop()
        sound = Sound(loop.create_future(), loop.create_future())
        with self._lock:
            job = _Job(clip, sound, loop, self._cuts)
            if self._closing:
                self._resolve(job, CUT)
                return sound
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name="tts-output", daemon=True)
                self._thread.start()
            self._jobs.put(job)
        return sound

    def cut(self) -> None:
        """Stop the output now; every clip not heard yet ends as CUT. Any thread may call."""
        with self._lock:
            self._cuts += 1
        self._jobs.put(None)  # wake the thread

    def set_volume(self, percent: int) -> None:
        """Play at `percent` (0–100) of the slider, from the next write on. The gain is the
        square of the fraction, so equal slider steps sound about equally loud."""
        self._gain = (min(100, max(0, percent)) / 100) ** 2

    def close(self, timeout: float = 2.0) -> None:
        """Cut, and end the output thread."""
        with self._lock:
            self._closing = True
        self.cut()
        if self._thread is not None:
            self._thread.join(timeout)

    # --- the output thread ---

    def _run(self) -> None:
        while not self._closing:
            self._apply_cut()
            self._settle_heard()
            if self._pending:
                wait = self._pending[0].heard_at - self._clock()
            elif self._out is not None:
                wait = self._idle_since + self._linger_s - self._clock()
                if wait <= 0:
                    self._drain_and_close()
                    continue
            else:
                wait = None
            try:
                job = self._jobs.get(timeout=None if wait is None else max(0.0, wait))
            except queue.Empty:
                continue
            if job is not None:
                self._write(job)
        self._apply_cut()
        self._discard()
        while not self._jobs.empty():
            job = self._jobs.get()
            if job is not None:
                self._resolve(job, CUT)

    def _is_cut(self, job: _Job) -> bool:
        return job.cuts != self._cuts or self._silence.is_set()

    def _apply_cut(self) -> None:
        """After a cut() or under silence: drop the stream and what it has not played."""
        cuts = self._cuts
        if cuts == self._seen_cuts and not self._silence.is_set():
            return
        self._seen_cuts = cuts
        self._settle_heard()
        while self._pending:
            self._resolve(self._pending.popleft(), CUT)
        self._discard()

    def _settle_heard(self) -> None:
        now = self._clock()
        while self._pending and self._pending[0].heard_at <= now:
            self._resolve(self._pending.popleft(), HEARD)
            self._idle_since = now

    def _write(self, job: _Job) -> None:
        self._apply_cut()  # a cut made before this clip applies to those before it only
        if self._is_cut(job):
            self._resolve(job, CUT)
            return
        clip = job.clip
        shape = (clip.rate, clip.channels, clip.width)
        if self._out is not None and shape != self._format:
            # A stream has one format: let the old one finish first.
            while self._pending and not self._is_cut(job):
                time.sleep(min(CHUNK_S, max(0.0, self._pending[0].heard_at - self._clock())))
                self._settle_heard()
            if self._is_cut(job):
                self._apply_cut()
                self._resolve(job, CUT)
                return
            self._drain_and_close()
        try:
            if self._out is None:
                self._out = self._open_output(*shape)
                self._format = shape
                self._latency = self._out.latency()
                self._tail = 0.0
            step = max(1, int(clip.rate * CHUNK_S)) * clip.channels * clip.width
            for start in range(0, len(clip.frames), step):
                if self._is_cut(job):
                    self._apply_cut()
                    self._resolve(job, CUT)
                    return
                data = scale(clip.frames[start : start + step], clip.width, self._gain)
                before = self._clock()
                self._out.write(data)
                # A buffer that had run dry starts again with this write.
                self._tail = max(self._tail, before) + len(data) / clip.bytes_per_s
                self._settle_heard()
        except Exception as e:
            log.error("Playback failed: %s", e)
            self._settle_heard()
            while self._pending:
                self._resolve(self._pending.popleft(), FAILED)
            self._discard()
            self._resolve(job, FAILED)
            return
        job.heard_at = max(self._tail, self._clock()) + self._latency
        self._pending.append(job)
        self._post(job, job.sound.written, None)

    def _drain_and_close(self) -> None:
        out, self._out = self._out, None
        if out is not None:
            try:
                out.close()
            except Exception as e:
                log.warning("Closing the audio output failed: %s", e)

    def _discard(self) -> None:
        out, self._out = self._out, None
        if out is not None:
            try:
                out.abort()
            except Exception as e:
                log.warning("Closing the audio output failed: %s", e)

    def _resolve(self, job: _Job, outcome: str) -> None:
        self._post(job, job.sound.written, None)
        self._post(job, job.sound.heard, outcome)

    @staticmethod
    def _post(job: _Job, future: asyncio.Future, value) -> None:
        def settle() -> None:
            if not future.done():
                future.set_result(value)

        try:
            job.loop.call_soon_threadsafe(settle)
        except RuntimeError:
            pass  # the loop has closed: nobody waits any more
