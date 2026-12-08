"""Tests for the voice node's speech messages and controls: the server's
voice.tts.audio / stop / mute, the played reports it sends back, the menu bar
helper's signals and volume lines, the saved volume, and the helper's lifecycle.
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
from voice_node import VoiceNode, load_volume, save_volume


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
        # A connection fetches the unread notifications (test_notifications.py covers that).
        fetch = mock.patch("voice_node.fetch_unread", return_value=[])
        fetch.start()
        self.addCleanup(fetch.stop)
        self.node = VoiceNode("http://server", "node", "model")
        self.addCleanup(self.node._player.close)
        self.node._ws_ready = True  # connected, so the menu may change the mute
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

    async def test_a_spoken_notification_plays_like_any_clip(self):
        node = self.node
        node._on_message(audio("A", "a", 0))
        node._on_message({**audio("N", "n", 0), "kind": "notify"})
        await self.drain()
        self.assertEqual([m for m in self.card.markers() if m in ("a", "n")], ["a", "n"])
        self.assertEqual(self.outbox(), [played("A", 0, "ended"), played("N", 0, "ended")])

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

    async def test_the_same_mute_state_again_changes_nothing(self):
        node = self.node
        node._on_message({"type": "voice.tts.mute", "muted": False})  # as sent on every connection
        node._on_message(audio("A", "a", 0, seconds=0.2))
        await asyncio.sleep(0.05)
        with mock.patch.object(node._speech, "set_muted", wraps=node._speech.set_muted) as applied, \
                mock.patch.object(node, "_tell_menu_bar") as menu:
            with self.assertNoLogs("voice-node", "INFO"):
                node._on_message({"type": "voice.tts.mute", "muted": False})
            applied.assert_not_called()
            await self.drain()
            self.assertEqual(self.outbox(), [played("A", 0, "ended")])  # it was not stopped
            node._on_message({"type": "voice.tts.mute", "muted": True})
            with self.assertNoLogs("voice-node", "INFO"):
                node._on_message({"type": "voice.tts.mute", "muted": True})
            applied.assert_called_once_with(True)
            menu.assert_called_once_with(menu_bar.state_line(True))
        self.assertTrue(node._speech.muted())

    async def test_a_menu_mute_without_a_connection_is_refused_and_the_checkbox_put_back(self):
        node = self.node
        node._ws_ready = False
        for muted, signum in ((False, menu_bar.MUTE_SIGNAL), (True, menu_bar.UNMUTE_SIGNAL)):
            with self.subTest(muted=muted):
                node.set_muted(muted)  # the state the server last sent
                with mock.patch.object(node, "_tell_menu_bar") as menu, \
                        self.assertLogs("voice-node", "WARNING"):
                    await self.signal(signum)
                self.assertEqual(node._speech.muted(), muted)
                menu.assert_called_once_with(menu_bar.state_line(muted))
                self.assertEqual(self.outbox(), [])  # nothing waits to override the server

    async def test_after_a_reconnect_the_node_takes_the_servers_mute_and_resends_none(self):
        node = self.node
        got: list[list[dict]] = []
        finished = asyncio.Event()

        async def server(ws):
            mine: list[dict] = []
            got.append(mine)
            mine.append(json.loads(await ws.recv()))  # ws.device-name
            mine.append(json.loads(await ws.recv()))  # subscribe voice-stream
            mine.append(json.loads(await ws.recv()))  # subscribe notifications
            if len(got) == 1:
                await ws.send(json.dumps({"type": "voice.tts.mute", "muted": False}))
                os.kill(os.getpid(), menu_bar.MUTE_SIGNAL)
                mine.append(json.loads(await ws.recv()))
                await ws.close()
                return
            await ws.send(json.dumps({"type": "voice.tts.mute", "muted": False}))
            await ws.send(json.dumps(audio("A", "a")))
            mine.append(json.loads(await ws.recv()))
            finished.set()
            await ws.wait_closed()

        real_sleep = asyncio.sleep

        async def no_backoff(seconds, *args):
            await real_sleep(0 if seconds == 5 else seconds, *args)

        async with websockets.serve(server, "127.0.0.1", 0) as srv:
            node.server_url = f"http://127.0.0.1:{srv.sockets[0].getsockname()[1]}"
            node._ws_ready = False
            node._running = True
            with mock.patch("voice_node.asyncio.sleep", no_backoff):
                listener = asyncio.create_task(node._ws_listener())
                try:
                    await asyncio.wait_for(finished.wait(), 5)
                finally:
                    node._running = False
                    listener.cancel()
                    await asyncio.gather(listener, return_exceptions=True)
        self.assertEqual(got[0][3], {"type": "voice.tts.mute", "muted": True})  # the click, once
        # The second connection: the node says nothing about the mute and plays, unmuted.
        self.assertEqual(
            [m["type"] for m in got[1]], ["ws.device-name", "subscribe", "subscribe", "voice.tts.played"]
        )
        self.assertEqual(got[1][3], played("A", 0, "ended"))
        self.assertFalse(node._speech.muted())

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

    async def test_a_reconnect_keeps_reports_and_drops_the_rest_the_mute_included(self):
        node = self.node
        queued = [
            played("A", 0, "ended"),
            {"type": "voice-stream.chunk", "audio": ""},
            {"type": "voice.tts.stop"},  # late, it would skip a different reply
            {"type": "voice.tts.mute", "muted": True},  # the server owns the mute
            {"type": "voice-stream.stop"},
            played("A", 1, "stopped"),
        ]
        for msg in queued:
            node._outbox.put_nowait(msg)
        node._drop_stale_outbox()
        self.assertEqual(self.outbox(), [queued[0], queued[5]])

    async def test_a_mute_whose_send_failed_is_not_sent_again(self):
        node = self.node
        node._unsent = {"type": "voice.tts.mute", "muted": True}
        node._drop_stale_outbox()
        self.assertEqual(self.outbox(), [])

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
            got.append(json.loads(await ws.recv()))  # subscribe voice-stream
            got.append(json.loads(await ws.recv()))  # subscribe notifications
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
        self.assertEqual(got[0]["type"], "ws.device-name")
        # One message per channel: the server refuses a whole subscribe for one unknown channel.
        self.assertEqual(got[1:3], [
            {"type": "subscribe", "channels": ["voice-stream"]},
            {"type": "subscribe", "channels": ["notifications"]},
        ])
        self.assertEqual(got[3:], [played("A", 0, "ended"), played("A", 1, "ended"), played("B", 0, "stopped")])

    async def test_the_menu_shows_the_volume_and_a_mute_that_came_from_the_server(self):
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
                expected = menu_bar.volume_line(100) + menu_bar.show_notifications_line(True) + b"".join(
                    menu_bar.state_line(muted) for muted in (True, False, True)
                )
                end = time.monotonic() + 3
                while time.monotonic() < end and (not heard.exists() or heard.read_bytes() != expected):
                    await asyncio.sleep(0.02)
                self.assertEqual(heard.read_bytes(), expected)
            finally:
                self.node._stop_menu_bar()

    async def test_the_node_takes_the_latest_volume_the_helper_writes_and_saves_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            saved = Path(tmp) / "node-volume"
            self.node.volume_file = saved
            # A drag, then noise, then the helper closes its end (it ended).
            script = (
                "import os, sys\n"
                "os.write(1, b'volume 80\\nvolume 55\\nvolume 30\\nnot a volume\\n')\n"
                "os.close(1)\n"
                "sys.stdin.buffer.read()\n"
            )
            with mock.patch.object(menu_bar, "helper_command", lambda _pid: [sys.executable, "-c", script]):
                self.node._start_menu_bar()
            try:
                fd = self.node._menu_bar_proc.stdout.fileno()
                end = time.monotonic() + 3
                while time.monotonic() < end and self.node.volume != 30:
                    await asyncio.sleep(0.02)
                self.assertEqual(self.node.volume, 30)
                self.assertAlmostEqual(self.node._player._gain, 0.09)
                self.assertEqual(load_volume(saved), 30)
                self.assertEqual(self.outbox(), [])  # the server never hears of the volume
                await asyncio.sleep(0.05)
                # The closed pipe is no longer watched: it would wake the loop for ever.
                self.assertFalse(asyncio.get_running_loop().remove_reader(fd))
            finally:
                self.node._stop_menu_bar()


class VolumeFileTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "voice" / "node-volume"

    def test_full_volume_when_none_is_saved(self):
        with self.assertNoLogs("voice-node", "WARNING"):
            self.assertEqual(load_volume(self.path), 100)

    def test_saves_and_loads(self):
        for percent in (0, 37, 100):
            save_volume(self.path, percent)
            self.assertEqual(load_volume(self.path), percent)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["node-volume"])

    def test_a_file_without_a_volume_means_full_volume(self):
        self.path.parent.mkdir()
        for content in ("", "loud", "101", "-1"):
            self.path.write_text(content)
            with self.subTest(content=content), self.assertLogs("voice-node", "WARNING"):
                self.assertEqual(load_volume(self.path), 100)

    def test_a_volume_that_cannot_be_saved_still_applies(self):
        self.path.parent.write_text("a file where the directory should be")
        node = VoiceNode("http://server", "node", "model", volume_file=None)
        node.volume_file = self.path
        with self.assertLogs("voice-node", "WARNING"):
            node.set_volume(40)
        self.assertEqual(node.volume, 40)
        self.assertAlmostEqual(node._player._gain, 0.16)

    def test_the_node_starts_at_the_saved_volume(self):
        save_volume(self.path, 25)
        node = VoiceNode("http://server", "node", "model", volume_file=self.path)
        self.assertEqual(node.volume, 25)
        self.assertAlmostEqual(node._player._gain, 0.0625)


class VolumeLineTest(unittest.TestCase):
    def test_a_line_round_trips(self):
        for percent in (0, 5, 100):
            line = menu_bar.volume_line(percent)
            self.assertEqual(line, f"volume {percent}\n".encode())
            self.assertEqual(menu_bar.parse_line(line.rstrip(b"\n")), ("volume", percent))

    def test_no_volume_line(self):
        for line in (b"", b"volume", b"volume 101", b"volume -3", b"volume x", b"volume 1.5",
                     b"loudness 3", b"volume 3 4"):
            with self.subTest(line=line):
                self.assertIsNone(menu_bar.parse_line(line))

    def test_the_slider_writes_each_new_whole_percent_once(self):
        read, write = os.pipe()
        self.addCleanup(os.close, read)
        self.addCleanup(os.close, write)
        menu = menu_bar.SpeechMenu(send=lambda _: None, write=menu_bar.line_sender(write))
        for value in (100.0, 99.6, 80.2, 79.8, 50.0, -1.0, 120.0):
            menu.set_volume(value)
        messages, closed = menu_bar.LineReader(read).read()
        self.assertEqual(messages, [("volume", 80), ("volume", 50), ("volume", 0), ("volume", 100)])
        self.assertFalse(closed)

class SpeechMenuTest(unittest.TestCase):
    def test_mute_is_a_checkbox_that_sends_its_state_and_stop_is_one_off(self):
        sent: list = []
        menu = menu_bar.SpeechMenu(send=sent.append, write=sent.append)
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
    """The helper's side of the pipe that carries the node's state."""

    def setUp(self):
        self.read, self.write = os.pipe()
        self.addCleanup(os.close, self.read)
        self.reader = menu_bar.LineReader(self.read)

    def state(self) -> dict:
        return menu_bar.read_node_state(self.reader)[0]

    def test_reads_the_latest_state_without_blocking(self):
        self.addCleanup(os.close, self.write)
        self.assertEqual(self.state(), {})
        os.write(self.write, menu_bar.state_line(True))
        self.assertEqual(self.state(), {"muted": True})
        self.assertEqual(self.state(), {})
        os.write(self.write, menu_bar.state_line(True) + menu_bar.volume_line(60) + menu_bar.state_line(False))
        self.assertEqual(self.state(), {"muted": False, "volume": 60})
        os.write(self.write, menu_bar.volume_line(20))
        self.assertEqual(self.state(), {"volume": 20})  # not a mute change

    def test_a_closed_pipe_reads_as_no_news(self):
        os.close(self.write)
        self.assertEqual(menu_bar.read_node_state(self.reader), ({}, []))
        self.assertEqual(self.reader.read(), ([], True))

    def test_showing_the_nodes_state_sends_nothing_back(self):
        os.close(self.write)
        sent: list = []
        menu = menu_bar.SpeechMenu(send=sent.append, write=sent.append)
        menu.show(True, 35)
        self.assertEqual((menu.muted, menu.volume, menu.icon(), sent), (True, 35, menu_bar.MUTED, []))
        menu.show(volume=40)
        self.assertEqual((menu.muted, menu.volume), (True, 40))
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
