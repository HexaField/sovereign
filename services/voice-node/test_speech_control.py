"""Tests for stopping and muting speech on the voice node: the server's
voice.tts.stop, the menu bar, and the menu bar's thread split.
Run: python3 -m unittest test_speech_control"""

import asyncio
import base64
import threading
import time
import types
import unittest
from unittest import mock

import menu_bar
import voice_node
from voice_node import VoiceNode


def audio(utterance: str, text: str, index: int = 0, done: bool = True) -> dict:
    return {
        "type": "voice.tts.audio",
        "utterance": utterance,
        "audio": base64.b64encode(text.encode()).decode(),
        "chunk": {"index": index, "total": index + 2, "done": done},
    }


class NodeSpeechTest(unittest.IsolatedAsyncioTestCase):
    """The node's real player wiring, with a fake device: a clip "plays" until a stop event is set."""

    def setUp(self):
        self.played: list[str] = []

        def play_wav(wav: bytes, *stops: threading.Event):
            self.played.append(wav.decode())
            end = time.monotonic() + (2.0 if wav.startswith(b"long") else 0.01)
            while time.monotonic() < end:
                if any(s.is_set() for s in stops):
                    self.played.append("cut")
                    return
                time.sleep(0.002)

        patcher = mock.patch.object(VoiceNode, "_play_wav", staticmethod(play_wav))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.node = VoiceNode("http://server", "node", "model")

    async def asyncSetUp(self):
        self.node._loop = asyncio.get_running_loop()  # as run() sets it

    async def test_voice_tts_stop_cuts_the_clip_at_once_and_drops_the_queue(self):
        node = self.node
        node._on_message(audio("A", "long-A0", 0, done=False))
        node._on_message(audio("B", "B0", 0, done=False))
        await asyncio.sleep(0.05)
        started = time.monotonic()
        node._on_message({"type": "voice.tts.stop"})
        await node._speech.drain()
        self.assertLess(time.monotonic() - started, 0.2)
        node._on_message(audio("A", "A1", 1))  # late chunks of the stopped replies
        node._on_message(audio("B", "B1", 1))
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut"])
        node._on_message(audio("C", "C0"))
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut", "C0"])

    async def test_mute_from_another_thread_cuts_speech_and_drops_new_speech(self):
        node = self.node
        node._on_message(audio("A", "long-A0", 0, done=False))
        await asyncio.sleep(0.05)
        menu_thread = threading.Thread(target=node.request_mute, args=(True,))
        menu_thread.start()
        menu_thread.join()
        await asyncio.sleep(0.05)
        node._on_message(audio("B", "B0"))
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut"])

        threading.Thread(target=node.request_mute, args=(False,)).start()
        await asyncio.sleep(0.05)
        node._on_message(audio("B", "B1", 1))  # the rest of a reply sent while muted
        node._on_message(audio("C", "C0"))
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut", "C0"])

    async def test_stop_speaking_from_another_thread(self):
        node = self.node
        node._on_message(audio("A", "long-A0"))
        await asyncio.sleep(0.05)
        threading.Thread(target=node.request_stop).start()
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut"])
        self.assertFalse(node._speech.muted())


class SpeechMenuTest(unittest.TestCase):
    def test_mute_is_a_checkbox_and_stop_is_one_off(self):
        calls: list = []
        menu = menu_bar.SpeechMenu(on_mute=lambda on: calls.append(("mute", on)), on_stop=lambda: calls.append("stop"))
        self.assertFalse(menu.muted)
        menu.toggle_mute()
        self.assertTrue(menu.muted)
        self.assertEqual(menu.icon(), menu_bar.MUTED)
        menu.stop()
        self.assertTrue(menu.muted)  # a stop leaves the mute alone
        menu.toggle_mute()
        self.assertEqual(menu.icon(), menu_bar.SPEAKING)
        self.assertEqual(calls, [("mute", True), "stop", ("mute", False)])

    def test_no_menu_bar_off_macos(self):
        with mock.patch.object(menu_bar.sys, "platform", "linux"):
            self.assertFalse(menu_bar.available())


class MenuBarThreadsTest(unittest.TestCase):
    def test_node_runs_in_a_worker_thread_and_menu_clicks_reach_its_loop(self):
        """The menu runs on the calling (main) thread; the node's asyncio loop in another."""
        main = threading.current_thread()
        seen: dict = {}
        quit_called = threading.Event()

        class Node:
            def __init__(self):
                self._loop = None

            async def run(self):
                self._loop = asyncio.get_running_loop()
                seen["node_thread"] = threading.current_thread()
                self.got = asyncio.Event()
                await asyncio.wait_for(self.got.wait(), 2)

            def request_mute(self, on):
                seen["mute_thread"] = threading.current_thread()
                self._loop.call_soon_threadsafe(self.got.set)

            def request_stop(self):
                pass

        node = Node()

        def run(menu):
            seen["menu_thread"] = threading.current_thread()
            while node._loop is None:
                time.sleep(0.005)
            menu.toggle_mute()
            self.assertTrue(quit_called.wait(2))

        fake = types.SimpleNamespace(SpeechMenu=menu_bar.SpeechMenu, run=run, quit=quit_called.set)
        code = voice_node.run_with_menu_bar(node, fake)
        self.assertEqual(code, 0)
        self.assertIs(seen["menu_thread"], main)
        self.assertIsNot(seen["node_thread"], main)

    def test_when_the_menu_ends_first_the_node_stops_and_its_thread_ends(self):
        """Ctrl+C ends the menu loop: the node's loops must end too, or the exit waits on them."""
        ended = threading.Event()

        class Node:
            _running = True

            async def run(self):
                while self._running:  # as the push-to-talk and WebSocket loops poll it
                    await asyncio.sleep(0.01)
                ended.set()

            def request_mute(self, on):
                pass

            def request_stop(self):
                pass

        fake = types.SimpleNamespace(SpeechMenu=menu_bar.SpeechMenu, run=lambda menu: time.sleep(0.05), quit=lambda: None)
        self.assertEqual(voice_node.run_with_menu_bar(Node(), fake), 0)
        self.assertTrue(ended.is_set())

    def test_a_failed_node_ends_the_menu_and_exits_non_zero(self):
        quit_called = threading.Event()

        class Node:
            async def run(self):
                raise RuntimeError("boom")

            def request_mute(self, on):
                pass

            def request_stop(self):
                pass

        fake = types.SimpleNamespace(
            SpeechMenu=menu_bar.SpeechMenu, run=lambda menu: quit_called.wait(2), quit=quit_called.set
        )
        self.assertEqual(voice_node.run_with_menu_bar(Node(), fake), 1)


if __name__ == "__main__":
    unittest.main()
