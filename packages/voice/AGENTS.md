# Voice replies (`packages/voice/`)

## Voice replies: one speaker per device name

TTS routes by device **name** (announced with `ws.device-name`), because a page refresh mints a fresh connection deviceId. Several connections share a name on one machine: browser tabs, plus a voice node or the Android app. `wsHandler.sendSpeechToDeviceName` gives the audio to **one** of them and the reply without `audio` to the rest, so their UI still updates:

1. the first live entry of `prefer`: the connection that spoke the reply's previous chunk, then the one the voice request came from (`origin.deviceId`);
2. a voice client: `client: 'voice-node'` in `ws.device-name`, or a non-browser User-Agent on the upgrade request;
3. the browser tab the user touched last (`ws.active`: the client sends it on focus, on input, throttled to 5 s, and on reconnect — only once the page has had a user gesture, since autoplay keeps audio suspended before that, and never while disconnected);
4. the newest connection.

**TTS-override summaries follow the user.** With the header speaker button on, a thread's assistant turns are summarized and spoken on the device name the user was last active on (`wsHandler.getLastActiveDeviceName`: the name whose connection sent the newest `ws.active`, kept after its connections close, so a locked phone takes the push fallback), not the device that switched TTS on. The stored name (`voice/tts-override.json`) is used only when no activity is known (after a restart), and still names the toggling device in `voice.tts-override.state`.

`voice-response.ts` pins a reply's later chunks to the connection that spoke the chunk before, and forgets the pin when the reply ends, so a reply never splits across tabs and an old reply never claims a new one. With nothing connected under the name, the push fallback sends the text once per reply. The server decides this because a client-side race cannot: Chrome throttles background-tab timers to the same one-second tick, so hidden tabs that raced over a BroadcastChannel all woke together and all played. Wind-tunnel s37 covers it.

## Voice replies: the speech queue

Two replies can stream at once (two threads finish together), and their chunks interleave on the wire. `speak()` tags every `voice.tts.audio` with an `utterance` id: one per reply, shared by all its chunks. Every player runs the same queue — web `client/src/features/voice/tts-queue.ts`, voice node `services/voice-node/tts_queue.py`, Android `SpeechQueue.kt` — with the same rules:

- Whole replies play one after another, in arrival order. Nothing cuts a reply off except an explicit stop (web: "Stop playback" in a message's context menu).
- A reply waits for its own late chunks instead of jumping to the next reply; after 20 s without a chunk it gives up, and late chunks of a finished reply are dropped.
- A short cue (two tones, 660 → 880 Hz) sounds before a reply that starts within 3 s of the previous one ending.
- Acks and "Play aloud" go ahead of replies still waiting, never ahead of the one playing.
- A message without `utterance` (older server) falls back to thread + kind, renewed at chunk 0.

**Stop and mute.** Turning the header speaker button off (`toggleTtsOverride`, active here → off) also calls `stopSpeechHere`: the tab runs `interruptTts()` and sends `voice.tts.stop` (registered on the `voice-stream` channel, `packages/voice/src/ws.ts`). The server sends `voice.tts.stop` to every connection under the sender's device name, so the voice node on the same machine stops too. A player that gets it stops the clip at once and drops its queue; the dropped replies count as finished, so their late chunks stay silent. On macOS the voice node shows a menu bar item: "Mute speech" (a checkbox: stop now, then drop new speech; unmuting plays no backlog, not even the rest of a reply sent while muted) and "Stop speaking" (a one-off stop). The mute is local to the node and lasts until the process ends. The item comes from a helper process, `services/voice-node/menu_bar.py --node-pid <pid>` (AppKit through PyObjC, which pynput already installs), which the node starts as its child and stops on exit. **Never load AppKit into the node process:** pynput's keyboard listener calls the Text Services Manager from its own thread, AppKit calls it from the main thread, and macOS aborts the process when the two meet (`HIToolbox: ABORT -> Text Input Sources or Text Services Manager API is being called in two threads concurrently`; a start-up race: 1 of 10 test starts under launchd aborted). The helper talks to the node with signals, handled on the node's asyncio loop (`VoiceNode.handle_speech_signals`): `SIGUSR1` stop speaking, `SIGUSR2` mute, `SIGURG` unmute. The helper holds the checkbox and sends the state it shows, never a toggle, since two equal pending signals merge into one; `SIGURG` is ignored by default and never comes from a terminal (`SIGWINCH` would, on every resize). The node installs the handlers before it starts the helper, as an unhandled `SIGUSR1`/`SIGUSR2` ends a process. The helper quits within 0.25 s once the node's pid is gone or it lost the node as its parent, so a killed node leaves no icon. The signals also work by hand (`kill -USR1 <node pid>`). Without macOS or PyObjC, or with `--no-menu-bar`, no helper starts.

Wind-tunnel s39 checks the server half: utterance ids, one owner each, chunks in order. The queue tests (vitest, `python3 -m unittest test_tts_queue`, `./gradlew testDebugUnitTest`) pin the player half.
