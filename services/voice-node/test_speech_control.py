"""Tests for the voice node's speech messages and controls: the server's
voice.tts.audio / stop / mute, the played reports it sends back, the menu bar
helper's signals, and the helper's lifecycle.
Run: python3 -m unittest test_speech_control"""

import asyncio
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import websockets

import menu_bar
from fake_output import FakeCard, wav
from voice_node import VoiceNode


def audio(utterance: str, marker: str, index: int = 0, done: bool = True, seconds: float = 0.05) -> dict:
    return {
        "type": "voice.tts.audio",
        "threadId": "t1",
        "kind": "summary",
        "text": "",
        "utterance": utterance,
        "audio": base64.b64encode(wav(marker, seconds)).decode(),
        "chunk": {"index": index, "done": done},
        "durationMs": int(seconds * 1000),
    }


def played(utterance: str, index: int, outcome: str) -> dict:
    return {"type": "voice.tts.played", "utterance": utterance, "index": index, "outcome": outcome}


def wait_for_exit(proc: subprocess.Popen, timeout: float) -> bool:
    try:
        proc.wait(timeout)
        return True
    except subprocess.TimeoutExpired:
        return False


class NodeSpeechTest(unittest.IsolatedAsyncioTestCase):
    """The node's real queue and player, with a sound card stand-in."""

    def setUp(self):
        self.card = FakeCard()
        patcher = mock.patch("voice_node.PyAudioOutput", self.card.open)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.node = VoiceNode("http://server", "node", "model")
        self.addCleanup(self.node._player.close)
        self.sent: list[dict] = []

    async def asyncSetUp(self):
        loop = asyncio.get_running_loop()
        self.node.handle_speech_signals(loop)  # as run() does
        for signum in (menu_bar.STOP_SIGNAL, menu_bar.MUTE_SIGNAL, menu_bar.UNMUTE_SIGNAL):
            self.addCleanup(loop.remove_signal_handler, signum)

    async def signal(self, signum: int):
        """Send `signum` to this process, as the helper does, and let the loop handle it."""
        os.kill(os.getpid(), signum)
        await asyncio.sleep(0.05)

    def outbox(self) -> list[dict]:
        """Everything the node has queued for the server so far."""
        while not self.node._outbox.empty():
            self.sent.append(self.node._outbox.get_nowait())
        return self.sent

    async def drain(self):
        await asyncio.wait_for(self.node._speech.drain(), 5)

    async def test_each_clip_reports_ended_after_it_has_played(self):
        node = self.node
        started = time.monotonic()
        node._on_message(audio("A", "a", 0, done=False, seconds=0.2))
        node._on_message(audio("A", "b", 1, done=True, seconds=0.2))
        await asyncio.sleep(0.1)
        self.assertEqual(self.outbox(), [])
        await self.drain()
        self.assertGreaterEqual(time.monotonic() - started, 0.4)
        self.assertEqual(self.outbox(), [played("A", 0, "ended"), played("A", 1, "ended")])
        self.assertEqual(self.card.markers(), ["a", "b"])
        self.assertEqual(len(self.card.streams), 1)

    async def test_a_chunk_without_total_that_arrives_mid_clip_plays_in_the_same_stream(self):
        node = self.node
        node._on_message(audio("A", "a", 0, done=False, seconds=0.4))
        await asyncio.sleep(0.1)
        node._on_message(audio("A", "b", 1, done=True))
        await self.drain()
        self.assertEqual(len(self.card.streams), 1)
        self.assertFalse([w for w in self.card.writes if w[3]])  # the buffer never ran dry

    async def test_an_undecodable_clip_reports_stopped(self):
        node = self.node
        broken = audio("A", "a", 0)
        broken["audio"] = base64.b64encode(b"no wav here").decode()
        with self.assertLogs("voice-node", "ERROR"):
            node._on_message(broken)
        garbled = audio("B", "b", 0)
        garbled["audio"] = "!!! not base64"
        with self.assertLogs("voice-node", "ERROR"):
            node._on_message(garbled)
        await self.drain()
        self.assertEqual(self.outbox(), [played("A", 0, "stopped"), played("B", 0, "stopped")])

    async def test_the_copy_without_audio_and_an_old_servers_clip_report_nothing(self):
        node = self.node
        silent = audio("A", "a", 0)
        del silent["audio"]  # the copy for connections that do not speak
        node._on_message(silent)
        old = audio("B", "b", 0)
        del old["utterance"], old["chunk"]
        node._on_message(old)
        await self.drain()
        self.assertEqual(self.card.markers(), ["b"])
        self.assertEqual(self.outbox(), [])

    async def test_voice_tts_stop_cuts_the_clip_at_once_drops_the_queue_and_reports_stopped(self):
        node = self.node
        node._on_message(audio("A", "a", 0, done=False, seconds=2))
        node._on_message(audio("B", "b", 0, done=False))
        await asyncio.sleep(0.1)
        started = time.monotonic()
        node._on_message({"type": "voice.tts.stop"})
        await self.drain()
        self.assertLess(time.monotonic() - started, 0.2)
        node._on_message(audio("A", "c", 1))  # late chunks of the stopped replies
        node._on_message(audio("B", "d", 1))
        await self.drain()
        self.assertEqual(self.card.markers(), ["a"])
        self.assertEqual(self.card.streams[0].closed, "abort")
        self.assertCountEqual(self.outbox(), [
            played("A", 0, "stopped"), played("B", 0, "stopped"),
            played("A", 1, "stopped"), played("B", 1, "stopped"),
        ])  # and no voice.tts.stop back to the server
        node._on_message(audio("C", "e"))
        await self.drain()
        self.assertEqual(self.card.markers(), ["a", "e"])

    async def test_the_servers_mute_mutes_like_the_menu_without_echoing_it(self):
        node = self.node
        node._on_message(audio("A", "a", 0, done=False, seconds=2))
        await asyncio.sleep(0.1)
        node._on_message({"type": "voice.tts.mute", "muted": True})
        self.assertTrue(node._speech.muted())
        node._on_message(audio("B", "b"))
        await self.drain()
        self.assertEqual(self.card.markers(), ["a"])
        node._on_message({"type": "voice.tts.mute", "muted": False})
        self.assertFalse(node._speech.muted())
        node._on_message(audio("C", "c"))
        await self.drain()
        self.assertEqual(self.card.markers(), ["a", "c"])
        self.assertCountEqual(self.outbox(), [
            played("A", 0, "stopped"), played("B", 0, "stopped"), played("C", 0, "ended"),
        ])

    async def test_mute_signal_tells_the_server_first_then_cuts_speech_until_the_unmute_signal(self):
        node = self.node
        node._on_message(audio("A", "a", 0, done=False, seconds=2))
        node._on_message(audio("Q", "q", 0))
        await asyncio.sleep(0.1)
        await self.signal(menu_bar.MUTE_SIGNAL)
        self.assertTrue(node._speech.muted())
        node._on_message(audio("B", "b"))
        await self.drain()
        self.assertEqual(self.card.markers(), ["a"])
        # The server hears of the mute before any "stopped", so it sends nothing more for them.
        self.assertEqual(self.outbox()[0], {"type": "voice.tts.mute", "muted": True})
        self.assertCountEqual(self.sent[1:], [
            played("A", 0, "stopped"), played("Q", 0, "stopped"), played("B", 0, "stopped"),
        ])

        self.sent.clear()
        await self.signal(menu_bar.UNMUTE_SIGNAL)
        self.assertFalse(node._speech.muted())
        node._on_message(audio("B", "c", 1))  # the rest of a reply sent while muted
        node._on_message(audio("C", "d"))
        await self.drain()
        self.assertEqual(self.card.markers(), ["a", "d"])
        self.assertEqual(self.outbox(), [
            {"type": "voice.tts.mute", "muted": False},
            played("B", 1, "stopped"),
            played("C", 0, "ended"),
        ])

    async def test_mute_and_unmute_signals_set_the_state_not_toggle_it(self):
        """Two equal signals can merge into one; an explicit state survives that, a toggle would not."""
        await self.signal(menu_bar.MUTE_SIGNAL)
        await self.signal(menu_bar.MUTE_SIGNAL)
        self.assertTrue(self.node._speech.muted())
        await self.signal(menu_bar.UNMUTE_SIGNAL)
        await self.signal(menu_bar.UNMUTE_SIGNAL)
        self.assertFalse(self.node._speech.muted())

    async def test_stop_signal_sends_stop_first_stops_speaking_and_leaves_the_mute_alone(self):
        node = self.node
        node._on_message(audio("A", "a", 0, seconds=2))
        node._on_message(audio("B", "b", 0))
        await asyncio.sleep(0.1)
        with self.assertLogs("voice-node", "INFO") as logs:
            await self.signal(menu_bar.STOP_SIGNAL)
        await self.drain()
        self.assertEqual(self.card.markers(), ["a"])
        self.assertFalse(node._speech.muted())
        self.assertIn("Speech stopped from the menu bar", "\n".join(logs.output))
        # Stop first: a "stopped" that came ahead could finish the reply, and the stop skip the next.
        self.assertEqual(self.outbox()[0], {"type": "voice.tts.stop"})
        self.assertCountEqual(self.sent[1:], [played("A", 0, "stopped"), played("B", 0, "stopped")])

    async def test_push_to_talk_cuts_the_clip_and_reports_it_once_after_the_replay(self):
        node = self.node
        node._on_message(audio("A", "a", 0, seconds=0.5))
        await asyncio.sleep(0.1)
        node._remote_capture = True
        node._update_hold()
        await asyncio.sleep(0.2)
        self.assertEqual(self.card.streams[0].closed, "abort")
        self.assertEqual(self.outbox(), [])
        node._on_message({"type": "voice-stream.capture", "active": False})
        await self.drain()
        self.assertEqual(self.outbox(), [played("A", 0, "ended")])
        self.assertEqual(len(self.card.streams), 2)

    async def test_a_server_that_does_not_know_a_speech_message_keeps_streaming_stt_on(self):
        self.node._on_message({
            "type": "error", "code": "UNKNOWN_TYPE",
            "message": "Message type 'voice.tts.played' is not registered to any channel",
        })
        self.assertTrue(self.node._can_stream)
        with self.assertLogs("voice-node", "WARNING"):
            self.node._on_message({
                "type": "error", "code": "UNKNOWN_TYPE",
                "message": "Message type 'voice-stream.start' is not registered to any channel",
            })
        self.assertFalse(self.node._can_stream)

    async def test_a_reconnect_keeps_reports_and_the_mute_and_drops_the_rest(self):
        node = self.node
        queued = [
            played("A", 0, "ended"),
            {"type": "voice-stream.chunk", "audio": ""},
            {"type": "voice.tts.stop"},  # late, it would skip a different reply
            {"type": "voice.tts.mute", "muted": True},
            {"type": "voice-stream.stop"},
            played("A", 1, "stopped"),
        ]
        for msg in queued:
            node._outbox.put_nowait(msg)
        node._drop_stale_outbox()
        self.assertEqual(self.outbox(), [queued[0], queued[3], queued[5]])

    async def test_a_report_whose_send_fails_goes_out_on_the_next_connection(self):
        node = self.node

        class Dead:
            async def send(self, _data):
                raise ConnectionError("closed")

        node._outbox.put_nowait(played("A", 0, "ended"))
        node._outbox.put_nowait(played("A", 1, "ended"))
        with self.assertRaises(ConnectionError):
            await node._send_outbox(Dead())
        node._drop_stale_outbox()
        self.assertEqual(self.outbox(), [played("A", 0, "ended"), played("A", 1, "ended")])

    async def test_over_a_real_websocket_clips_come_in_and_reports_go_out(self):
        node = self.node
        got: list[dict] = []
        finished = asyncio.Event()

        async def server(ws):
            got.append(json.loads(await ws.recv()))  # ws.device-name
            got.append(json.loads(await ws.recv()))  # subscribe
            await ws.send(json.dumps(audio("A", "a", 0, done=False)))
            await ws.send(json.dumps(audio("A", "b", 1, done=True)))
            got.append(json.loads(await ws.recv()))
            got.append(json.loads(await ws.recv()))
            await ws.send(json.dumps({"type": "voice.tts.mute", "muted": True}))
            await ws.send(json.dumps(audio("B", "c", 0)))
            got.append(json.loads(await ws.recv()))
            finished.set()
            await ws.wait_closed()

        async with websockets.serve(server, "127.0.0.1", 0) as srv:
            node.server_url = f"http://127.0.0.1:{srv.sockets[0].getsockname()[1]}"
            node._running = True
            listener = asyncio.create_task(node._ws_listener())
            try:
                await asyncio.wait_for(finished.wait(), 5)
            finally:
                node._running = False
                listener.cancel()
                await asyncio.gather(listener, return_exceptions=True)
        self.assertEqual([m["type"] for m in got[:2]], ["ws.device-name", "subscribe"])
        self.assertEqual(got[2:], [played("A", 0, "ended"), played("A", 1, "ended"), played("B", 0, "stopped")])

    async def test_the_menu_shows_a_mute_that_came_from_the_server(self):
        with tempfile.TemporaryDirectory() as tmp:
            heard = Path(tmp) / "stdin"
            script = (
                "import sys\n"
                "with open(sys.argv[1], 'ab', buffering=0) as out:\n"
                "    for line in sys.stdin.buffer:\n"
                "        out.write(line)\n"
            )
            command = [sys.executable, "-c", script, str(heard)]
            with mock.patch.object(menu_bar, "helper_command", lambda _pid: command):
                self.node._start_menu_bar()
            try:
                self.node._on_message({"type": "voice.tts.mute", "muted": True})
                self.node._on_message({"type": "voice.tts.mute", "muted": False})
                await self.signal(menu_bar.MUTE_SIGNAL)
                expected = menu_bar.state_line(True) + menu_bar.state_line(False) + menu_bar.state_line(True)
                end = time.monotonic() + 3
                while time.monotonic() < end and (not heard.exists() or heard.read_bytes() != expected):
                    await asyncio.sleep(0.02)
                self.assertEqual(heard.read_bytes(), expected)
            finally:
                self.node._stop_menu_bar()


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

class NodeStateTest(unittest.TestCase):
    """The helper's side of the pipe that carries the node's mute state."""

    def setUp(self):
        self.read, self.write = os.pipe()
        self.addCleanup(os.close, self.read)

    def test_reads_the_latest_state_without_blocking(self):
        self.addCleanup(os.close, self.write)
        self.assertIsNone(menu_bar.read_mute_state(self.read))
        os.write(self.write, menu_bar.state_line(True))
        self.assertIs(menu_bar.read_mute_state(self.read), True)
        self.assertIsNone(menu_bar.read_mute_state(self.read))
        os.write(self.write, menu_bar.state_line(True) + menu_bar.state_line(False))
        self.assertIs(menu_bar.read_mute_state(self.read), False)

    def test_a_closed_pipe_reads_as_no_news(self):
        os.close(self.write)
        self.assertIsNone(menu_bar.read_mute_state(self.read))

    def test_showing_the_nodes_state_sends_nothing_back(self):
        os.close(self.write)
        sent: list = []
        menu = menu_bar.SpeechMenu(send=sent.append)
        menu.show(True)
        self.assertEqual((menu.muted, menu.icon(), sent), (True, menu_bar.MUTED, []))
        menu.toggle_mute()  # one click unmutes what the server muted
        self.assertEqual(sent, [menu_bar.UNMUTE_SIGNAL])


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
