"""Tests for stopping and muting speech on the voice node: the server's
voice.tts.stop, the menu bar helper's signals, and the helper's lifecycle.
Run: python3 -m unittest test_speech_control"""

import asyncio
import base64
import os
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock

import menu_bar
from voice_node import VoiceNode


def audio(utterance: str, text: str, index: int = 0, done: bool = True) -> dict:
    return {
        "type": "voice.tts.audio",
        "utterance": utterance,
        "audio": base64.b64encode(text.encode()).decode(),
        "chunk": {"index": index, "total": index + 2, "done": done},
    }


def wait_for_exit(proc: subprocess.Popen, timeout: float) -> bool:
    try:
        proc.wait(timeout)
        return True
    except subprocess.TimeoutExpired:
        return False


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
        loop = asyncio.get_running_loop()
        self.node.handle_speech_signals(loop)  # as run() does
        for signum in (menu_bar.STOP_SIGNAL, menu_bar.MUTE_SIGNAL, menu_bar.UNMUTE_SIGNAL):
            self.addCleanup(loop.remove_signal_handler, signum)

    async def signal(self, signum: int):
        """Send `signum` to this process, as the helper does, and let the loop handle it."""
        os.kill(os.getpid(), signum)
        await asyncio.sleep(0.05)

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

    async def test_mute_signal_cuts_speech_and_drops_new_speech_until_the_unmute_signal(self):
        node = self.node
        node._on_message(audio("A", "long-A0", 0, done=False))
        await asyncio.sleep(0.05)
        await self.signal(menu_bar.MUTE_SIGNAL)
        self.assertTrue(node._speech.muted())
        node._on_message(audio("B", "B0"))
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut"])

        await self.signal(menu_bar.UNMUTE_SIGNAL)
        self.assertFalse(node._speech.muted())
        node._on_message(audio("B", "B1", 1))  # the rest of a reply sent while muted
        node._on_message(audio("C", "C0"))
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut", "C0"])

    async def test_mute_and_unmute_signals_set_the_state_not_toggle_it(self):
        """Two equal signals can merge into one; an explicit state survives that, a toggle would not."""
        await self.signal(menu_bar.MUTE_SIGNAL)
        await self.signal(menu_bar.MUTE_SIGNAL)
        self.assertTrue(self.node._speech.muted())
        await self.signal(menu_bar.UNMUTE_SIGNAL)
        await self.signal(menu_bar.UNMUTE_SIGNAL)
        self.assertFalse(self.node._speech.muted())

    async def test_stop_signal_stops_speaking_and_leaves_the_mute_alone(self):
        node = self.node
        node._on_message(audio("A", "long-A0"))
        await asyncio.sleep(0.05)
        with self.assertLogs("voice-node", "INFO") as logs:
            await self.signal(menu_bar.STOP_SIGNAL)
        await node._speech.drain()
        self.assertEqual(self.played, ["long-A0", "cut"])
        self.assertFalse(node._speech.muted())
        self.assertIn("Speech stopped from the menu bar", "\n".join(logs.output))


class SpeechMenuTest(unittest.TestCase):
    def test_mute_is_a_checkbox_that_sends_its_state_and_stop_is_one_off(self):
        sent: list = []
        menu = menu_bar.SpeechMenu(send=sent.append)
        self.assertFalse(menu.muted)
        menu.toggle_mute()
        self.assertTrue(menu.muted)
        self.assertEqual(menu.icon(), menu_bar.MUTED)
        menu.stop()
        self.assertTrue(menu.muted)  # a stop leaves the mute alone
        menu.toggle_mute()
        self.assertEqual(menu.icon(), menu_bar.SPEAKING)
        self.assertEqual(sent, [menu_bar.MUTE_SIGNAL, menu_bar.STOP_SIGNAL, menu_bar.UNMUTE_SIGNAL])

    def test_the_three_signals_differ_and_none_comes_from_a_terminal(self):
        import signal

        sent = {menu_bar.STOP_SIGNAL, menu_bar.MUTE_SIGNAL, menu_bar.UNMUTE_SIGNAL}
        self.assertEqual(len(sent), 3)
        # A terminal sends these to the node's process group; the node must not read them as a click.
        from_terminal = {signal.SIGINT, signal.SIGQUIT, signal.SIGTSTP, signal.SIGWINCH, signal.SIGHUP}
        if hasattr(signal, "SIGINFO"):
            from_terminal.add(signal.SIGINFO)
        self.assertFalse(sent & from_terminal)

    def test_no_menu_bar_off_macos(self):
        with mock.patch.object(menu_bar.sys, "platform", "linux"):
            self.assertFalse(menu_bar.available())


class HelperLifecycleTest(unittest.TestCase):
    def test_node_gone(self):
        ended = subprocess.Popen([sys.executable, "-c", "pass"])
        ended.wait()  # reaped: the pid is free
        self.assertTrue(menu_bar.node_gone(ended.pid, parented=False))
        self.assertFalse(menu_bar.node_gone(os.getpid(), parented=False))
        self.assertFalse(menu_bar.node_gone(os.getppid(), parented=True))
        # The parent changed (the node ended and its pid was reused): gone, though the pid lives.
        self.assertTrue(menu_bar.node_gone(os.getpid(), parented=True))

    def test_the_node_starts_the_helper_with_its_pid_and_stops_it_when_it_ends(self):
        helpers: list[subprocess.Popen] = []
        commands: list[int] = []

        def command(node_pid):
            commands.append(node_pid)
            return [sys.executable, "-c", "import time; time.sleep(60)"]

        node = VoiceNode("http://server", "node", "model", menu_bar=True)

        async def ws_listener():
            await asyncio.Event().wait()  # cancelled when run() ends

        def detection_loop():
            helpers.append(node._menu_bar_proc)
            self.assertIsNone(node._menu_bar_proc.poll())  # running while the node runs

        with mock.patch.object(menu_bar, "helper_command", command), \
                mock.patch.object(node, "_ws_listener", ws_listener), \
                mock.patch.object(node, "_detection_loop", detection_loop):
            asyncio.run(node.run())
        self.assertEqual(commands, [os.getpid()])
        self.assertEqual(len(helpers), 1)
        self.assertIsNotNone(helpers[0].poll())  # stopped and reaped
        self.assertIsNone(node._menu_bar_proc)

    def test_no_helper_without_the_menu_bar(self):
        node = VoiceNode("http://server", "node", "model")

        async def ws_listener():
            await asyncio.Event().wait()

        with mock.patch.object(menu_bar, "start_helper") as start, \
                mock.patch.object(node, "_ws_listener", ws_listener), \
                mock.patch.object(node, "_detection_loop", lambda: None):
            asyncio.run(node.run())
        start.assert_not_called()

    def test_stop_helper_kills_a_helper_that_ignores_sigterm(self):
        proc = subprocess.Popen([
            sys.executable, "-c",
            "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(60)",
        ], stdout=subprocess.PIPE)
        self.assertEqual(proc.stdout.readline().strip(), b"ready")
        menu_bar.stop_helper(proc, timeout=0.2)
        self.assertIsNotNone(proc.poll())
        proc.stdout.close()

    @unittest.skipUnless(menu_bar.available(), "needs macOS with PyObjC")
    def test_the_real_helper_exits_when_the_node_is_killed(self):
        node = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        self.addCleanup(node.kill)
        helper = subprocess.Popen(menu_bar.helper_command(node.pid))
        self.addCleanup(lambda: helper.poll() is None and helper.kill())
        self.assertFalse(wait_for_exit(helper, 2.0), "the helper ended while the node runs")
        node.kill()
        node.wait()
        self.assertTrue(wait_for_exit(helper, 2.0), "the helper outlived the node")
        self.assertEqual(helper.returncode, 0)


if __name__ == "__main__":
    unittest.main()
