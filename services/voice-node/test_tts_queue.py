"""Tests for the voice node speech queue. Run: python3 -m unittest test_tts_queue"""

import asyncio
import unittest

from audio_out import CUT, FAILED, HEARD, Sound
from tts_queue import SpeechQueue


class FakeClock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


class FakePlayer:
    """Stands in for the gapless player: records what the queue hands over, in order.

    With auto on, a clip is written and heard on the next loop turn; clips named
    long* (and every clip with auto off) stay until the test finishes or cuts them.
    cut() confirms on the next loop turn, as the real player's thread does.
    """

    def __init__(self, clock: FakeClock | None = None):
        self.auto = True
        self.log: list[str] = []
        self.sounds: dict[str, list[Sound]] = {}
        self.open: list[Sound] = []
        self._clock = clock

    def play(self, clip: bytes) -> Sound:
        loop = asyncio.get_running_loop()
        sound = Sound(loop.create_future(), loop.create_future())
        name = clip.decode()
        self.log.append(name)
        self.sounds.setdefault(name, []).append(sound)
        self.open.append(sound)
        if self.auto and not name.startswith("long"):
            loop.call_soon(self._finish, sound, HEARD)
        return sound

    def write(self, name: str):
        sound = self.sounds[name][-1]
        if not sound.written.done():
            sound.written.set_result(None)

    def finish(self, name: str, outcome: str = HEARD):
        self._finish(self.sounds[name][-1], outcome)

    def _finish(self, sound: Sound, outcome: str):
        if sound.heard.done():
            return
        if not sound.written.done():
            sound.written.set_result(None)
        sound.heard.set_result(outcome)
        self.open.remove(sound)
        if self._clock is not None and outcome == HEARD:
            self._clock.t += 0.1

    def cut(self):
        cut = list(self.open)
        if not cut:
            return
        self.log.append("cut")
        loop = asyncio.get_running_loop()
        for sound in cut:
            loop.call_soon(self._finish, sound, CUT)


def make(stall_s=5.0, cue_within_s=3.0):
    clock = FakeClock()
    player = FakePlayer(clock)
    reports: list[tuple[str, int, str]] = []
    q = SpeechQueue(
        player,
        cue=b"cue",
        report=lambda utterance, index, outcome: reports.append((utterance, index, outcome)),
        stall_s=stall_s,
        cue_within_s=cue_within_s,
        clock=clock,
    )
    return q, player, reports, clock


def add(q: SpeechQueue, utterance: str, index: int, last: bool = False, clip: str | None = None, **kw):
    q.enqueue(utterance, (clip or f"{utterance}{index}").encode(), last, index=index, **kw)


async def settle(t: float = 0.02):
    await asyncio.sleep(t)


class SpeechQueueTest(unittest.IsolatedAsyncioTestCase):
    async def test_interleaved_replies_play_whole_one_at_a_time_with_a_cue(self):
        q, player, _, _ = make()
        add(q, "A", 0)
        add(q, "B", 0)
        add(q, "A", 1)
        add(q, "B", 1, last=True)
        add(q, "A", 2, last=True)
        await q.drain()
        self.assertEqual(player.log, ["A0", "A1", "A2", "cue", "B0", "B1"])

    async def test_waits_for_a_late_chunk_instead_of_jumping_ahead(self):
        q, player, _, _ = make()
        add(q, "A", 0)
        add(q, "B", 0, last=True)
        await settle(0.05)
        self.assertEqual(player.log, ["A0"])
        add(q, "A", 1, last=True)
        await q.drain()
        self.assertEqual(player.log, ["A0", "A1", "cue", "B0"])

    async def test_gives_up_on_a_stalled_reply_and_drops_its_late_chunk(self):
        q, player, reports, _ = make(stall_s=0.05)
        add(q, "A", 0)
        add(q, "B", 0, last=True)
        await settle(0.2)
        add(q, "A", 1, last=True)
        await q.drain()
        self.assertEqual([x for x in player.log if x != "cue"], ["A0", "B0"])
        self.assertEqual(sorted(reports), [("A", 0, "ended"), ("A", 1, "stopped"), ("B", 0, "ended")])

    async def test_another_replys_chunks_do_not_extend_a_stall(self):
        q, player, _, _ = make(stall_s=0.1)
        add(q, "A", 0)
        add(q, "B", 0)
        for i in range(1, 6):
            await settle(0.04)
            add(q, "B", i)
        self.assertIn("B0", player.log)
        add(q, "B", 6, last=True)
        await q.drain()

    async def test_the_stall_wait_starts_only_when_the_audio_has_ended(self):
        q, player, _, _ = make(stall_s=0.05)
        player.auto = False
        add(q, "A", 0)
        await settle(0.15)  # A0 still plays: nothing is late yet
        add(q, "A", 1, last=True)
        await settle()
        self.assertEqual(player.log, ["A0", "A1"])
        player.finish("A0")
        player.finish("A1")
        await q.drain()

    async def test_a_hold_does_not_count_towards_a_stall(self):
        q, player, _, _ = make(stall_s=0.05)
        add(q, "A", 0)
        await settle()
        q.hold()
        await settle(0.15)
        add(q, "A", 1, last=True)
        q.release()
        await q.drain()
        self.assertEqual(player.log, ["A0", "A1"])

    async def test_ack_goes_ahead_of_waiting_replies_without_interrupting(self):
        q, player, _, _ = make()
        add(q, "A", 0, last=True)
        await asyncio.sleep(0)  # A starts playing
        add(q, "B", 0, last=True)
        add(q, "ack", 0, last=True, priority=True)
        await q.drain()
        self.assertEqual(player.log, ["A0", "cue", "ack0", "cue", "B0"])

    async def test_no_cue_after_a_quiet_gap(self):
        q, player, _, clock = make(cue_within_s=3.0)
        add(q, "A", 0, last=True)
        await q.drain()
        clock.t += 10
        add(q, "B", 0, last=True)
        await q.drain()
        self.assertEqual(player.log, ["A0", "B0"])


class GaplessQueueTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_next_chunk_goes_to_the_player_before_the_current_one_ends(self):
        q, player, _, _ = make()
        player.auto = False
        add(q, "A", 0)
        await settle()
        add(q, "A", 1)  # arrives while A0 plays
        await settle()
        add(q, "A", 2, last=True)
        await settle()
        self.assertEqual(player.log, ["A0", "A1", "A2"])
        self.assertFalse(any(s.heard.done() for s in player.open))
        self.assertEqual(len(player.open), 3)
        for name in ("A0", "A1", "A2"):
            player.finish(name)
        await q.drain()

    async def test_the_next_reply_follows_once_the_last_clip_is_written_not_once_it_is_heard(self):
        q, player, _, _ = make()
        player.auto = False
        add(q, "A", 0, last=True)
        add(q, "B", 0, last=True)
        await settle()
        self.assertEqual(player.log, ["A0"])  # still open to an acknowledgement
        player.write("A0")
        await settle()
        self.assertEqual(player.log, ["A0", "cue", "B0"])
        self.assertFalse(player.sounds["A0"][0].heard.done())
        for name in ("A0", "cue", "B0"):
            player.finish(name)
        await q.drain()

    async def test_drain_waits_until_the_audio_is_heard(self):
        q, player, _, _ = make()
        player.auto = False
        add(q, "A", 0, last=True)
        await settle()
        player.write("A0")
        await settle()
        self.assertTrue(q.active())
        player.finish("A0")
        await q.drain()
        self.assertFalse(q.active())


class ReportTest(unittest.IsolatedAsyncioTestCase):
    async def test_each_clip_reports_ended_once_when_heard_not_when_written(self):
        q, player, reports, _ = make()
        player.auto = False
        add(q, "A", 0)
        add(q, "A", 1, last=True)
        await settle()
        player.write("A0")
        player.write("A1")
        await settle()
        self.assertEqual(reports, [])
        player.finish("A0")
        await settle()
        self.assertEqual(reports, [("A", 0, "ended")])
        player.finish("A1")
        await q.drain()
        self.assertEqual(reports, [("A", 0, "ended"), ("A", 1, "ended")])

    async def test_the_cue_reports_nothing(self):
        q, _, reports, _ = make()
        add(q, "A", 0, last=True)
        add(q, "B", 0, last=True)
        await q.drain()
        self.assertEqual(reports, [("A", 0, "ended"), ("B", 0, "ended")])

    async def test_a_clip_without_an_index_reports_nothing(self):
        q, _, reports, _ = make()
        q.enqueue("legacy", b"L0", True)
        await q.drain()
        self.assertEqual(reports, [])

    async def test_a_clip_the_output_failed_to_play_reports_stopped(self):
        q, player, reports, _ = make()
        player.auto = False
        add(q, "A", 0, last=True)
        await settle()
        player.finish("A0", FAILED)
        await q.drain()
        self.assertEqual(reports, [("A", 0, "stopped")])
        self.assertEqual(player.log, ["A0"])

    async def test_an_unplayable_clip_reports_stopped_and_still_ends_its_reply(self):
        q, player, reports, _ = make(stall_s=60)
        add(q, "A", 0)
        q.enqueue("A", None, True, index=1)
        add(q, "B", 0, last=True)
        await asyncio.wait_for(q.drain(), 1)
        self.assertEqual(player.log, ["A0", "cue", "B0"])
        self.assertIn(("A", 1, "stopped"), reports)
        self.assertEqual(len(reports), 3)

    async def test_a_chunk_after_the_last_one_reports_stopped(self):
        q, player, reports, _ = make()
        player.auto = False
        add(q, "A", 0, last=True)
        add(q, "A", 1)
        await settle()
        player.finish("A0")
        await q.drain()
        self.assertEqual(reports, [("A", 1, "stopped"), ("A", 0, "ended")])


class HoldTest(unittest.IsolatedAsyncioTestCase):
    async def test_hold_starts_nothing_until_release(self):
        q, player, reports, _ = make()
        q.hold()
        add(q, "A", 0, last=True)
        await settle(0.05)
        self.assertEqual((player.log, reports), ([], []))
        q.release()
        await q.drain()
        self.assertEqual(player.log, ["A0"])
        self.assertEqual(reports, [("A", 0, "ended")])

    async def test_a_clip_cut_by_a_hold_replays_whole_and_reports_once(self):
        q, player, reports, _ = make(cue_within_s=0)
        player.auto = False
        add(q, "A", 0)
        add(q, "A", 1, last=True)
        await settle()
        q.hold()
        await settle(0.05)
        self.assertEqual(player.log, ["A0", "A1", "cut"])
        self.assertEqual(reports, [])  # nothing is sent while held
        player.auto = True
        q.release()
        await q.drain()
        self.assertEqual(player.log, ["A0", "A1", "cut", "A0", "A1"])
        self.assertEqual(reports, [("A", 0, "ended"), ("A", 1, "ended")])

    async def test_a_clip_heard_before_the_hold_does_not_replay(self):
        q, player, reports, _ = make(cue_within_s=0)
        player.auto = False
        add(q, "A", 0)
        add(q, "A", 1, last=True)
        await settle()
        player.finish("A0")
        q.hold()  # before the queue has handled A0's end
        await settle()
        self.assertEqual(reports, [("A", 0, "ended")])
        player.auto = True
        q.release()
        await q.drain()
        self.assertEqual(player.log, ["A0", "A1", "cut", "A1"])
        self.assertEqual(reports, [("A", 0, "ended"), ("A", 1, "ended")])

    async def test_a_release_before_the_cut_is_confirmed_keeps_the_order(self):
        q, player, reports, _ = make(cue_within_s=0)
        player.auto = False
        add(q, "A", 0)
        await settle()
        q.hold()
        add(q, "A", 1, last=True)
        q.release()  # the player has not confirmed the cut yet
        player.auto = True
        await q.drain()
        self.assertEqual(player.log, ["A0", "cut", "A0", "A1"])
        self.assertEqual(reports, [("A", 0, "ended"), ("A", 1, "ended")])

    async def test_a_cut_that_lands_before_hold_is_a_hold_not_a_stop(self):
        """Push-to-talk cuts the player from its own thread, a moment before hold() runs."""
        q, player, reports, _ = make(cue_within_s=0)
        player.auto = False
        add(q, "A", 0, last=True)
        await settle()
        player.cut()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        q.hold()
        await settle()
        self.assertEqual(reports, [])
        player.auto = True
        q.release()
        await q.drain()
        self.assertEqual(reports, [("A", 0, "ended")])

    async def test_a_hold_across_two_replies_replays_both_in_order_with_the_cue(self):
        q, player, reports, _ = make()
        player.auto = False
        add(q, "A", 0, last=True)
        add(q, "B", 0)
        await settle()
        player.write("A0")  # A's tail still plays; B follows into the buffer
        await settle()
        self.assertEqual(player.log, ["A0", "cue", "B0"])
        q.hold()
        await settle()
        add(q, "ack", 0, last=True, priority=True)
        add(q, "B", 1, last=True)
        player.auto = True
        player.log.clear()
        q.release()
        await q.drain()
        # The cut clips play again first; the ack waits for the reply that was playing.
        self.assertEqual(player.log, ["A0", "cue", "B0", "B1", "cue", "ack0"])
        self.assertEqual(
            reports,
            [("A", 0, "ended"), ("B", 0, "ended"), ("B", 1, "ended"), ("ack", 0, "ended")],
        )


class StopAndMuteTest(unittest.IsolatedAsyncioTestCase):
    async def test_stop_cuts_the_playing_clip_and_reports_it_and_the_dropped_ones_stopped(self):
        q, player, reports, _ = make(cue_within_s=0)
        add(q, "A", 0, clip="long-A0")
        add(q, "B", 0)
        add(q, "B", 1, last=True)
        await settle()
        self.assertEqual(player.log, ["long-A0"])
        q.stop()
        await q.drain()
        self.assertEqual(player.log, ["long-A0", "cut"])
        self.assertFalse(q.active())
        self.assertEqual(sorted(reports), [("A", 0, "stopped"), ("B", 0, "stopped"), ("B", 1, "stopped")])

    async def test_late_chunks_of_stopped_replies_report_stopped_and_new_speech_plays(self):
        q, player, reports, _ = make(cue_within_s=0)
        add(q, "A", 0, clip="long-A0")
        add(q, "B", 0)
        await settle()
        q.stop()
        add(q, "A", 1, last=True)
        add(q, "B", 1, last=True)
        add(q, "C", 0, last=True)
        await q.drain()
        self.assertEqual(player.log, ["long-A0", "cut", "C0"])
        self.assertEqual(
            sorted(reports),
            [("A", 0, "stopped"), ("A", 1, "stopped"), ("B", 0, "stopped"), ("B", 1, "stopped"), ("C", 0, "ended")],
        )

    async def test_stop_while_held_drops_the_waiting_clip(self):
        q, player, reports, _ = make()
        q.hold()
        add(q, "A", 0, last=True)
        await settle()
        q.stop()
        q.release()
        await q.drain()
        self.assertEqual(player.log, [])
        self.assertEqual(reports, [("A", 0, "stopped")])

    async def test_stop_after_a_hold_cut_reports_each_clip_once(self):
        for wait_for_the_cut in (True, False):
            with self.subTest(wait_for_the_cut=wait_for_the_cut):
                q, player, reports, _ = make(cue_within_s=0)
                player.auto = False
                add(q, "A", 0)
                add(q, "A", 1)
                await settle()
                q.hold()
                if wait_for_the_cut:
                    await settle()
                q.stop()
                q.release()
                await q.drain()
                self.assertEqual(sorted(reports), [("A", 0, "stopped"), ("A", 1, "stopped")])

    async def test_a_clip_heard_just_before_a_stop_reports_ended(self):
        q, player, reports, _ = make()
        player.auto = False
        add(q, "A", 0, last=True)
        await settle()
        player.finish("A0")
        q.stop()
        await q.drain()
        self.assertEqual(reports, [("A", 0, "ended")])

    async def test_mute_cuts_the_playing_clip_and_drops_new_speech_reporting_stopped(self):
        q, player, reports, _ = make(cue_within_s=0)
        add(q, "A", 0, clip="long-A0")
        await settle()
        q.set_muted(True)
        add(q, "A", 1, last=True)
        add(q, "B", 0, last=True)
        await q.drain()
        self.assertTrue(q.muted())
        self.assertEqual(player.log, ["long-A0", "cut"])
        self.assertEqual(sorted(reports), [("A", 0, "stopped"), ("A", 1, "stopped"), ("B", 0, "stopped")])

    async def test_unmute_plays_no_backlog_and_no_rest_of_a_muted_reply(self):
        q, player, reports, _ = make(cue_within_s=0)
        q.set_muted(True)
        add(q, "A", 0)
        add(q, "B", 0, last=True)
        q.set_muted(False)
        await q.drain()
        self.assertEqual(player.log, [])
        add(q, "A", 1, last=True)  # the rest of a reply that began while muted
        add(q, "C", 0, last=True)
        await q.drain()
        self.assertEqual(player.log, ["C0"])
        self.assertEqual(
            sorted(reports),
            [("A", 0, "stopped"), ("A", 1, "stopped"), ("B", 0, "stopped"), ("C", 0, "ended")],
        )


if __name__ == "__main__":
    unittest.main()
