# @sovereign/browser

Managed Playwright sessions behind the `browser_open` / `browser_act` / `browser_close` tools, and `printPdf` for export. One shared Chromium process; one context per session. Sessions live in memory and are shared by all threads and subagents.

## Session lifetime

A session that no caller knows about holds a slot under the cap (`maxSessions`, default 4), so every path must end:

- **Registration is last.** `open` adds the session to the map only after `goto`, `title` and the snapshot succeed. Any failure before that closes the context.
- **An open in flight holds a slot** (`pending`), so concurrent opens cannot pass the cap. The shared browser closes only with no session and no pending open.
- **An open always ends.** It fails when the caller's `signal` aborts or after `openTimeoutMs` (default 60 s). `page.title()` and `page.evaluate()` have no timeout of their own, and a busy page blocks them forever; closing the context ends them. The Claude MCP server passes the request's signal, which aborts when the client cancels the call. The local-llm tools pass none.
- **Idle expiry.** A sweep closes a session with no `open` or `act` for `idleTimeoutMs` (default 15 min). `act` counts at its start and its end. An action that runs longer than the limit loses its session.
- **The cap error lists the open sessions** (id, URL without query or hash, idle time), so an agent can close one with `browser_close`. The service does not evict by itself: another thread can be using the session.

`idleTimeoutMs` and `openTimeoutMs` are `BrowserManagerConfig` options. The server passes no browser options, so there is no config field. The tool descriptions (`agent-backend`: `claude-code/mcp-server.ts`, `local-llm/tools/sovereign.ts`) state the default limits; change them with the defaults.

## Tests

`browser.test.ts` fakes `playwright-core`. `browser.real.test.ts` uses a real Chrome and skips without one.
