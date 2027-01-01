# local-llm harness tools (`packages/agent-backend/src/local-llm/`)

The local-llm harness runs its own tool loop (`tool-loop.ts`) and core tools (`tools/index.ts`, schemas in `tools/schemas.ts`). Small local models get tool calls wrong often, so the tools forgive what has one reading and never lose output. Keep the tool descriptions in `tools/schemas.ts` short, exact and in step with this file.

## Edit (`tools/edit-match.ts`)

- **Match order.** Exact first. Then Unicode folding (curly quotes, the dash family and odd spaces such as NBSP become ASCII; the fold keeps offsets). Then whole-line matching that ignores trailing whitespace (CRLF safe). The first tier with a match wins. Indentation is never relaxed, and similarity matches are never applied.
- **One match.** Without `replace_all`, the tier must find exactly one match. Several give an error with the count and the line numbers that asks for more context or `replace_all`.
- **Real text.** A tier match replaces the file's real span, not the model's `old_string`. A non-exact match into CRLF text writes CRLF. The unicode tier writes `new_string` as given (its straight quotes stay straight).
- **Miss.** The error holds "may already be applied" when `new_string` (20+ chars) is in the file, else the 12 closest numbered lines (line voting with whitespace removed, at least half the non-blank lines must vote), else a note to Read again.
- **Success.** The result names the tier when it was not exact and shows numbered lines around each change (3 lines of context, 3 changes at most).
- **`edits[]`.** Several `{old_string, new_string}` pairs, each matched against the original file. All apply or none do; a miss, several matches or an overlap names `edits[i]`. `replace_all` works with one edit only.

## Large outputs (`tools/spill.ts`)

- Bash output over 10,000 chars (`BASH_SPILL_CHARS`), and any tool result over the loop's 48,000-char model cap (`spillResult` in `ToolLoopDeps`), is saved to `<dataDir>/agent-backend/local-llm-spill/<session key>/`. The model gets 40% head, 60% tail (snapped to line breaks), the elided count and `Full output saved to <path>. Use Grep or Read with offset to see more.`
- Read, Grep, Glob and LS may read the spill dir even when it is outside `sandbox.allowedCwds`; Write, Edit and Bash may not.
- Local-llm sessions have no end event, so the dir is a ring: each save keeps the newest 20 files of that session.
- WebFetch turns an HTML body into text (`tools/html-text.ts`, a small strip; no HTML parser is a runtime dependency) before its 20,000-char cap.

## Tool-call repair (`tool-repair.ts`)

Before a tool runs, the loop repairs the call against the active schema, only where one reading exists:

- The name: exact, a unique case or separator variant (`bash`, `web_fetch`), or an alias from other harnesses (`read_file`, `str_replace`, `shell`) when its target is active.
- The arguments: arguments JSON-encoded twice; `"20"`→20 and `"true"`→true for number and boolean fields; stringified arrays and objects; a number for a string field; case-only enum variants; a key that differs only in case or separators (`filePath`); dropped `null` on optional fields and dropped unknown keys on closed schemas.
- A repaired call's result starts with one line, `[repaired] …`. What no repair fixes (a missing required field, `"soon"` for an integer) does not run: the result is `Error: Invalid arguments for <tool>: … Fix the arguments and call <tool> again.`
- A tool with no schema in the active set is left as it is.

## Plumbing (`tools/index.ts`)

- **Bash** spawns its command detached, as its own process group. A timeout or the turn's abort signal kills the whole group, so grandchildren die too. Bash is not a sandbox: only its cwd is checked.
- **Glob** lists files with `rg --files --hidden --no-require-git` (skips `.gitignore`d files, `.git/`, `node_modules/`), then applies the glob. Without `rg` it walks the tree.
- **Read** refuses a file with a NUL byte in its first 8 KB, and a file over 256 KB unless `offset` or `limit` is given.
