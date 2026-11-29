"""Tests for the gapless player, against a sound card stand-in (fake_output.py).
Run: python3 -m unittest test_audio_out"""

import asyncio
import io
import threading
import time
import unittest
import wave

from audio_out import CUT, FAILED, HEARD, GaplessPlayer, decode_wav
from fake_output import RATE, FakeCard, wav


class DecodeWavTest(unittest.TestCase):
    def test_reads_the_format_and_the_frames(self):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(24000)
            wf.writeframes(b"\x01\x02\x03\x04" * 10)
        clip = decode_wav(buf.getvalue())
        self.assertEqual((clip.rate, clip.channels, clip.width), (24000, 2, 2))
        self.assertEqual(clip.frames, b"\x01\x02\x03\x04" * 10)
        self.assertAlmostEqual(clip.seconds, 10 / 24000)

    def test_rejects_what_is_not_a_wav(self):
        for bad in (b"", b"not a wav file at all", wav("a", 0.01)[:20]):
            with self.subTest(bad=bad[:8]), self.assertRaises(ValueError):
                decode_wav(bad)


class PlayerTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.card = FakeCard()
        self.silence = threading.Event()
        self.player = GaplessPlayer(self.card.open, silence=self.silence, linger_s=0.3)
        self.addCleanup(self.player.close)

    def play(self, marker: str, seconds: float = 0.2, rate: int = RATE):
        return self.player.play(decode_wav(wav(marker, seconds, rate)))

    async def result(self, sound, timeout: float = 3.0) -> str:
        return await asyncio.wait_for(asyncio.shield(sound.heard), timeout)

    async def test_consecutive_clips_share_one_stream_with_no_gap(self):
        a, b = self.play("a", 0.4), self.play("b", 0.2)
        heard_at: dict[str, float] = {}
        a.heard.add_done_callback(lambda _: heard_at.setdefault("a", time.monotonic()))
        self.assertEqual(await self.result(b), HEARD)
        self.assertEqual(self.card.markers(), ["a", "b"])
        self.assertEqual(len(self.card.streams), 1)
        # B's frames went in while A still played, and the buffer never ran dry.
        self.assertLess(self.card.first_write("b"), heard_at["a"])
        self.assertFalse([w for w in self.card.writes if w[3]])

    async def test_heard_comes_after_the_last_frame_left_the_device_not_after_the_write(self):
        start = time.monotonic()
        sound = self.play("a", 0.4)
        await asyncio.wait_for(asyncio.shield(sound.written), 3)
        written = time.monotonic() - start
        self.assertFalse(sound.heard.done())
        self.assertEqual(await self.result(sound), HEARD)
        heard = time.monotonic() - start
        self.assertGreaterEqual(heard, 0.4 + self.card.latency_s - 0.005)
        self.assertLess(heard, 0.4 + self.card.latency_s + 0.15)
        self.assertLess(written, heard - 0.1)

    async def test_a_clip_shorter_than_the_buffer_waits_for_its_audio_too(self):
        start = time.monotonic()
        self.assertEqual(await self.result(self.play("a", 0.1)), HEARD)
        self.assertGreaterEqual(time.monotonic() - start, 0.1 + self.card.latency_s - 0.005)

    async def test_an_earlier_clip_is_heard_while_a_later_one_is_still_written(self):
        a, b = self.play("a", 0.2), self.play("b", 1.0)
        self.assertEqual(await self.result(a, 0.6), HEARD)
        self.assertFalse(b.written.done())
        self.assertEqual(await self.result(b), HEARD)

    async def test_a_clip_that_comes_soon_after_reuses_the_stream(self):
        await self.result(self.play("a", 0.1))
        await asyncio.sleep(0.05)
        await self.result(self.play("b", 0.1))
        self.assertEqual(len(self.card.streams), 1)

    async def test_the_stream_closes_when_idle_after_playing_everything_out(self):
        await self.result(self.play("a", 0.1))
        await asyncio.sleep(0.5)
        self.assertEqual(self.card.streams[0].closed, "drain")
        await self.result(self.play("b", 0.1))
        self.assertEqual(len(self.card.streams), 2)

    async def test_cut_stops_the_output_fast_and_fails_what_was_not_heard(self):
        a, b, c = self.play("a", 0.05), self.play("b", 2.0), self.play("c", 0.2)
        await self.result(a)
        started = time.monotonic()
        self.player.cut()
        self.assertEqual((await self.result(b), await self.result(c)), (CUT, CUT))
        self.assertLess(time.monotonic() - started, 0.15)
        self.assertTrue(b.written.done() and c.written.done())
        self.assertEqual(self.card.streams[0].closed, "abort")
        self.assertNotIn("c", self.card.markers())
        self.assertEqual(await self.result(self.play("d", 0.1)), HEARD)  # new speech plays

    async def test_cut_after_the_last_write_drops_the_unheard_tail(self):
        sound = self.play("a", 0.15)  # fits the buffer: written at once
        await asyncio.wait_for(asyncio.shield(sound.written), 1)
        self.player.cut()
        self.assertEqual(await self.result(sound), CUT)
        self.assertEqual(self.card.streams[0].closed, "abort")

    async def test_nothing_plays_while_silenced(self):
        self.silence.set()
        self.assertEqual(await self.result(self.play("a")), CUT)
        self.assertEqual(self.card.writes, [])
        self.silence.clear()
        self.assertEqual(await self.result(self.play("b", 0.1)), HEARD)

    async def test_silence_ends_a_clip_that_is_being_written(self):
        sound = self.play("a", 2.0)
        await asyncio.sleep(0.1)
        started = time.monotonic()
        self.silence.set()
        self.assertEqual(await self.result(sound), CUT)
        self.assertLess(time.monotonic() - started, 0.15)

    async def test_a_new_format_plays_out_the_old_stream_first(self):
        a, b = self.play("a", 0.15), self.play("b", 0.1, rate=16000)
        self.assertEqual((await self.result(a), await self.result(b)), (HEARD, HEARD))
        self.assertEqual([s.rate for s in self.card.streams], [RATE, 16000])
        self.assertEqual(self.card.streams[0].closed, "drain")

    async def test_a_device_that_does_not_open_fails_the_clip_only(self):
        self.card.fail_opens = 1
        with self.assertLogs("voice-node", "ERROR"):
            self.assertEqual(await self.result(self.play("a")), FAILED)
        self.assertEqual(await self.result(self.play("b", 0.1)), HEARD)

    async def test_a_write_error_fails_the_clip_and_the_next_one_gets_a_new_stream(self):
        self.card.fail_writes = 1
        with self.assertLogs("voice-node", "ERROR"):
            self.assertEqual(await self.result(self.play("a")), FAILED)
        self.assertEqual(self.card.streams[0].closed, "abort")
        self.assertEqual(await self.result(self.play("b", 0.1)), HEARD)
        self.assertEqual(len(self.card.streams), 2)

    async def test_close_ends_the_thread_and_the_stream(self):
        self.play("a", 2.0)
        await asyncio.sleep(0.1)
        self.player.close()
        self.assertEqual(self.card.streams[0].closed, "abort")
        self.assertFalse([t for t in threading.enumerate() if t.name == "tts-output" and t.is_alive()])


if __name__ == "__main__":
    unittest.main()
