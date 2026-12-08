# Sovereign Voice — Android

Lightweight Android companion app for always-on wake word detection. Runs as a foreground service with ONNX Runtime inference — minimal battery impact since the model processes small 80ms audio frames.

The wake phrase depends on which model the user trained — each Sovereign instance configures its own assistant name and wake word.

## How it works

1. Foreground service captures mic audio continuously
2. WakeWordDetector runs the ONNX model on each 80ms frame
3. On detection, records speech until silence (VAD)
4. POSTs WAV audio to Sovereign's `/api/voice/transcribe`
5. WebSocket connection receives TTS playback events
6. Plays audio responses through the phone speaker and reports each clip back

## Speech playback

The app connects to `/ws`, announces its device name as a `voice-node` client, and plays the speech the server sends to that name. The server picks a voice node over browser tabs that share the device name.

| Message | Direction | What the app does |
| --- | --- | --- |
| `voice.tts.audio` (`utterance`, `chunk.index`, `chunk.done`) | server → app | Queues the clip (base64 WAV, 8- or 16-bit PCM) |
| `voice.tts.stop` | server → app | Stops speaking and drops every queued reply |
| `voice.tts.mute` (`muted`) | server → app | The device's mute: sent after the app announces its name, and on each change. The same state again does nothing |
| `voice.tts.played` (`utterance`, `index`, `outcome`) | app → server | One report for each received clip: `ended` or `stopped` |

- **Order** (`SpeechQueue.kt`): whole replies play one after another. The chunks of a reply play in order, and the app waits for a late chunk, giving up 20 s after the audio ran out. A short cue sounds between back-to-back replies. An acknowledgement goes ahead of replies still waiting, but never interrupts.
- **No gaps** (`GaplessPlayer.kt`): one `AudioTrack` in streaming mode stays open while speech plays, and each chunk is written behind the one that still plays. The track closes after 0.5 s of quiet, and reopens for a clip in another sample format.
- **Reports** (`ReportOutbox.kt`): `ended` goes out when the track's playback position passes the clip's last frame, not when the clip is written. `stopped` means that stop or mute cut or dropped the clip, or that it could not play. A report that finds no connection waits for the next one.
- **Mute**: the server keeps one mute state for each device name, and the app takes it. It has no mute control of its own, never sends `voice.tts.mute`, and starts unmuted until the server says otherwise. Muting stops speech at once; speech that arrives while muted is dropped, and unmuting plays none of it.
- **Limits**: the playback position does not include the delay after the audio mixer (a Bluetooth speaker adds the most), so `ended` can arrive before the sound has finished in the room. The app does not pause speech while it records a command.

## Setup

1. Copy the trained wake word model to `app/src/main/assets/wake_word.onnx` (or use the default `hey_mycroft` fallback for testing)

2. Build with Android Studio or Gradle:

   ```bash
   ./gradlew assembleDebug
   ```

3. Install on device:

   ```bash
   adb install app/build/outputs/apk/debug/app-debug.apk
   ```

4. Launch the app, enter the Sovereign server URL, tap Start

Run the unit tests (speech queue, player and reports) with `./gradlew testDebugUnitTest`.

## Permissions

- **Microphone** — continuous audio capture for wake word detection
- **Notifications** — foreground service notification (required by Android)
- **Internet** — communication with Sovereign server

## Requirements

- Android 8.0 (API 26) or higher
- Network access to the Sovereign server (same LAN or Tailscale)

## Battery

The ONNX model processes ~12 frames/second of 80ms audio. On modern phones this draws negligible CPU. The foreground service notification indicates the app runs in the background.
