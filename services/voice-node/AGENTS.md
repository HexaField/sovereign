# Voice node

## Speech playback

```
voice.tts.audio → voice_node._play_audio (decode) → tts_queue.SpeechQueue → audio_out.GaplessPlayer → PyAudio
voice.tts.played ← voice_node._report            ← SpeechQueue            ← Sound.heard
```

The message table and the user-facing rules are in `README.md`. Traps:

- **Exactly one report per clip.** Every path that drops a clip in `SpeechQueue` must report it `stopped`. A clip without a server `utterance` and `chunk.index` (an old server, `tts.play`) reports nothing.
- **The player cuts, the queue decides why.** `Sound.heard` says only HEARD, CUT or FAILED. CUT without a `stop()` since the clip went out means push-to-talk, even when `hold()` has not run yet (the keyboard thread calls `player.cut()` first): the clip goes to the replay list and reports nothing.
- **The queue hands over early.** All chunks of the current reply go to the player at once; the next reply goes only when everything before it is _written_, so an acknowledgement can still pass it. The stall timer runs only while the player has nothing.
- **One thread owns the stream.** PyAudio streams are not thread-safe: only the `tts-output` thread opens, writes and closes; `cut()` raises a counter that it checks between 40 ms writes. `stop_stream()` plays the buffer out, `close()` on a running stream discards it.
- **"Heard" is computed,** not signalled by the device: `max(end of frames at the sample rate, last write return) + get_output_latency()`.
- **Send order:** a menu stop or mute is queued for the server _before_ the local queue stops, so the server learns the reason before the `stopped` reports (a report that finished the reply first would make the stop skip the next one). A server's stop or mute is never sent back.
- **The server owns the mute** (one state per device name, sent on connect and on each change, to the sender too). `voice.tts.mute` is applied idempotently and never kept across connections; a menu or signal change without a connection is refused and the unchanged state written back to the helper. Do not add a resend: it would override a change made elsewhere while the node was away.
- **Volume** stays local: slider → helper stdout (`volume <0-100>` lines) → `_read_menu_bar` (latest of those waiting wins) → `GaplessPlayer.set_volume`, which scales each 40 ms write (`audio_out.scale`, numpy: `audioop` is gone from Python 3.13), and `node-volume` next to `node-device-id`. The node tells the helper the volume only when it starts it; echoing changes back would fight the drag. The helper's stdout is that pipe, so it logs to stderr and prints nothing else (a child process it starts gets its own stdout). `VoiceNode` keeps no volume or notification setting unless given `volume_file` / `notifications_file` (only `main()` does), so tests never read the real ones.
- **Tests** use `fake_output.py` (a real-time stand-in for the stream) for the player and the node, and a hand-driven fake player for the queue. `test_tts_queue.py`, `test_audio_out.py`, `test_speech_control.py`, `test_notifications.py`; run `python -m pytest services/voice-node`. The AppKit code in `menu_bar.run` runs only on macOS: check it there by hand.

## Notifications

```
notification.new / .read ─┐
GET /api/notifications  ──┴→ notifications.Unread → voice_node → menu_bar helper (unread, recent, notif lines)
menu click → open <id> / read-all → voice_node → browser, PATCH /api/notifications/read
```

The messages, calls and pipe lines are in `README.md`. Traps:

- **Both pipe ends use `menu_bar.parse_line` / `LineReader`.** A new message needs a builder, a case there and, for node → helper state, its name in `NODE_STATE` and in `SpeechMenu.show`. `notif` lines are events: never coalesce them.
- **The node writes to the helper with a blocking write** on its asyncio loop. Keep lines short (the builders cut text) and keep the helper's timer in `NSRunLoopCommonModes`, or an open menu stops the reading and a full pipe stops the node.
- **Events carry only changes,** so every connection fetches the list while events keep arriving: `Unread.begin_load` / `load` apply what happened since the request over its answer. The task ends with the connection.
- **Mark read changes the menu only after the server took it,** and does not rely on a `notification.read` coming back.
- **One subscribe message per channel:** the server refuses a whole message for one unknown channel.
- **No limit on the list request:** `limit=5` gives the oldest five.
- **Banners:** `NSUserNotificationCenter` asks for permission as "Python"; `osascript` exits 0 while macOS hides its banner, so it is only the fallback when there is no centre (see the `menu_bar.py` docstring).

## Push-to-talk

Push-to-talk streams, the same `voice-stream` channel the web mic uses, so it fills the dictation draft bubble:

```
keys down → voice-stream.start {format:'pcm16', sampleRate:16000, deliver:'presence'}
held      → voice-stream.chunk {audio}  (one 80 ms frame each, raw 16-bit PCM)
keys up   → voice-stream.stop
server    → voice-stream.draft {source, threadId: presence, text, done} to every connection
            sharing the node's device name; on stop it sends the final text to the presence
            thread (voice origin + device name, so TTS answers on the node), then done: true
client    → features/voice/remote-dictation.ts shows it as a read-only draft (no tap-to-edit)
```

- **Windowed transcription (pcm16 only, `packages/voice/src/streaming.ts`).** Each pass transcribes only the audio after the last committed cut. Once that tail reaches 20 s, the session cuts it at the quietest 200 ms after the first 10 s, transcribes up to the cut once and keeps that text; the same pass then transcribes the rest, so the draft never loses words. The client's `sampleRate` must be 8000–48000 (else 16000). A pass therefore stays a few seconds long however long the keys stay held (4 min of speech: no errors, ≤ 5 s between updates). webm cannot be cut without decoding, so the browser path still re-transcribes the whole recording each pass and slows past about 80 s (15 s pass timeout).
- **Order:** the PTT thread queues WebSocket messages into one asyncio queue that a single task sends (speech reports, stop and mute use it too); a reconnect drops whatever the dead connection left, except `voice.tts.played` (`KEPT_ACROSS_CONNECTIONS`). Server side, one device's stops send to presence in order, and only the device's current stream may update or clear the draft (a new hold can start before the last one's send resolves).
- **Local dictation wins:** a tab dictating in its own InputArea keeps its draft; node drafts wait until it ends.
- **Fallback:** with the WebSocket down, or a server without `voice-stream` (error `UNKNOWN_CHANNEL`/`UNKNOWN_TYPE` whose message names `voice-stream`; the same codes for a speech message change nothing), the node uploads on release. The node also keeps every frame while it streams: if the connection drops or reconnects mid-hold, or the server refuses the stream, the whole hold uploads on release to `/api/voice/transcribe`. There `--max-capture` sets the segment length (120 s): a longer hold sends a segment and keeps recording; POSTs go one at a time with a 150 s timeout. Wake word mode keeps `--max-capture` as its hard cap (30 s).
- **Coverage:** `ws.test.ts` (draft fan-out, send-then-clear, send order, stop/start/disconnect races, browser streams untouched), `streaming.test.ts` (windowing), `remote-dictation.test.ts`, `services/voice-node/test_ptt_stream.py` (stream + mid-hold fallback), wind-tunnel s40.
