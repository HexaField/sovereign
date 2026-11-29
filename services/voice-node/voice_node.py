#!/usr/bin/env python3
"""Sovereign voice node — always-on wake word detection + audio pipe.

Runs on Raspberry Pi, macOS, or any Linux box with a microphone.
Listens for the configured wake word, captures speech after detection,
sends it to Sovereign for transcription, and plays back TTS responses
from Sovereign via WebSocket. It also follows Sovereign's notifications: on
macOS the menu bar helper shows them as banners and lists the unread ones;
elsewhere the node logs them.

The wake phrase depends on which model the user trained. Each Sovereign
instance trains its own wake word matching the assistant name.

Architecture:
    Mic → OpenWakeWord (wake detect) → VAD capture → POST /api/voice/transcribe
    WS ← tts.play events (filtered by deviceId) → speaker playback
    WS ← notification.new / notification.read → menu bar helper (banner, unread list)

Usage:
    .venv/bin/python voice_node.py --server http://<sovereign-host>:5801
"""
import argparse
import asyncio
import base64
import io
import json
import logging
import os
import platform
import struct
import sys
import threading
import time
import uuid
import wave
import webbrowser
from pathlib import Path

import aiohttp
import numpy as np

from audio_out import GaplessPlayer, PyAudioOutput, decode_wav
from menu_bar import FULL_VOLUME, RECENT_LIMIT
from notifications import Unread, fetch_unread, mark_read, parse_notification, thread_url
from tts_queue import SpeechQueue

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [voice-node] %(message)s",
)
log = logging.getLogger("voice-node")

# Audio constants
SAMPLE_RATE = 16000
CHANNELS = 1
CHUNK_SAMPLES = 1280  # 80ms frames (OpenWakeWord expects this)
FORMAT_WIDTH = 2  # 16-bit PCM

# Push-to-talk sends long speech in segments of this length (keys still held).
PTT_SEGMENT_S = 120.0

# How long to wait before fetching the unread notifications again after a failure.
UNREAD_RETRY_S = 30.0

# Messages still worth sending after a reconnect: how clips ended. The rest belongs to the
# dead connection (microphone audio), or would act late (a stop would skip a different
# reply; a mute would override the server, which owns it and sends it to a new connection).
KEPT_ACROSS_CONNECTIONS = ("voice.tts.played",)


def _cue_wav() -> bytes:
    """Two short rising tones (660 Hz, 880 Hz): one reply ends, another follows."""
    rate = 24000
    t = np.arange(int(rate * 0.09)) / rate
    fade = np.minimum(1, np.minimum(t, t[::-1]) / 0.01)
    gap = np.zeros(int(rate * 0.02))
    tail = np.zeros(int(rate * 0.25))
    tones = [0.25 * np.sin(2 * np.pi * f * t) * fade for f in (660, 880)]
    pcm = (np.concatenate([tones[0], gap, tones[1], tail]) * 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


CUE_WAV = _cue_wav()

# Device ID — persisted across restarts
DEVICE_ID_FILE = Path.home() / ".sovereign" / "data" / "voice" / "node-device-id"
# Playback volume (0–100), set with the menu bar slider — persisted across restarts
VOLUME_FILE = DEVICE_ID_FILE.with_name("node-volume")
# "Show notifications" (on or off), the menu bar checkbox — persisted across restarts
NOTIFICATIONS_FILE = DEVICE_ID_FILE.with_name("node-notifications")


def get_or_create_device_id() -> str:
    """Return a stable device ID, creating one on first run."""
    DEVICE_ID_FILE.parent.mkdir(parents=True, exist_ok=True)
    if DEVICE_ID_FILE.exists():
        return DEVICE_ID_FILE.read_text().strip()
    device_id = f"voice-node-{platform.node()}-{uuid.uuid4().hex[:8]}"
    DEVICE_ID_FILE.write_text(device_id)
    log.info("Generated device ID: %s", device_id)
    return device_id

def load_volume(path: Path) -> int:
    """The saved volume in percent; full volume when none is saved or the file is no volume."""
    try:
        percent = int(path.read_text())
        if 0 <= percent <= FULL_VOLUME:
            return percent
        log.warning("Ignoring the saved volume %d: not in 0–100", percent)
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as e:
        log.warning("Cannot read the saved volume: %s", e)
    return FULL_VOLUME


def save_volume(path: Path, percent: int):
    save_setting(path, str(percent))


def load_show_notifications(path: Path) -> bool:
    """The saved \"Show notifications\"; on when none is saved or the file says neither."""
    try:
        saved = path.read_text().strip()
        if saved in ("on", "off"):
            return saved == "on"
        log.warning("Ignoring the saved notification setting %r: not on or off", saved[:20])
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as e:
        log.warning("Cannot read the saved notification setting: %s", e)
    return True


def save_setting(path: Path, value: str):
    """Write a setting file whole: a node killed mid-write keeps the old one."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_name(path.name + ".tmp")
        partial.write_text(f"{value}\n")
        os.replace(partial, path)
    except OSError as e:
        log.warning("Cannot save %s: %s", path.name, e)


def find_wake_model(model_path: str | None) -> str:
    """Resolve the wake word model path.

    Search order:
      1. Explicit --model argument or WAKE_MODEL env var
      2. ~/.sovereign/data/voice/wake_word.onnx (installed by train.py)
      3. Any .onnx file in the wake-word training output directory
      4. Bundled 'hey_mycroft' fallback for development
    """
    if model_path and os.path.exists(model_path):
        return model_path

    # Standard installed location (train.py --step install writes here)
    installed = Path.home() / ".sovereign" / "data" / "voice" / "wake_word.onnx"
    if installed.exists():
        return str(installed)

    # Check training output for any trained model
    training_dir = Path(__file__).parent.parent / "wake-word" / "training_output"
    if training_dir.exists():
        onnx_files = list(training_dir.glob("*.onnx"))
        if onnx_files:
            chosen = onnx_files[0]
            log.info("Using trained model from build output: %s", chosen.name)
            return str(chosen)

    # Download a pre-trained fallback model for development
    log.warning(
        "No custom wake word model found — downloading 'hey_jarvis' pre-trained model. "
        "Train a custom model via: services/wake-word/train.py --config <your_config>.yaml"
    )
    fallback = Path.home() / ".sovereign" / "data" / "voice" / "wake_word.onnx"
    fallback.parent.mkdir(parents=True, exist_ok=True)
    if not fallback.exists():
        # Use openwakeword's built-in downloader (models hosted on GitHub Releases)
        try:
            from openwakeword.utils import download_models

            model_dir = str(fallback.parent)
            log.info("Downloading pre-trained models via openwakeword to %s", model_dir)
            download_models(model_names=["hey_jarvis"], target_directory=model_dir)

            # The downloader saves as hey_jarvis_v0.1.onnx — symlink to generic name
            downloaded = fallback.parent / "hey_jarvis_v0.1.onnx"
            if downloaded.exists() and not fallback.exists():
                import shutil

                shutil.copy2(str(downloaded), str(fallback))
                log.info("Fallback model ready at %s", fallback)
            elif not downloaded.exists():
                raise FileNotFoundError(f"Expected {downloaded} after download")
        except Exception as e:
            log.error("openwakeword download failed: %s — trying direct URL", e)
            # Direct fallback from GitHub Releases
            import urllib.request

            url = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/hey_jarvis_v0.1.onnx"
            log.info("Downloading from %s", url)
            try:
                urllib.request.urlretrieve(url, str(fallback))
                log.info("Fallback model saved to %s", fallback)
            except Exception as e2:
                log.error("Direct download also failed: %s", e2)
                log.error(
                    "No wake word model available. Supply one via --model "
                    "or train a custom model."
                )
                sys.exit(1)
    return str(fallback)


def ensure_preprocessor_models():
    """Download openwakeword's required preprocessor models if missing.

    openwakeword v0.6+ no longer bundles melspectrogram.onnx and the
    embedding model. They must exist in the package's resources/models
    directory before any Model() can load.

    Calls download_models with a dummy name so that only the feature
    extraction and VAD models get fetched (those always download),
    without pulling every wake word model.
    """
    try:
        import openwakeword

        models_dir = Path(openwakeword.__file__).parent / "resources" / "models"
        melspec = models_dir / "melspectrogram.onnx"

        if melspec.exists():
            return  # Already present

        log.info("Downloading openwakeword preprocessor models (first run)...")
        from openwakeword.utils import download_models

        # Pass a single model name — the function always fetches feature +
        # VAD models regardless, so we avoid downloading all wake words.
        download_models(
            model_names=["hey_jarvis"],
            target_directory=str(models_dir),
        )
        log.info("Preprocessor models ready in %s", models_dir)
    except Exception as e:
        log.error("Failed to download preprocessor models: %s", e)
        raise


class VoiceNode:
    """Main voice node — wake word detection, capture, and playback."""

    def __init__(
        self,
        server_url: str,
        device_id: str,
        model_path: str,
        threshold: float = 0.5,
        silence_timeout: float = 1.5,
        max_capture: float = 30.0,
        input_device: int | None = None,
        push_to_talk: bool = False,
        hotkey=None,
        device_name: str | None = None,
        menu_bar: bool = False,
        volume_file: Path | None = None,
        notifications_file: Path | None = None,
    ):
        self.server_url = server_url.rstrip("/")
        self.device_id = device_id
        self.device_name = device_name or platform.node()
        self.model_path = model_path
        self.threshold = threshold
        self.silence_timeout = silence_timeout
        self.max_capture = max_capture
        self.input_device = input_device
        self.push_to_talk = push_to_talk
        self.hotkey = hotkey
        self._running = False
        # Push-to-talk streams over the WebSocket while it stays connected and
        # the server offers voice-stream; otherwise it uploads on release.
        self._ws_ready = False
        self._can_stream = True
        # Counts connections: a stream started on one connection dies with it.
        self._ws_gen = 0
        # Messages for the WebSocket, sent in order by one task.
        self._outbox: asyncio.Queue = asyncio.Queue()
        # The message a send failed on: it goes first on the next connection.
        self._unsent: dict | None = None
        # One POST at a time: segments of one long PTT message arrive in order.
        self._send_lock = asyncio.Lock()
        # macOS: run the menu bar helper (menu_bar.py) as a child process while the node runs.
        self.menu_bar = menu_bar
        self._menu_bar_proc = None
        self._menu_bar_reader = None
        # The server's unread notifications, and whether this machine shows banners for new ones.
        self._unread = Unread()
        self.notifications_file = notifications_file
        self.show_notifications = load_show_notifications(notifications_file) if notifications_file else True
        # Tasks started by a menu click; asyncio keeps only weak references to them.
        self._tasks: set[asyncio.Task] = set()
        # Speech holds while push-to-talk is down or another connection under this device
        # name captures speech (the server's voice-stream.capture), so it never plays into a mic.
        self._ptt_down = False
        self._remote_capture = False
        # Set while speech holds: playback stops at once and waits (see SpeechQueue.hold).
        self._silence = threading.Event()
        # One output stream, held open while speech plays (audio_out.py).
        self._player = GaplessPlayer(PyAudioOutput, silence=self._silence)
        # The playback volume stays on this node; without a file it is not kept.
        self.volume_file = volume_file
        self.volume = load_volume(volume_file) if volume_file else FULL_VOLUME
        self._player.set_volume(self.volume)
        self._speech = SpeechQueue(self._player, decode_wav(CUE_WAV), report=self._report)
        # Fallback reply ids (thread + kind) for a server that sends no utterance id.
        self._fallback_ids: dict[str, str] = {}

    async def run(self):
        """Main event loop."""
        self._running = True
        log.info("Voice node starting")
        log.info("  Server:      %s", self.server_url)
        log.info("  Device ID:   %s", self.device_id)
        log.info("  Device name: %s", self.device_name)
        log.info("  Model:       %s", self.model_path)
        log.info("  Threshold:   %.2f", self.threshold)

        # Signals first: the menu bar helper sends them as soon as it shows the menu.
        self.handle_speech_signals(asyncio.get_running_loop())
        if self.menu_bar:
            self._start_menu_bar()

        # Start WebSocket listener for TTS playback in background
        ws_task = asyncio.create_task(self._ws_listener())

        # Run the appropriate activation loop (both block in a thread)
        try:
            if self.push_to_talk:
                await asyncio.to_thread(self._ptt_loop, asyncio.get_event_loop())
            else:
                await asyncio.to_thread(self._detection_loop)
        except KeyboardInterrupt:
            log.info("Shutting down...")
        finally:
            self._running = False
            self._stop_menu_bar()
            ws_task.cancel()
            try:
                await ws_task
            except asyncio.CancelledError:
                pass
            self._player.close()

    def _detection_loop(self):
        """Synchronous loop: listen for wake word, capture, send."""
        import pyaudio
        from openwakeword.model import Model

        # Ensure preprocessor models exist (melspectrogram + embedding)
        ensure_preprocessor_models()

        # Load wake word model
        oww = Model(wakeword_models=[self.model_path], inference_framework="onnx")

        # Model names register in oww.models at construction time.
        # prediction_buffer only populates after the first predict() call.
        model_names = list(oww.models.keys())
        log.info("Wake word models loaded: %s", model_names)

        if not model_names:
            log.error("No wake word models registered — check model file.")
            return

        pa = pyaudio.PyAudio()
        stream = pa.open(
            format=pyaudio.paInt16,
            channels=CHANNELS,
            rate=SAMPLE_RATE,
            input=True,
            frames_per_buffer=CHUNK_SAMPLES,
            input_device_index=self.input_device,
        )
        log.info("Microphone stream open — listening for wake word...")

        try:
            while self._running:
                audio_bytes = stream.read(CHUNK_SAMPLES, exception_on_overflow=False)
                audio_np = np.frombuffer(audio_bytes, dtype=np.int16)

                # Feed to wake word model
                oww.predict(audio_np)

                # Check all model scores
                for name in model_names:
                    score = oww.prediction_buffer[name][-1]
                    if score >= self.threshold:
                        log.info("Wake word detected! (model=%s, score=%.3f)", name, score)
                        oww.reset()  # Clear buffer to avoid re-trigger

                        # Capture speech after wake word
                        captured = self._capture_speech(stream)
                        if captured:
                            # Send to Sovereign in a new thread
                            asyncio.run_coroutine_threadsafe(
                                self._send_audio(captured),
                                asyncio.get_event_loop(),
                            )
        finally:
            stream.stop_stream()
            stream.close()
            pa.terminate()

    @staticmethod
    def _parse_hotkey(key_str: str):
        """Parse a hotkey string into a list of pynput Key objects.

        Supports single keys and combos joined with '+':
            right_cmd          → [Key.cmd_r]
            left_cmd+right_cmd → [Key.cmd_l, Key.cmd_r]
            ctrl+left_alt+left_cmd → [Key.ctrl, Key.alt_l, Key.cmd_l]

        Key names: right_cmd, left_cmd, cmd, right_alt, left_alt, alt,
        right_ctrl, left_ctrl, ctrl, f1–f20.
        """
        import pynput.keyboard

        key_map = {
            "right_cmd": pynput.keyboard.Key.cmd_r,
            "left_cmd": pynput.keyboard.Key.cmd_l,
            "cmd": pynput.keyboard.Key.cmd,
            "right_alt": pynput.keyboard.Key.alt_r,
            "left_alt": pynput.keyboard.Key.alt_l,
            "alt": pynput.keyboard.Key.alt,
            "right_ctrl": pynput.keyboard.Key.ctrl_r,
            "left_ctrl": pynput.keyboard.Key.ctrl_l,
            "ctrl": pynput.keyboard.Key.ctrl,
        }

        parts = [p.lower().strip() for p in key_str.split("+")]
        result = []
        for part in parts:
            if part in key_map:
                result.append(key_map[part])
            elif part.startswith("f") and part[1:].isdigit():
                num = int(part[1:])
                if 1 <= num <= 20:
                    result.append(getattr(pynput.keyboard.Key, f"f{num}"))
                else:
                    raise ValueError(f"Unsupported function key: {part}")
            else:
                raise ValueError(f"Unsupported hotkey component: {part}")

        if not result:
            raise ValueError(f"Empty hotkey: {key_str}")
        return result

    def _ptt_loop(self, loop):
        """Push-to-talk loop: hold hotkey combo to record, release to send.

        Runs in a worker thread via asyncio.to_thread. The `loop` argument
        holds the asyncio event loop for scheduling async sends.

        With the WebSocket up, audio streams as voice-stream chunks while
        the keys stay held: the server shows the live text as a draft in the
        presence thread and sends the message there on release. Without
        it, the node uploads the recording on release (in segments of
        max_capture seconds).

        Supports single keys and combos. For combos, all keys must stay
        held to keep recording. Releasing any combo key stops capture.
        """
        import pyaudio
        import pynput.keyboard

        target_keys = set(self._parse_hotkey(self.hotkey))
        log.info("Push-to-talk mode — hold [%s] to speak", self.hotkey)

        pa = pyaudio.PyAudio()
        recording = False
        frames = []
        held_keys = set()  # Track which combo keys stay held

        def _on_press(k):
            nonlocal recording, frames
            if k in target_keys:
                held_keys.add(k)
                # Start recording when all combo keys appear held
                if held_keys >= target_keys and not recording:
                    recording = True
                    frames = []
                    self._ptt_down = True
                    self._silence.set()
                    loop.call_soon_threadsafe(self._update_hold)
                    self._player.cut()  # now, however busy the loop is
                    log.info("Recording...")

        def _on_release(k):
            nonlocal recording
            if k in target_keys:
                held_keys.discard(k)
                # Stop recording when any combo key lifts
                if recording:
                    recording = False
                    self._ptt_down = False
                    loop.call_soon_threadsafe(self._update_hold)

        listener = pynput.keyboard.Listener(
            on_press=_on_press,
            on_release=_on_release,
        )
        listener.start()

        try:
            while self._running:
                if recording:
                    # The user is at this device: it becomes the device the server
                    # speaks notifications on.
                    self._ws_send(loop, {"type": "ws.active"})
                    gen = self._ws_gen
                    streaming = self._stream_alive(gen)
                    if streaming:
                        self._ws_send(loop, {
                            "type": "voice-stream.start",
                            "format": "pcm16",
                            "sampleRate": SAMPLE_RATE,
                            "deliver": "presence",
                        })
                    # Open mic only while key held — no orange dot otherwise
                    try:
                        stream = pa.open(
                            format=pyaudio.paInt16,
                            channels=CHANNELS,
                            rate=SAMPLE_RATE,
                            input=True,
                            frames_per_buffer=CHUNK_SAMPLES,
                            input_device_index=self.input_device,
                        )
                        while recording and self._running:
                            audio_bytes = stream.read(
                                CHUNK_SAMPLES, exception_on_overflow=False
                            )
                            # Kept while streaming too: if the stream breaks mid-hold
                            # (connection lost, server without voice-stream), the
                            # whole recording uploads on release instead.
                            frames.append(audio_bytes)
                            if streaming and not self._stream_alive(gen):
                                log.warning("Push-to-talk stream lost — uploading on release")
                                streaming = False
                            if streaming:
                                self._ws_send(loop, {
                                    "type": "voice-stream.chunk",
                                    "audio": base64.b64encode(audio_bytes).decode(),
                                })
                                continue
                            # Long speech: send this segment and keep recording,
                            # so transcription stays inside the server timeout
                            # and nothing said while the keys stay held gets lost.
                            if len(frames) * CHUNK_SAMPLES / SAMPLE_RATE >= self.max_capture:
                                segment, frames = frames, []
                                self._send_frames(segment, loop)
                        stream.stop_stream()
                        stream.close()
                    except Exception as e:
                        log.error("Mic error during PTT capture: %s", e)
                        recording = False

                    # Key released — send what remains
                    if streaming:
                        self._ws_send(loop, {"type": "voice-stream.stop"})
                        log.info("Push-to-talk stream ended")
                        frames = []
                    elif frames:
                        segment, frames = frames, []
                        self._send_frames(segment, loop)
                else:
                    time.sleep(0.05)
        finally:
            listener.stop()
            listener.join()
            pa.terminate()

    def _stream_alive(self, gen: int) -> bool:
        """True while connection `gen` stays up and the server takes voice-stream."""
        return self._ws_ready and self._can_stream and self._ws_gen == gen

    def _ws_send(self, loop, msg: dict):
        """Queue a WebSocket message from the PTT thread; one task sends them in order."""
        loop.call_soon_threadsafe(self._outbox.put_nowait, msg)

    async def _send_outbox(self, ws):
        while True:
            msg = await self._outbox.get()
            try:
                await ws.send(json.dumps(msg))
            except Exception:
                self._unsent = msg
                raise

    def _drop_stale_outbox(self):
        """Before a new connection sends: keep, in order, only what KEPT_ACROSS_CONNECTIONS names."""
        waiting = [self._unsent] if self._unsent else []
        self._unsent = None
        while not self._outbox.empty():
            waiting.append(self._outbox.get_nowait())
        for msg in waiting:
            if msg["type"] in KEPT_ACROSS_CONNECTIONS:
                self._outbox.put_nowait(msg)

    def _send_frames(self, frames: list, loop):
        """Encode PTT frames and queue them for transcription (from the PTT thread)."""
        captured = self._encode_and_capture(frames)
        if not captured:
            return
        log.info(
            "Captured %.1fs (%.1f KB) — sending",
            len(frames) * CHUNK_SAMPLES / SAMPLE_RATE,
            len(captured) / 1024,
        )
        asyncio.run_coroutine_threadsafe(self._send_audio(captured), loop)

    def _encode_and_capture(self, frames: list) -> bytes | None:
        """Encode collected frames as WAV bytes (standalone, no stream needed)."""
        if not frames:
            return None

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(CHANNELS)
            wf.setsampwidth(FORMAT_WIDTH)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(b"".join(frames))
        return buf.getvalue()

    def _capture_speech(self, stream) -> bytes | None:
        """Record audio after wake word until silence or max duration."""
        log.info("Capturing speech...")
        frames = []
        silence_start = None
        capture_start = time.time()

        while self._running:
            elapsed = time.time() - capture_start
            if elapsed >= self.max_capture:
                log.info("Max capture duration reached (%.1fs)", self.max_capture)
                break

            audio_bytes = stream.read(CHUNK_SAMPLES, exception_on_overflow=False)
            frames.append(audio_bytes)

            # Simple energy-based VAD
            audio_np = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32)
            rms = np.sqrt(np.mean(audio_np**2))

            if rms < 300:  # Silence threshold
                if silence_start is None:
                    silence_start = time.time()
                elif time.time() - silence_start >= self.silence_timeout:
                    log.info(
                        "Silence detected after %.1fs — capture complete (%.1fs total)",
                        self.silence_timeout,
                        elapsed,
                    )
                    break
            else:
                silence_start = None

        if not frames:
            return None

        # Encode as WAV
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(CHANNELS)
            wf.setsampwidth(FORMAT_WIDTH)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(b"".join(frames))
        return buf.getvalue()

    async def _send_audio(self, wav_data: bytes):
        """POST captured audio to Sovereign for transcription."""
        url = f"{self.server_url}/api/voice/transcribe"
        # The user spoke here: this device becomes the one the server speaks notifications on.
        self._outbox.put_nowait({"type": "ws.active"})
        log.info("Sending %.1f KB audio to %s", len(wav_data) / 1024, url)

        try:
            # Disable TLS verification for Tailscale Serve's internal certs
            async with self._send_lock, aiohttp.ClientSession(
                connector=aiohttp.TCPConnector(ssl=False)
            ) as session:
                form = aiohttp.FormData()
                form.add_field(
                    "audio",
                    wav_data,
                    filename="capture.wav",
                    content_type="audio/wav",
                )
                form.add_field("deviceId", self.device_id)
                form.add_field("deviceName", self.device_name)

                # Whisper runs at about 0.2x real time: a 120 s segment takes ~25 s.
                # The server allows 120 s; wait a little longer than that.
                async with session.post(url, data=form, timeout=aiohttp.ClientTimeout(total=150)) as resp:
                    if resp.status == 200:
                        result = await resp.json()
                        log.info("Transcription: %s", result.get("text", "(empty)"))
                    else:
                        body = await resp.text()
                        log.warning("Transcription failed: %d %s", resp.status, body[:200])
        except Exception as e:
            log.error("Send failed: %s", e)

    async def _ws_listener(self):
        """Maintain a WebSocket connection for TTS playback and notification events."""
        import ssl
        import websockets

        ws_url = self.server_url.replace("http://", "ws://").replace("https://", "wss://")
        ws_url += "/ws"

        # Disable TLS verification for Tailscale Serve's internal certs
        ssl_ctx = None
        if ws_url.startswith("wss://"):
            ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            ssl_ctx.check_hostname = False
            ssl_ctx.verify_mode = ssl.CERT_NONE

        while self._running:
            try:
                log.info("Connecting WebSocket to %s", ws_url)
                async with websockets.connect(ws_url, ssl=ssl_ctx) as ws:
                    # Announce device name — TTS routes by name (same protocol
                    # as Android/web clients). "client" makes this node the
                    # speaker over browser tabs that share the name.
                    await ws.send(json.dumps({
                        "type": "ws.device-name",
                        "deviceName": self.device_name,
                        "deviceId": self.device_id,
                        "client": "voice-node",
                    }))
                    log.info("WebSocket connected — announced as '%s', listening for TTS events", self.device_name)
                    # Push-to-talk streams on this channel; drop what a dead connection left.
                    await ws.send(json.dumps({"type": "subscribe", "channels": ["voice-stream"]}))
                    await ws.send(json.dumps({"type": "subscribe", "channels": ["notifications"]}))
                    self._drop_stale_outbox()
                    self._can_stream = True
                    self._ws_gen += 1
                    self._ws_ready = True
                    sender = asyncio.create_task(self._send_outbox(ws))
                    # The events carry only changes: fetch what is unread now.
                    loader = asyncio.create_task(self._load_unread())
                    try:
                        async for raw in ws:
                            try:
                                msg = json.loads(raw)
                            except json.JSONDecodeError:
                                continue

                            self._on_message(msg)
                    finally:
                        self._ws_ready = False
                        sender.cancel()
                        loader.cancel()
                        # No capture news without the server: do not stay silent on a stale "on".
                        self._remote_capture = False
                        self._update_hold()
                        # A send that failed has left its message in _unsent; take its error here.
                        await asyncio.gather(sender, loader, return_exceptions=True)

            except asyncio.CancelledError:
                raise
            except Exception as e:
                if self._running:
                    log.warning("WebSocket disconnected: %s — reconnecting in 5s", e)
                    await asyncio.sleep(5)

    def _on_message(self, msg: dict):
        """Handle one message from the server."""
        msg_type = msg.get("type")
        # voice.tts.audio — from the voice-response pipeline
        # (ack and summary TTS, routed by sendToDeviceName)
        if msg_type == "voice.tts.audio":
            self._play_audio(msg)
        # Legacy tts.play — kept for backward compat
        elif msg_type == "tts.play":
            target = msg.get("deviceId")
            if target and target != self.device_id:
                return
            self._play_audio(msg)
        # Speech stopped on this device name ("Stop speaking" here, in a tab or on another player).
        elif msg_type == "voice.tts.stop":
            log.info("Speech stopped from Sovereign")
            self.stop_speech()
        # Speech muted or unmuted on this device name elsewhere. Not sent back.
        elif msg_type == "voice.tts.mute":
            self.set_muted(bool(msg.get("muted")))
        elif msg_type == "notification.new":
            self._on_notification(msg)
        elif msg_type == "notification.read":
            if isinstance(msg.get("ids"), list) and self._unread.read(msg["ids"]):
                self._show_unread()
        elif msg_type == "voice-stream.capture":
            self._remote_capture = bool(msg.get("active"))
            self._update_hold()
        elif msg_type == "voice-stream.transcript" and msg.get("final"):
            log.info("Transcription: %s", msg.get("text") or "(empty)")
        elif msg_type == "voice-stream.error":
            log.warning("Streaming STT error: %s", msg.get("message"))
        # A server without streaming STT: upload on release instead. The message names what
        # the server did not know; an unknown speech report says nothing about streaming.
        elif (
            msg_type == "error"
            and msg.get("code") in ("UNKNOWN_CHANNEL", "UNKNOWN_TYPE")
            and "voice-stream" in str(msg.get("message"))
        ):
            log.warning("Server has no voice-stream (%s) — push-to-talk will upload", msg.get("message"))
            self._can_stream = False

    def stop_speech(self):
        """Stop the clip that plays now and drop the queue, with late chunks of those replies."""
        self._speech.stop()

    def set_muted(self, muted: bool):
        """Mute: stop now and drop new speech until unmuted. Unmute plays no backlog.

        The same state again changes nothing: the server sends it on every connection.
        """
        if muted == self._speech.muted():
            return
        import menu_bar

        log.info("Speech %s", "muted" if muted else "unmuted")
        self._speech.set_muted(muted)
        self._tell_menu_bar(menu_bar.state_line(muted))

    def set_volume(self, percent: int):
        """Play at `percent` (0–100), from now on and after a restart."""
        if percent == self.volume:
            return
        self.volume = percent
        self._player.set_volume(percent)
        if self.volume_file:
            save_volume(self.volume_file, percent)

    def handle_speech_signals(self, loop: asyncio.AbstractEventLoop):
        """Take the menu bar helper's signals on `loop` (also usable by hand: kill -USR1 <pid>).

        menu_bar.STOP_SIGNAL stops speaking; MUTE_SIGNAL and UNMUTE_SIGNAL set the mute.
        Stop and mute go to the server too; a mute change needs the connection. The helper
        sends the state it shows, never a toggle, and the node tells it every mute change
        (_tell_menu_bar), so the two cannot drift.
        """
        import menu_bar

        loop.add_signal_handler(menu_bar.STOP_SIGNAL, self._stop_from_menu)
        loop.add_signal_handler(menu_bar.MUTE_SIGNAL, self._mute_from_menu, True)
        loop.add_signal_handler(menu_bar.UNMUTE_SIGNAL, self._mute_from_menu, False)

    def _stop_from_menu(self):
        log.info("Speech stopped from the menu bar")
        # Before the "stopped" reports that follow: they could finish the reply on the
        # server, and a stop that came after them would skip the next one.
        self._outbox.put_nowait({"type": "voice.tts.stop"})
        self.stop_speech()

    def _mute_from_menu(self, muted: bool):
        import menu_bar

        if not self._ws_ready:
            # The server owns the mute and sends its own state to the next connection, so a
            # change made now would be lost. Refuse it, and put the checkbox back.
            log.warning("Not connected to Sovereign — mute left as it was")
            self._tell_menu_bar(menu_bar.state_line(self._speech.muted()))
            return
        # Before the "stopped" reports, so the server knows why the clips stopped.
        self._outbox.put_nowait({"type": "voice.tts.mute", "muted": muted})
        self.set_muted(muted)

    def _tell_menu_bar(self, line: bytes):
        """Write lines (see menu_bar.parse_line) to the helper, if it runs."""
        proc = self._menu_bar_proc
        if proc is None or proc.stdin is None:
            return
        try:
            proc.stdin.write(line)
            proc.stdin.flush()
        except (OSError, ValueError) as e:
            log.warning("Menu bar helper did not take the node's state: %s", e)

    def _read_menu_bar(self):
        """Take what the helper wrote. Of the volumes that wait, the latest counts."""
        messages, closed = self._menu_bar_reader.read()
        if closed:
            asyncio.get_running_loop().remove_reader(self._menu_bar_reader.fd)
        volume = None
        for name, value in messages:
            if name == "volume":
                volume = value
            elif name == "show_notifications":
                self.set_show_notifications(value)
            elif name == "open":
                self._start_task(self._open_notification(value))
            elif name == "read_all":
                self._start_task(self._mark_read(self._unread.ids()))
        if volume is not None:
            self.set_volume(volume)

    def _start_menu_bar(self):
        """Start the helper, listen to it and show it the saved settings. Call on the asyncio loop."""
        import menu_bar

        try:
            proc = self._menu_bar_proc = menu_bar.start_helper(os.getpid())
            log.info("Menu bar helper started (pid %d)", proc.pid)
        except Exception as e:
            log.warning("Menu bar helper did not start: %s — running without the menu", e)
            return
        self._menu_bar_reader = menu_bar.LineReader(proc.stdout.fileno())
        asyncio.get_running_loop().add_reader(self._menu_bar_reader.fd, self._read_menu_bar)
        self._tell_menu_bar(
            menu_bar.volume_line(self.volume) + menu_bar.show_notifications_line(self.show_notifications)
        )

    def _stop_menu_bar(self):
        proc, self._menu_bar_proc = self._menu_bar_proc, None
        if proc is None:
            return
        import menu_bar

        asyncio.get_running_loop().remove_reader(proc.stdout.fileno())
        menu_bar.stop_helper(proc)
        log.info("Menu bar helper stopped")

    def set_show_notifications(self, show: bool):
        """Show banners for new notifications on this machine, or not, from now on and after a restart."""
        if show == self.show_notifications:
            return
        self.show_notifications = show
        log.info("Desktop notifications %s", "on" if show else "off")
        if self.notifications_file:
            save_setting(self.notifications_file, "on" if show else "off")

    def _on_notification(self, msg: dict):
        """A new notification: count it, list it, and show a banner unless those are off."""
        import menu_bar

        notification = parse_notification(msg)
        if notification is None or notification["read"]:
            return
        log.info(
            "Notification (%s): %s — %.200s",
            msg.get("severity", "info"), notification["title"], notification["body"],
        )
        self._unread.add(notification)
        self._show_unread()
        if self.show_notifications:
            self._tell_menu_bar(menu_bar.banner_line(notification["title"], notification["body"]))

    def _show_unread(self):
        """Give the menu the unread count and the latest titles."""
        import menu_bar

        self._tell_menu_bar(
            menu_bar.unread_line(self._unread.count) + menu_bar.recent_line(self._unread.latest(RECENT_LIMIT))
        )

    async def _load_unread(self):
        """Fetch the unread notifications, trying again until it works (cancelled with the connection)."""
        while True:
            self._unread.begin_load()
            try:
                self._unread.load(await fetch_unread(self.server_url))
                break
            except Exception as e:
                log.warning("Cannot fetch notifications: %s — trying again in %.0fs", e, UNREAD_RETRY_S)
                await asyncio.sleep(UNREAD_RETRY_S)
        log.info("Unread notifications: %d", self._unread.count)
        self._show_unread()

    async def _open_notification(self, notification_id: str):
        """A click in the menu: open the thread it came from in the browser, and mark it read."""
        notification = self._unread.get(notification_id)
        if notification is None:
            return  # read elsewhere meanwhile
        if notification["entityType"] == "thread" and notification["entityId"]:
            url = thread_url(self.server_url, notification["entityId"])
            if not await asyncio.to_thread(webbrowser.open, url):
                log.warning("No browser opened %s", url)
        await self._mark_read([notification_id])

    async def _mark_read(self, ids: list[str]):
        """Mark these read on the server. If it does not take them, they stay unread here."""
        if not ids:
            return
        try:
            await mark_read(self.server_url, ids)
        except Exception as e:
            log.warning("Cannot mark notifications read: %s", e)
            return
        if self._unread.read(ids):
            self._show_unread()

    def _start_task(self, coroutine):
        task = asyncio.get_running_loop().create_task(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _update_hold(self):
        """Hold speech while push-to-talk is down or the device captures elsewhere; else let it play."""
        if self._ptt_down or self._remote_capture:
            self._silence.set()
            if not self._speech.held():
                self._speech.hold()
        else:
            self._silence.clear()
            if self._speech.held():
                self._speech.release()

    def _play_audio(self, msg: dict):
        """Queue a TTS clip: whole replies play in arrival order, never cut off.

        It is decoded here, while the clips before it still play. The copy without audio
        (for connections that do not speak) is ignored.
        """
        audio_b64 = msg.get("audio")
        if not audio_b64:
            return
        try:
            clip = decode_wav(base64.b64decode(audio_b64))
        except (TypeError, ValueError) as e:
            log.error("Bad TTS audio: %s", e)
            clip = None  # still queued: it may end its reply, and it gets its report
        else:
            log.info("TTS clip received (%.1f s)", clip.seconds)
        chunk = msg.get("chunk") or None
        self._speech.enqueue(
            self._utterance_of(msg, chunk),
            clip,
            last=chunk is None or bool(chunk.get("done")),
            priority=msg.get("kind") == "ack",
            # Only a server that names the reply and numbers the clip takes a report.
            index=chunk.get("index") if chunk and msg.get("utterance") else None,
        )

    def _report(self, utterance: str, index: int, outcome: str):
        """Tell the server how a clip's playback ended: "ended" or "stopped"."""
        self._outbox.put_nowait(
            {"type": "voice.tts.played", "utterance": utterance, "index": index, "outcome": outcome}
        )

    def _utterance_of(self, msg: dict, chunk: dict | None) -> str:
        if msg.get("utterance"):
            return msg["utterance"]
        key = f"{msg.get('threadId')}:{msg.get('kind')}"
        if chunk is None or chunk.get("index") == 0 or key not in self._fallback_ids:
            self._fallback_ids[key] = f"{key}:{time.monotonic()}"
        return self._fallback_ids[key]


def main():
    parser = argparse.ArgumentParser(
        description="Sovereign voice node — wake word detection + audio pipe"
    )
    parser.add_argument(
        "--server",
        default=os.environ.get("SOVEREIGN_URL", "http://localhost:5801"),
        help="Sovereign server URL (default: $SOVEREIGN_URL or http://localhost:5801)",
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("WAKE_MODEL"),
        help="Path to wake word .onnx model (default: auto-detect)",
    )
    parser.add_argument(
        "--threshold",
        type=float,
        default=float(os.environ.get("WAKE_THRESHOLD", "0.5")),
        help="Wake word detection threshold 0-1 (default: 0.5)",
    )
    parser.add_argument(
        "--silence-timeout",
        type=float,
        default=1.5,
        help="Seconds of silence before ending capture (default: 1.5)",
    )
    parser.add_argument(
        "--max-capture",
        type=float,
        default=None,
        help=f"Wake word: maximum capture in seconds (default: 30). Push-to-talk: "
        f"segment length in seconds, recording continues while held (default: {PTT_SEGMENT_S:.0f})",
    )
    parser.add_argument(
        "--input-device",
        type=int,
        default=None,
        help="PyAudio input device index (default: system default)",
    )
    parser.add_argument(
        "--list-devices",
        action="store_true",
        help="List available audio input devices and exit",
    )
    parser.add_argument(
        "--push-to-talk",
        action="store_true",
        help="Push-to-talk mode: hold hotkey to record instead of wake word detection",
    )
    parser.add_argument(
        "--hotkey",
        default="right_cmd",
        help="PTT hotkey name (default: right_cmd). Supports: right_cmd, left_cmd, right_alt, left_alt, right_ctrl, left_ctrl, f1–f20",
    )
    parser.add_argument(
        "--device-name",
        default=os.environ.get("DEVICE_NAME", platform.node()),
        help="Friendly device name for TTS routing (default: $DEVICE_NAME or hostname)",
    )
    parser.add_argument(
        "--no-menu-bar",
        action="store_true",
        help="macOS: show no menu bar item (speech controls, notifications and their banners)",
    )
    args = parser.parse_args()

    if args.list_devices:
        import pyaudio

        pa = pyaudio.PyAudio()
        print("Available audio input devices:")
        for i in range(pa.get_device_count()):
            info = pa.get_device_info_by_index(i)
            if info["maxInputChannels"] > 0:
                print(f"  [{i}] {info['name']} (channels={info['maxInputChannels']}, rate={int(info['defaultSampleRate'])})")
        pa.terminate()
        return

    device_id = get_or_create_device_id()

    if args.push_to_talk:
        # PTT mode — no wake word model needed
        node = VoiceNode(
            server_url=args.server,
            device_id=device_id,
            model_path="",
            threshold=args.threshold,
            silence_timeout=args.silence_timeout,
            max_capture=args.max_capture or PTT_SEGMENT_S,
            input_device=args.input_device,
            push_to_talk=True,
            hotkey=args.hotkey,
            device_name=args.device_name,
            volume_file=VOLUME_FILE,
            notifications_file=NOTIFICATIONS_FILE,
        )
    else:
        model_path = find_wake_model(args.model)
        node = VoiceNode(
            server_url=args.server,
            device_id=device_id,
            model_path=model_path,
            threshold=args.threshold,
            silence_timeout=args.silence_timeout,
            max_capture=args.max_capture or 30.0,
            input_device=args.input_device,
            push_to_talk=False,
            device_name=args.device_name,
            volume_file=VOLUME_FILE,
            notifications_file=NOTIFICATIONS_FILE,
        )
    import menu_bar

    node.menu_bar = not args.no_menu_bar and menu_bar.available()
    asyncio.run(node.run())


if __name__ == "__main__":
    main()
