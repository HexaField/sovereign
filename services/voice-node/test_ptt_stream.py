"""Tests for push-to-talk streaming. Run: python3 -m unittest test_ptt_stream"""

import sys
import types
import unittest
from unittest import mock

from voice_node import CHUNK_SAMPLES, VoiceNode


def fake_modules(node: VoiceNode, reads: int, on_read):
    """pyaudio + pynput stand-ins: the hotkey goes down at start and lifts after `reads` reads."""
    key = object()
    node._parse_hotkey = lambda _hotkey: [key]
    listener = {}

    class Listener:
        def __init__(self, on_press, on_release):
            listener.update(press=on_press, release=on_release)

        def start(self):
            listener["press"](key)

        def stop(self):
            pass

        def join(self):
            pass

    class Stream:
        n = 0

        def read(self, samples, exception_on_overflow=True):
            Stream.n += 1
            on_read(Stream.n)
            if Stream.n == reads:
                listener["release"](key)
                node._running = False
            return b"\x01\x00" * samples

        def stop_stream(self):
            pass

        def close(self):
            pass

    pyaudio = types.SimpleNamespace(paInt16=8, PyAudio=lambda: types.SimpleNamespace(
        open=lambda **_: Stream(), terminate=lambda: None))
    keyboard = types.SimpleNamespace(Listener=Listener)
    pynput = types.SimpleNamespace(keyboard=keyboard)
    return {"pyaudio": pyaudio, "pynput": pynput, "pynput.keyboard": keyboard}


def hold(reads: int, on_read=lambda n, node: None, node: VoiceNode | None = None):
    """Hold the hotkey for `reads` frames on a connected node; return (ws messages, uploads)."""
    node = node or VoiceNode("http://server", "node", "model", push_to_talk=True, hotkey="right_cmd")
    node._running = True
    node._ws_gen = 1
    node._ws_ready = True
    sent: list[dict] = []
    uploads: list[list] = []
    # A ws send carries its message; the speech hold and release run as they are.
    loop = types.SimpleNamespace(call_soon_threadsafe=lambda fn, *args: sent.append(args[0]) if args else fn())
    node._send_frames = lambda frames, _loop: uploads.append(frames)
    with mock.patch.dict(sys.modules, fake_modules(node, reads, lambda n: on_read(n, node))):
        node._ptt_loop(loop)
    return [m["type"] for m in sent], uploads


class PushToTalkStreamTest(unittest.TestCase):
    def test_streams_the_hold_and_stops_on_release(self):
        types_, uploads = hold(4)
        self.assertEqual(types_, ["ws.active", "voice-stream.start"] + ["voice-stream.chunk"] * 4 + ["voice-stream.stop"])
        self.assertEqual(uploads, [])

    def test_uploads_the_whole_hold_when_the_connection_drops_mid_hold(self):
        def drop(n, node):
            if n == 3:
                node._ws_ready = False

        types_, uploads = hold(5, drop)
        self.assertEqual(types_, ["ws.active", "voice-stream.start"] + ["voice-stream.chunk"] * 2)
        self.assertEqual(len(uploads), 1)
        self.assertEqual(len(uploads[0]), 5)
        self.assertEqual(len(uploads[0][0]), CHUNK_SAMPLES * 2)

    def test_uploads_when_a_reconnect_lands_mid_hold(self):
        def reconnect(n, node):
            if n == 2:
                node._ws_gen += 1

        types_, uploads = hold(4, reconnect)
        self.assertNotIn("voice-stream.stop", types_)
        self.assertEqual(len(uploads[0]), 4)

    def test_uploads_when_the_server_turns_out_to_lack_voice_stream(self):
        def refuse(n, node):
            if n == 1:
                node._can_stream = False

        types_, uploads = hold(3, refuse)
        self.assertEqual(types_, ["ws.active", "voice-stream.start"])
        self.assertEqual(len(uploads[0]), 3)

    def test_speech_is_held_while_the_hotkey_is_down(self):
        node = VoiceNode("http://server", "node", "model", push_to_talk=True, hotkey="right_cmd")
        during: list[tuple[bool, bool]] = []
        hold(2, lambda n, nd: during.append((nd._silence.is_set(), nd._speech.held())), node)
        self.assertEqual(during, [(True, True), (True, True)])
        self.assertFalse(node._silence.is_set())
        self.assertFalse(node._speech.held())

    def test_the_key_press_cuts_the_player_before_the_loop_runs(self):
        node = VoiceNode("http://server", "node", "model", push_to_talk=True, hotkey="right_cmd")
        cuts: list[bool] = []
        node._player.cut = lambda: cuts.append(node._silence.is_set())
        node._running = True
        # A loop too busy to run anything: only the keyboard thread acts.
        loop = types.SimpleNamespace(call_soon_threadsafe=lambda fn, *args: None)
        node._send_frames = lambda frames, _loop: None
        with mock.patch.dict(sys.modules, fake_modules(node, 1, lambda n: None)):
            node._ptt_loop(loop)
        self.assertEqual(cuts, [True])

    def test_speech_holds_while_another_connection_on_the_device_captures(self):
        node = VoiceNode("http://server", "node", "model", push_to_talk=True, hotkey="right_cmd")
        node._remote_capture = True  # the browser's in-thread mic, told by voice-stream.capture
        node._update_hold()
        self.assertTrue(node._silence.is_set() and node._speech.held())
        hold(1, node=node)  # push-to-talk pressed and released during it: still held
        self.assertTrue(node._silence.is_set() and node._speech.held())
        node._remote_capture = False
        node._update_hold()
        self.assertFalse(node._silence.is_set() or node._speech.held())


if __name__ == "__main__":
    unittest.main()
