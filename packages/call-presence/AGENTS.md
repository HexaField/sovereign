# call-presence — Hex as a call participant (phase 1 spike)

Plan: the Hex-in-calls plan (phase 1). This package proves the media path: a Node process joins a WE/AD4M call through the SFU with `createSession` (the same API WE's call module uses) on `@roamhq/wrtc`, sends rendered video and synthetic audio, and measures what it receives. No LLM, no STT/TTS, no Sovereign wiring yet.

**Vendor pin.** The spike loads the SDK from an ad4m checkout's `core/lib` (`--ad4m-core` or `AD4M_CORE`; default `~/workspaces/coasys/ad4m-sfu-hold/core`), because Sovereign's vendored `@coasys/ad4m` (staging.12) is older than the executor's SFU API. The vendor pin must move before this leaves the spike.

## Files (`src/`)

- `participant.ts` — one participant process: joins, sends, receives (RTCVideoSink/RTCAudioSink per remote agent), getStats every 2 s, final report over IPC.
- `renderer-worker.ts` — render loop in a worker_thread, 640x360 at 15 fps, clock anchored to `performance.timeOrigin + now()`, late frames skipped. Posts I420 to the main thread, which calls `RTCVideoSource.onFrame`.
- `scene.ts` — the deterministic frame (test pattern + animated ⬡ whose ripple follows the loudness of the audio samples of that frame). `referenceLuma()` regenerates frame N exactly.
- `frame-id.ts` — the 2x32 cell black/white strip (frame id, send time) and its decoder.
- `audio.ts` — deterministic 48 kHz tone + a 100 ms sweep on every 2 s of the shared epoch grid; sweep-onset detector.
- `analyzer-worker.ts` — receiver measurement in its own worker: latency, id gaps, stalls (> 200 ms), SSIM (`ssim.ts`) vs the regenerated source, sample PNGs.
- `webrtc.ts` — browser-like `RTCPeerConnection` shim for the SDK under Node (adapted from ad4m's e2e harness).
- `run-spike.ts` — orchestrator: forks one participant per world user, common start, merges reports, writes `results.json`.
- `call-presence.test.ts` — vitest: strip round trip (clean and noisy), deterministic renderer, audio loudness and sweep detection.

## Run it

1. In an ad4m checkout (its `tests/js`, languages prepared with `pnpm run prepare-test-local`, `inject-language-language`), run a world: a scratch script calling `startWorld` from `helpers/sfu/e2e/world.ts` with N users and one neighbourhood with `call: { mode: "gateway" }`, writing `{ url, users: { name: { port, token, did } } }` to the world file.
2. `pnpm --filter @sovereign/call-presence spike -- --world <file> --seconds 120 --out /tmp/call-presence-spike`.
3. `results.json` holds raw series; sample PNGs land beside it.

Tests: `vitest run --root packages/call-presence` (the root config needs the full workspace install).

## Gotchas found

- Worker files are loaded by Node directly, so relative imports use `.ts` extensions (tsx's `.js`→`.ts` mapping does not reach workers).
- wrtc: `RTCRtpSender.setParameters` on a live sender aborts the process (`HandleScope` fatal, Node 24 and 26), even with unchanged parameters. `getSenders()` returns `undefined` on the SDK's connection; use `getTransceivers()` filtered to `sendonly`, and never read `.sender` of a recvonly one.
- `track.contentHint` does not exist in wrtc: assigning only sets a plain property.
- The SDK replaces a participant's tracks on renegotiation; key remotes by agent DID and stop sinks of tracks no longer listed.

- Never load `@roamhq/wrtc` in a worker thread (`scene.ts` does its own RGBA/I420 conversion for that reason). A second load of the addon clobbers its process-wide constructor references, and the next remote track (`ontrack` → `new MediaStream`) throws in native code and aborts the process (`Napi::FunctionReference::New` → `std::terminate`, found with gdb). It only shows when remote tracks arrive after the workers start, as with a remote SFU.
- Remote executor: a world file may carry `executor` (base URL) instead of per-user `port`; `scratch/staging-*.ts` create accounts (password sign-up, no email) and a gateway neighbourhood on a multi-user executor. `CP_ICE_TRACE=1` records ICE state and candidates in the report (`live` also prints them), `CP_ALL_PAIRS=1` keeps every candidate pair and candidate in the stats series. The shim forces `iceServers: []`, ignoring the STUN server the SDK asks for.
- A crashed participant leaves its SFU session until the SFU times it out; the executor allows 4 devices per DID, so repeated crashes lock the account out for a while ("Already in this call from 4 devices").
