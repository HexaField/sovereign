# Voice replies (`packages/voice/`)

## Voice replies: one speaker per device name

TTS routes by device **name** (announced with `ws.device-name`), because a page refresh mints a fresh connection deviceId. Several connections share a name on one machine: browser tabs, plus a voice node or the Android app. `wsHandler.sendSpeechToDeviceName` gives the audio to **one** of them and the reply without `audio` to the rest, so their UI still updates:

1. the connection that spoke the reply's previous clip, while it is live (`hints.current`): a reply never moves mid-way, also when a voice client connects during it;
2. a voice client: `client: 'voice-node'` in `ws.device-name`, or a non-browser User-Agent on the upgrade request. While one is connected, it speaks;
3. the connection the request came from (`hints.origin`: the tab whose mic sent the voice message, or that pressed "Play aloud");
4. the browser tab the user touched last (`ws.active`: the client sends it on focus, on input, throttled to 5 s, and on reconnect — only once the page has had a user gesture, since autoplay keeps audio suspended before that, and never while disconnected);
5. the newest connection.

**TTS-override summaries follow the user.** With "Speak every reply" on (the thread actions menu), a thread's assistant turns are summarized and spoken on the device name the user was last active on (`wsHandler.getLastActiveDeviceName`: the name whose connection sent the newest `ws.active`, kept after its connections close, so a locked phone takes the push fallback), not the device that switched TTS on. The stored name (`voice/tts-override.json`) is used only when no activity is known (after a restart), and still names the toggling device in `voice.tts-override.state`.

The speech queue pins a job's later clips to the connection that spoke the clip before, and the pin ends with the job, so a reply never splits across tabs and an old reply never claims a new one. With nothing connected under the name, the push fallback sends a summary's text once (acks and "Play aloud" push nothing). The server decides this because a client-side race cannot: Chrome throttles background-tab timers to the same one-second tick, so hidden tabs that raced over a BroadcastChannel all woke together and all played. Wind-tunnel s37 covers it.

## Voice replies: the speech queue

The server keeps one queue of speech jobs per device name (`speech-scheduler.ts`: pure, dependency-injected, every timer through an injected clock). `voice-response.ts` turns events into jobs: a voice message → `ack`, a completed assistant turn → `summary`, "Play aloud" (`POST /api/voice/speak`, `speak-route.ts`) → `speak`.

- **One job at a time per device.** Acks and "Play aloud" go ahead of waiting summaries, never ahead of the active job. The LLM runs only when a job reaches the front.
- **Pipeline.** LLM tokens stream in and split into sentences; the stream is held while 2 complete sentences wait. Each sentence is one `synthesizeStream` request, one after another (parallel synthesis reordered the audio), and every TTS chunk goes out at once. A reply whose first sentence or line is `SKIP` sends nothing. A sentence's last chunk waits until it is known whether more follows; when that turns out too late, a 10 ms silent clip with `done: true` closes the job.
- **Lookahead is audio, not sentences.** The next sentence is synthesised while the unplayed audio behind the clip now playing is under 4 s (`SPEECH_TIMING.targetAheadMs`).
- **A job ends** when its last clip is reported played, or on stop, mute or a `stopped` report. Every player sends `voice.tts.stop` before its `stopped` reports, so those reports find the job already ended and change nothing.
- **Stale acks.** An ack is dropped when a summary of its thread arrived after it: at the front of the queue, or while active with no audio sent.
- **Missing reports.** The clip now playing counts as played `durationMs` + 5 s after it reaches the front (sent with nothing before it, or the clip before it reported), so a report that is early or a few seconds late is fine. A clip already waiting behind one that timed out gets only its own `durationMs`: a player that never reports trails by 5 s in all, not 5 s per clip. No such timeout runs while `voice-stream.capture` says the device captures. No connection under the name → the job is dropped (a summary goes to the push fallback if no clip arrived).
- **Dropped threads and shutdown.** TTS override off drops that thread's waiting jobs; the active job finishes. Server shutdown ends every job.
- **Simple view events.** Each queued summary emits `presence.reply.pending`, then exactly one `presence.reply` (the LLM's text) or `presence.reply.dropped`.

### Wire contract

Every player (web, voice node, Android) implements this; the header of `ws.ts` repeats it.

- Server → client `voice.tts.audio { threadId, text, audio, kind: 'ack'|'summary'|'speak', utterance, chunk: { index, done }, durationMs }`. `audio` is a base64 WAV on one connection under the name. `utterance` is the job id; `index` counts its clips from 0; `done` marks the last one.
- Client → server `voice.tts.played { utterance, index, outcome: 'ended'|'stopped' }`: once per clip, from the connection that played it, when its audio finished (`ended`) or stop or mute cut or dropped it (`stopped`). Nothing while the player holds; a clip cut by a hold and replayed reports once. `ended` may be an estimate: the voice node counts written audio plus output latency, Android reads the `AudioTrack` position.
- Client → server `voice.tts.stop {}`: skip the active job. The server sends `voice.tts.stop` to every connection under the name, the sender too, **before** the queue moves on, so no echo can cut the next job.
- `voice.tts.mute { muted }`: one mute per device name, owned by the server and stored in `<dataDir>/voice/device-mutes.json`, so it survives a restart.
  - Client → server: set the device's mute. A client never resends it on reconnect: a stale state would override a newer choice.
  - Server → client: the device's state, to every connection under the name, the sender too, on each change; and to a connection after each `ws.device-name` it sends (`WsChannelOptions.onDeviceName`), `false` by default. A client shows what the server sends.
  - While muted the name's active and waiting jobs are dropped and none are accepted (`POST /api/voice/speak` answers 409); unmuting plays no backlog.

## Players

The server sends one job at a time. Each player (web `client/src/features/voice/tts-queue.ts`, voice node `services/voice-node/tts_queue.py`, Android `SpeechQueue.kt`) still queues by `utterance`: a reply's late chunks stay with it, and a short cue (two tones, 660 → 880 Hz) sounds before a different reply that starts within 3 s of the previous one ending. A player gives up waiting for a reply's next chunk after 20 s.

**Stop and mute.** "Stop this" and "mute" are separate messages. In the web client, turning "Speak every reply" off (`toggleTtsOverride`, active here → off) and "Stop playback" in a message's menu call `stopSpeechHere`: the tab sends `voice.tts.stop` (registered on the `voice-stream` channel, `packages/voice/src/ws.ts`) and runs `interruptTts()`. The header speaker button is the device's mute (it sends `voice.tts.mute`); a tab stops playing when the server says the device is muted. A player that gets `voice.tts.stop` stops the clip at once and drops its queue; the dropped replies count as finished, so their late chunks stay silent. On macOS the voice node shows a menu bar item: "Mute speech" (a checkbox: stop now, then drop new speech; unmuting plays no backlog, not even the rest of a reply sent while muted) and "Stop speaking" (a one-off stop). The mute is the device's (wire contract above). The item comes from a helper process, `services/voice-node/menu_bar.py --node-pid <pid>` (AppKit through PyObjC, which pynput already installs), which the node starts as its child and stops on exit. **Never load AppKit into the node process:** pynput's keyboard listener calls the Text Services Manager from its own thread, AppKit calls it from the main thread, and macOS aborts the process when the two meet (`HIToolbox: ABORT -> Text Input Sources or Text Services Manager API is being called in two threads concurrently`; a start-up race: 1 of 10 test starts under launchd aborted). The helper talks to the node with signals, handled on the node's asyncio loop (`VoiceNode.handle_speech_signals`): `SIGUSR1` stop speaking, `SIGUSR2` mute, `SIGURG` unmute. The helper holds the checkbox and sends the state it shows, never a toggle, since two equal pending signals merge into one; `SIGURG` is ignored by default and never comes from a terminal (`SIGWINCH` would, on every resize). The node installs the handlers before it starts the helper, as an unhandled `SIGUSR1`/`SIGUSR2` ends a process. The helper quits within 0.25 s once the node's pid is gone or it lost the node as its parent, so a killed node leaves no icon. The signals also work by hand (`kill -USR1 <node pid>`). Without macOS or PyObjC, or with `--no-menu-bar`, no helper starts.

Wind-tunnel s50 plays the queue in real time against measured model and TTS speeds (first audio, gaps, stop, mute, silent device); s39 checks utterance ids, one owner each, and one reply at a time. `speech-scheduler.test.ts` pins the queue; the player tests (vitest, `python3 -m unittest test_tts_queue`, `./gradlew testDebugUnitTest`) pin the player half.
