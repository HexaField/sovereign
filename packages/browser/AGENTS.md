# @sovereign/browser

Managed Playwright sessions behind the `browser_open` / `browser_act` / `browser_close` tools, and `printPdf` for export. One shared Chromium process for each (headed, gpu) pair; one context per session. A browser with no session closes. Sessions live in memory and are shared by all threads and subagents.

## Binary

Playwright's bundled Chromium only, started with `channel: 'chromium'` (the full build in new headless, not the headless shell). No search for a system Chrome, no `CHROME_PATH`, no `executablePath` option. Install it with `npx playwright@<version of playwright-core here> install chromium`; the error for a missing browser gives that command. A new `playwright-core` version needs its own Chromium revision, so a deploy that moves the version needs the install too. 1.64.1 is the first version here that supports the newer Ubuntu releases. `call-presence` has its own browser search.

## GPU, pixel ratio, environment

- `gpu: true` on `open` adds `--ignore-gpu-blocklist --use-angle=gl-egl`. Default off: software rendering (SwiftShader).
- `deviceScaleFactor` defaults to 1.
- Both are fixed for the life of a session. An `open` that reuses a session says so in `message`.
- `open` returns `environment` (`BrowserEnvironment`): version, WebGL renderer string, `gpuCompositing` and `rasterization` from CDP `SystemInfo.getInfo`, `hardware` (false for SwiftShader and llvmpipe) and the launch args that Sovereign sets. With `gpu` and a software result, `message` says so. Check `hardware` before you trust a frame or paint time.

## Metrics

`metrics` `start` enables CDP `Performance` and keeps a base; `read` returns the changes since then (`MetricsResult`; `nodes` is the present count). A navigation makes the changes unreliable, and `message` says so.

## Trace

- `start` (`level` `summary`, the default, or `causes`), `mark` (`name`), `stop`, `analyze` (`path`).
- `causes` adds invalidation tracking and selector statistics: the changed class, id or attribute of each source, and `topSelectors`. It also makes the page slower, so do not compare times between levels.
- Interactions: each `mark` starts one, which runs to the next mark. Work before the first mark is in no interaction. A page can call `performance.mark('sov:<name>')` itself. Without marks there is one interaction, `all`.
- Counts include the work of Playwright's own checks (for example before a `hover`). `forcedLayouts` counts layout and style work inside a script run.
- `topStyleSources` names the first script that made style dirty before each recalculation, as `url:line:column` without query or hash.
- `stop` saves the trace under `<dataDir>/browser/traces/` (the newest 20; files are mode 0600 because they hold URLs and page content) and returns a `TraceSummary`. DevTools can load the file.
- `analyze` reads a trace file from DevTools or from `stop` (plain or gzip). The real path must be under `<dataDir>/uploads` or the traces directory. It needs an open session, as every act does, but does not use its page.
- Lists hold at most 5 entries, and `summaryJson` drops entries until the text fits under the 4,000 character cut of `browser_act`.
- `trace-summary.ts` is pure (events in, summary out). `trace.ts` holds the CDP recorder and the files.

### No isolated browser

Chromium runs one trace per browser process, and the trace records every page in it, also when a page CDP session starts it. A page-session trace also stays running after a page crash and blocks the next one. So the recorder uses its own browser-level CDP session (detach stops the trace), and `pageEvents` keeps only the renderer processes of the traced page before anything reaches the disk. So other sessions need no separate browser, but:

- One trace at a time per (headed, gpu) browser. The error names the session that holds it.
- Work of other sessions in the same browser shares the CPU and GPU, so times can be higher. Counts do not change.
- Frames in other processes (cross-site iframes) are not in the saved trace.

Every way out stops the trace (`releaseTrace`): `close`, the idle sweep, `dispose`, page close, page crash, a replaced session, a failed start, and the abort of an `act` signal. The next `stop` then says why the trace was discarded. `stop` has its own 60 s limit. The local-llm tools pass no `act` signal.

## Session lifetime

A session that no caller knows about holds a slot under the cap (`maxSessions`, default 4), so every path must end:

- **Registration is last.** `open` adds the session to the map only after `goto`, `title` and the snapshot succeed. Any failure before that closes the context.
- **An open in flight holds a slot** (`pending`), so concurrent opens cannot pass the cap. The shared browser closes only with no session and no pending open.
- **An open always ends.** It fails when the caller's `signal` aborts or after `openTimeoutMs` (default 60 s). `page.title()` and `page.evaluate()` have no timeout of their own, and a busy page blocks them forever; closing the context ends them. The Claude MCP server passes the request's signal, which aborts when the client cancels the call. The local-llm tools pass none.
- **Idle expiry.** A sweep closes a session with no `open` or `act` for `idleTimeoutMs` (default 15 min). `act` counts at its start and its end. An action that runs longer than the limit loses its session.
- **The cap error lists the open sessions** (id, URL without query or hash, idle time), so an agent can close one with `browser_close`. The service does not evict by itself: another thread can be using the session.

`idleTimeoutMs` and `openTimeoutMs` are `BrowserManagerConfig` options. The server passes no browser options, so there is no config field. The tool descriptions (`agent-backend`: `claude-code/mcp-server.ts`, `local-llm/tools/sovereign.ts`) state the default limits; change them with the defaults.

## Tests

`browser.test.ts` fakes `playwright-core`. `browser.real.test.ts` uses the real Chromium and skips without it; its GPU test also skips without a `/dev/dri/renderD*` node. `trace-summary.test.ts` reads the small synthetic trace in `src/fixtures/`. Do not commit a captured trace: it holds real URLs and page content.
