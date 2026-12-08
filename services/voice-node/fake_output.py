"""Test support: a sound card stand-in for the voice node's player, and WAV clips for it.

FakeCard.open has the shape of audio_out.PyAudioOutput(rate, channels, width). A
FakeStream plays in real time through a small buffer, as a blocking PortAudio stream
does: write() returns once the data fits in the buffer, before it has been heard.
"""

import io
import threading
import time
import wave

RATE = 8000


def wav(marker: str, seconds: float, rate: int = RATE) -> bytes:
    """A mono 16-bit WAV whose every byte is `marker`, so a test can tell clips apart."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(marker.encode() * (2 * int(rate * seconds)))
    return buf.getvalue()


class FakeStream:
    def __init__(self, card: "FakeCard", rate: int, channels: int, width: int):
        self.card = card
        self.rate = rate
        self.bytes_per_s = rate * channels * width
        self.end = 0.0  # when the audio written so far has left the buffer
        self.closed: str | None = None  # "drain" or "abort"
        self.data = bytearray()  # everything written

    def write(self, data: bytes):
        assert self.closed is None, "write after close"
        if self.card.fail_writes > 0:
            self.card.fail_writes -= 1
            raise OSError("device gone")
        now = time.monotonic()
        starved = self.end != 0.0 and now > self.end
        self.end = max(self.end, now) + len(data) / self.bytes_per_s
        self.data += data
        self.card.record(self, data[:1].decode("latin-1"), now, starved)
        time.sleep(max(0.0, self.end - self.card.buffer_s - time.monotonic()))

    def latency(self) -> float:
        return self.card.latency_s

    def close(self):
        time.sleep(max(0.0, self.end - time.monotonic()))
        self.closed = "drain"

    def abort(self):
        self.closed = "abort"


class FakeCard:
    def __init__(self, buffer_s: float = 0.15, latency_s: float = 0.03):
        self.buffer_s = buffer_s
        self.latency_s = latency_s
        self.streams: list[FakeStream] = []
        self.fail_opens = 0
        self.fail_writes = 0
        self._lock = threading.Lock()
        # (stream, marker, time of the write, the buffer had run dry before it)
        self.writes: list[tuple[FakeStream, str, float, bool]] = []

    def open(self, rate: int, channels: int, width: int) -> FakeStream:
        if self.fail_opens > 0:
            self.fail_opens -= 1
            raise OSError("no output device")
        stream = FakeStream(self, rate, channels, width)
        self.streams.append(stream)
        return stream

    def record(self, stream: FakeStream, marker: str, at: float, starved: bool):
        with self._lock:
            self.writes.append((stream, marker, at, starved))

    def markers(self) -> list[str]:
        """The clips written, in order, each once per run of its writes."""
        out: list[str] = []
        with self._lock:
            for _, marker, _, _ in self.writes:
                if not out or out[-1] != marker:
                    out.append(marker)
        return out

    def first_write(self, marker: str) -> float:
        with self._lock:
            return next(at for _, m, at, _ in self.writes if m == marker)
