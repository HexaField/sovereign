# Sovereign Voice Node

Always-on wake word detection and audio pipe for Sovereign. Runs on Raspberry Pi, macOS, or any Linux box with a microphone.

Each Sovereign instance trains a wake word matching the configured assistant name — the voice node loads whichever model the user trained.

## How it works

1. **Listen** — OpenWakeWord runs the trained wake word model
2. **Capture** — Records speech after detection until silence
3. **Send** — POSTs the audio to Sovereign's `/api/voice/transcribe`
4. **Receive** — WebSocket connection receives TTS playback events
5. **Play** — Plays audio responses through the system speaker

## Quick start

```bash
# Install dependencies and set up the service
SOVEREIGN_URL=http://<sovereign-host>:5801 ./setup.sh

# Test audio devices
.venv/bin/python voice_node.py --list-devices

# Run manually
.venv/bin/python voice_node.py --server http://<sovereign-host>:5801

# Or start via systemd (Linux/Pi)
systemctl --user enable --now sovereign-voice-node

# Or start via launchd (macOS)
launchctl load ~/Library/LaunchAgents/com.sovereign.voice-node.plist
```

## Configuration

| Env var / flag                   | Default                 | Purpose                              |
| -------------------------------- | ----------------------- | ------------------------------------ |
| `--server` / `SOVEREIGN_URL`     | `http://localhost:5801` | Sovereign server URL                 |
| `--model` / `WAKE_MODEL`         | auto-detect             | Path to `.onnx` wake word model      |
| `--threshold` / `WAKE_THRESHOLD` | `0.5`                   | Detection confidence threshold (0-1) |
| `--silence-timeout`              | `1.5`                   | Seconds of silence to end capture    |
| `--max-capture`                  | `30`                    | Maximum capture duration (seconds)   |
| `--input-device`                 | system default          | PyAudio input device index           |
| `--no-menu-bar`                  | off                     | macOS: hide the menu bar item        |

## Speech playback

The server gives the speech for a device name to the voice node on it, not to a browser tab that shares the name.

Whole replies play one after another (`tts_queue.py`). A reply is one clip or a stream of chunks; its chunks play in order, and the queue waits up to 20 s of silence for a late one before it gives up on the rest. A short cue sounds between back-to-back replies. An acknowledgement goes ahead of replies that wait, but never interrupts one.

**No gaps** (`audio_out.py`): one output stream stays open while speech plays. Each clip is decoded when it arrives and written straight behind the one before. The stream closes after 0.5 s without audio, so the next one opens on the current default output device. A clip in another sample format than the one before (the 24 kHz cue next to a voice at another rate) waits for the stream to finish and opens a new one.

**Push-to-talk** (the hotkey here, or a capture on another connection under this device name) cuts the output within about 40 ms. Every clip not heard to its end plays again, whole, after the release.

**Volume** (0–100 %, default 100) scales the samples as they are written, so a change also reaches the clip that plays, apart from what the audio device already holds. It is this node's own setting, on top of the system volume, and the server never hears of it. The node keeps it in `~/.sovereign/data/voice/node-volume` (a number) and reads that file when it starts. The macOS menu bar slider changes it; without the menu, edit the file and restart the node.

### Messages

| Message | Direction | Meaning |
| --- | --- | --- |
| `voice.tts.audio` | server → node | A clip: `utterance`, `chunk {index, done}`, `kind`, base64 WAV `audio`. A copy without `audio` is ignored. |
| `voice.tts.played` | node → server | `{utterance, index, outcome}`, once for every clip received. |
| `voice.tts.stop` | both | Server → node: stop speaking. Node → server: the menu's "Stop speaking" (skip this reply). |
| `voice.tts.mute` | both | `{muted}`. Server → node: the device's mute, sent after the node announces its name and on each change; the same state again does nothing. Node → server: a mute change made here. |

`outcome` is `ended` when the clip's last frame has left the audio device, and `stopped` when stop or mute cut or dropped it, or it could not play (bad audio, output device failure, or a chunk of a reply that is already over). Nothing is sent for a held clip until it has played again. The node works out `ended` from the frames it wrote, the sample rate and the output latency that PortAudio reports; a device that reports too little latency (some wireless speakers) gets its report that much early.

**The server owns the mute**, one state for each device name. The node takes it, starts unmuted until the server says otherwise, and never sends its own mute again after a reconnect. A mute change made here needs the connection: while the WebSocket is down the node refuses it and the checkbox stays as it was ("Stop speaking" still works). A change that was on its way when the connection dropped is not sent again; the server's state applies.

Reports made while the WebSocket is down go out after it reconnects.

## Menu bar (macOS)

On macOS the node shows the Sovereign hex in the menu bar (with a slash while muted):

- **Mute speech** (a checkbox): stops the reply that plays, clears the queue and drops new speech until you untick it. Unticking plays no backlog. The node sends the change to the server (`voice.tts.mute`). It shows the server's state, and does nothing while the node is not connected.
- **Stop speaking**: stops the reply that plays and clears the queue, once. The node sends `voice.tts.stop`, so the server skips to the next reply.
- **Volume** (a slider, 0–100 %): the node's playback volume, changed while you drag.

The speaker button in a Sovereign tab's header is the same device mute as "Mute speech": a change in either shows in both. The menu uses AppKit through PyObjC (`pyobjc-framework-Cocoa`, which pynput already installs). Without it, and on Linux, the node runs without a menu.

The icon belongs to a small helper process, `menu_bar.py --node-pid <pid>`, which the node starts and stops. AppKit must stay out of the node's own process: there it collides with the push-to-talk keyboard listener, and macOS aborts the node. For stop and mute the helper sends the node signals, which you can also send by hand:

| Signal    | Effect        |
| --------- | ------------- |
| `SIGUSR1` | Stop speaking |
| `SIGUSR2` | Mute speech   |
| `SIGURG`  | Unmute speech |

```bash
kill -USR1 <voice node pid>   # stop the reply that plays
```

The signals act like the menu items, also on the server. The checkbox follows every mute change, also one from the server or from a signal sent by hand: the node writes its state to the helper's standard input. A signal carries no value, so the slider uses a pipe the other way: the helper writes `volume <0-100>` lines to its standard output, the node reads them and the latest one wins. The helper quits when the node ends, also when the node is killed.

## Wake word model

The node searches for a trained model in this order:

1. `--model` argument or `WAKE_MODEL` env var
2. `~/.sovereign/data/voice/wake_word.onnx` (installed by `train.py`)
3. Any `.onnx` file in `services/wake-word/training_output/`
4. Falls back to bundled `hey_mycroft` for development

Train a custom wake word:

```bash
cd ../wake-word
# Edit the YAML to set your wake phrase, then:
.venv/bin/python train.py --config my_assistant.yaml
```

## Device ID

Each node generates a stable device ID on first run, stored at `~/.sovereign/data/voice/node-device-id`. This ID routes TTS playback to the correct physical speaker.

## Platform notes

**Raspberry Pi** — Install PortAudio first: `sudo apt install portaudio19-dev`. The systemd user service starts on login. For headless operation, enable lingering: `loginctl enable-linger $USER`.

**macOS** — Requires microphone permission. On first run, macOS prompts to grant Terminal (or the calling app) microphone access. PortAudio installs via Homebrew: `brew install portaudio`.

**Linux desktop** — Works out of the box with PulseAudio or PipeWire. PortAudio: `sudo apt install portaudio19-dev`.
