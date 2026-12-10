# call-presence — the assistant as a call participant

A Node process joins a WE/AD4M call through the SFU with `createSession` (the same API WE's call module uses) on `@roamhq/wrtc`. Two entry points:

- `voice-participant.ts` — the participant: hears, answers in speech, shows an editable tile.
- `run-spike.ts` — a measurement tool for the media path (test pattern and tone in, latency, gaps and SSIM out). Not part of the product.

## Voice participant

```
tsx src/voice-participant.ts --world <file> --room <room> --core <ad4m core dir>
  [--seconds 3600] [--log <jsonl>] [--tile-port 5830] [--name Hex] [--owner <name>]
  [--sovereign <url> [--harness <profile>] [--model <id>]
    [--input stt|waker [--perspective <uuid>] [--record <call record IRI>]]]
```

The world file is `{ url, executor, users: { <name>: { token, did } } }`; `--name` picks the user.

WE shows a participant (tile and audio) only while its WE presence holds a live `call` activity for the call. The participant beats that presence every 5 s (`presenceState` in `call-options.ts`, sent as `{ v: 1, state }` on `we://ephemeral/presence`) and sends an empty one when it leaves.

- Without `--sovereign` the reply comes from the local LLM (`LLM_URL`).
- **Two model roles** with `--sovereign`. The call thread's model reasons and calls tools; it is `--model` or the server's `calls.model` (default `qwen4-35b-a3b`). It writes `say` text as it likes, markdown included. The voice model (`qwen3-8b` at `LLM_URL`) only words that text for speech, before TTS.
- **Spoken form** (`spokenForm`, `spokenMessages` in `call-options.ts`). A script decides first (`needsWording`): a reply that is already plain speech (no markdown, URL, file path or emoji, at most 300 characters) is spoken as written. Only the rest goes to the voice model, which rewrites it as one to three short spoken sentences. Asked to reword a short reply, qwen3-8b added facts to it. When the model step fails (error, no answer in 10 s, cut short or empty), the participant speaks the reply as written, without reasoning, markdown characters or emoji, and logs the failure. The captions and the log show what is spoken; the log also keeps the written reply.
- With it, the participant creates a call thread (`toolProfile: 'call'`, ephemeral, `tile` = its own tile edit API) and speaks that thread's replies. `--harness` / `--model` choose its brain; without them the server's `calls.harness` / `calls.model` apply.
- `--input waker --perspective <p> --record <iri>` makes Sovereign read the call record, and the participant runs no speech-to-text. Whether it transcribes follows the `listen` of the created thread, so a server whose `calls.defaultInput` is `waker` needs `--perspective` and `--record` alone.
- **Which lines start a turn** (`--input stt`; `followUps` in `call-options.ts`). A line starts a turn when it names the assistant, or when it comes from the speaker whose addressed line last got a spoken answer, within `FOLLOW_UP_MS` (20 s) after that answer plays. The window is that speaker's only. Every other line goes `contextOnly`. A turn that stays silent (no `say`) opens and extends no window. Presence's later answer has no line of its own, so it opens none. The participant keeps only the speaker of the last line that started a turn, so if two turns overlap, the window goes to the speaker of the later line. In `waker` mode the server gates the lines (`packages/threads/AGENTS.md`).
- **Leaving.** The `leave_call` tool posts `/leave` to the tile edit API. The participant leaves when the thread is idle and its speech queue is empty, so the goodbye plays, or after 15 s at most. Then it ends the call thread, leaves the session and beats an empty presence.
- `--owner` is whose assistant it says it is; unset names no one. It claims the call stays on the machine only when speech-to-text runs here and the brain is the direct LLM or the `local` harness.
- `call-options.ts` holds the flags, the create body, the phrases and the spoken form (`call-options.test.ts`).

The tile edit API has to be reachable from the Sovereign server on a loopback address: the participant and the server run on one machine.

## Measurement tool files (`src/`)

- `participant.ts` — one participant process: joins, sends, receives (RTCVideoSink/RTCAudioSink per remote agent), getStats every 2 s, final report over IPC.
- `renderer-worker.ts` — render loop in a worker_thread, 640x360 at 15 fps, clock anchored to `performance.timeOrigin + now()`, late frames skipped. Posts I420 to the main thread, which calls `RTCVideoSource.onFrame`.
- `scene.ts` — the deterministic frame (test pattern + animated ⬡ whose ripple follows the loudness of the audio samples of that frame). `referenceLuma()` regenerates frame N exactly.
- `frame-id.ts` — the 2x32 cell black/white strip (frame id, send time) and its decoder.
- `audio.ts` — deterministic 48 kHz tone + a 100 ms sweep on every 2 s of the shared epoch grid; sweep-onset detector.
- `analyzer-worker.ts` — receiver measurement in its own worker: latency, id gaps, stalls (> 200 ms), SSIM (`ssim.ts`) vs the regenerated source, sample PNGs.
- `webrtc.ts` — browser-like `RTCPeerConnection` shim for the SDK under Node (adapted from ad4m's e2e harness).
- `run-spike.ts` — orchestrator: forks one participant per world user, common start, merges reports, writes `results.json`.
- `call-presence.test.ts` — vitest: strip round trip (clean and noisy), deterministic renderer, audio loudness and sweep detection.

## The HTML tile (the video of `voice-participant.ts`)

The tile is a web page in headless Chromium, editable while the call runs. `scene.ts`'s canvas path stays only for the spike's test pattern (`renderer-worker.ts`, `run-spike.ts`); `voice-participant.ts` no longer uses it.

- `tile-renderer.ts` — `HtmlTile`: launches Chromium through `playwright-core` (`CHROME_PATH`, else the newest Playwright headless shell or Chromium in `~/.cache/ms-playwright`, else system Chrome), page at exactly 640x360, scale 1. CDP `Page.startScreencast` (JPEG q80, `everyNthFrame` 1, or `TILE_SCREENCAST_EVERY`) keeps the newest paint; a 15 fps clock (`frame-clock.ts`, monotonic, a late tick skips to the current slot) decodes it only when new (`@napi-rs/canvas` Image), converts it to I420 (`rgbaToI420` from `scene.ts`) and pushes it, so a still page still sends frames. Keep wrtc in the main thread: the browser is a child process, not a worker.
- `tile/tile.html`, `tile/tile.js` — the default page: ⬡ face (two hexagons, CSS transitions on `--loud`, slow spin and breathing animations), status, captions, a hidden `#card`. Flat `#101418` background, no gradients or noise, text on whole pixels. Signals are `--loud` and `data-state` on `<html>`, plus text in elements with `data-bind="status"` / `data-bind="captions"`; a custom page opts in by carrying those elements. `tile/idiomorph.js` is vendored (idiomorph 0.8.0, 0-BSD, see its LICENSE file): the page has no network.
- Signals: `HtmlTile.setSignals` coalesces to at most 30 `Runtime.evaluate` calls a second (`window.tile.signals`); there is no socket.
- Edits: `window.tile.morphBody` / `morphElement` call Idiomorph in the page. Elements that stay keep their node, animations and transition state; the page is never reloaded. A transition only runs when the morph changes a class or style of a node that stays (a replaced node starts in its end state).
- `tile-server.ts` — the edit API on 127.0.0.1, port `--tile-port` (default 5830): `GET /tile` (body HTML), `PUT /tile` (full body HTML), `PATCH /tile/:id` (one element; 404 if the id is absent), `POST /tile/reset`, and `POST /leave` (202 at once, then the participant leaves; the spike's `participant.ts` gives no handler, so it answers 404 there). Bodies are `text/html` or `text/plain` (else 415), non-empty (else 400), at most 256 KB (413). Success is 204. A non-loopback `Host` is refused (403). Example: `curl -X PATCH -H 'content-type: text/html' --data '<div id="card" class="card on">Hi</div>' http://127.0.0.1:5830/tile/card`.
- Safety: the page is served by `page.route` from a virtual origin with `Content-Security-Policy: default-src 'self' 'unsafe-inline' data:`; every other request is aborted (`HtmlTile.blocked` lists them). Inline scripts in an edit run (the CSP allows inline), so the edit API is trusted-local only.
- Tests: `tile.test.ts` (real Chromium): edit API contract, morph reaching the page, size limit, signal rate, CSP and route guard, frame clock. No `--tile canvas` flag: `run-spike.ts` does not use the voice participant, so the old path was not kept there.

**Measured** (HTML tile through the SFU, 65 s, edit every 5 s, 640x360 at 15 fps; same-DID sender and receiver in one room on a local executor): received 15.0 fps, 0 freezes over 200 ms, 0 id gaps, SSIM median 0.9985 (p5 0.998) against the sent luma (rows 40+; simulcast 320x180 layers compared at their size), latency p50 80 ms. Chromium: RSS 320-370 MB (4 processes), about 28 % of one core with `everyNthFrame` 1 (screencast 60 paints/s, gaps p50 16.6 ms, max 32 ms), 21 % with 4 (15 paints/s, gaps p50 66.6 ms, max 149 ms). Screencast stayed even under animation, so `HeadlessExperimental.beginFrame` was not needed.

## Run the measurement

1. In an ad4m checkout (its `tests/js`, languages prepared with `pnpm run prepare-test-local`, `inject-language-language`), run a world: a scratch script calling `startWorld` from `helpers/sfu/e2e/world.ts` with N users and one neighbourhood with `call: { mode: "gateway" }`, writing `{ url, users: { name: { port, token, did } } }` to the world file.
2. `pnpm --filter @sovereign/call-presence spike -- --world <file> --seconds 120 --out /tmp/call-presence-spike`. Add `--tile html --tile-port 5831 --room <name>` to send the HTML tile from the first participant (frame id stamped on rows 0-39, every 3rd sent luma plane written to `html-tile-sent.y` for the receivers' SSIM) and edit it over its API every 5 s.
3. `results.json` holds raw series; sample PNGs land beside it.

The SDK comes from the vendored `vendor/coasys/ad4m/core` (`--ad4m-core` or `AD4M_CORE` for another checkout).

Tests: `pnpm --filter @sovereign/call-presence test`.

## Gotchas found

- Worker files are loaded by Node directly, so relative imports use `.ts` extensions (tsx's `.js`→`.ts` mapping does not reach workers).
- wrtc: `RTCRtpSender.setParameters` on a live sender aborts the process (`HandleScope` fatal, Node 24 and 26), even with unchanged parameters. `getSenders()` returns `undefined` on the SDK's connection; use `getTransceivers()` filtered to `sendonly`, and never read `.sender` of a recvonly one.
- `track.contentHint` does not exist in wrtc: assigning only sets a plain property.
- The SDK replaces a participant's tracks on renegotiation; key remotes by agent DID and stop sinks of tracks no longer listed.

- Never load `@roamhq/wrtc` in a worker thread (`scene.ts` does its own RGBA/I420 conversion for that reason). A second load of the addon clobbers its process-wide constructor references, and the next remote track (`ontrack` → `new MediaStream`) throws in native code and aborts the process (`Napi::FunctionReference::New` → `std::terminate`, found with gdb). It only shows when remote tracks arrive after the workers start, as with a remote SFU.
- Remote executor: a world file may carry `executor` (base URL) instead of per-user `port`; accounts and a gateway neighbourhood on a multi-user executor are made beforehand. `CP_ICE_TRACE=1` records ICE state and candidates in the report (`live` also prints them), `CP_ALL_PAIRS=1` keeps every candidate pair and candidate in the stats series. The shim passes the SDK's ICE servers through, so a browser behind NAT or a TURN relay reaches the participant's public address.
- A crashed participant leaves its SFU session until the SFU times it out; the executor allows 4 devices per DID, so repeated crashes lock the account out for a while ("Already in this call from 4 devices").
