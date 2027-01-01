# Sovereign's tools and MCP sets (`packages/agent-backend/src/mcp/`)

Harness-neutral: every harness (Claude Code, the ACP/CLI harnesses, local-llm) gets its tools from here.

## Files

- `servers.ts`: the MCP servers of a session, by role (`sessionMcpServers`; `sessionMcpSpecs` is the same set as neutral `McpServerSpec`s for the non-Claude harnesses). `configuredMcpServers` builds the configured set; `servers.test.ts`.
- `mcp-server.ts`: Sovereign's own MCP server (`createSovereignMcpServer`), served by the server at `/api/mcp?session=<key>` (the caller's tools) and `/api/mcp/subagent` (`SUBAGENT_SOVEREIGN_TOOLS`: browser and embeddings). A call session gets `createCallMcpServer` (`call-mcp.test.ts`).
- `action-tools.ts`, `decision-tools.ts`, `forge-tools.ts`, `goal-tools.ts`, `skill-tools.ts`, `web-search-tools.ts`: tool groups it registers, each with its test. `caller-kind.ts` (`isNonClaudeCaller`) is the one rule for the groups that stand in for a Claude Code built-in.

## Role → set

| Role | Servers |
| --- | --- |
| `thread` | every configured server (`ad4m`, `semble`, `codegraph`, `code`), `code` may also edit in the session's cwd (`withEditRoot`), and `sovereign` at `/api/mcp?session=<key>` |
| `subagent` | `codegraph`, `semble`, `code` (the user-scope `~/.claude.json` entries too, `SUBAGENT_MCP_SERVERS`), and `sovereign` at `/api/mcp/subagent` |
| `call` | `sovereign` at `/api/mcp?session=<key>` alone; the server answers a call session with the call tools only |

A configured `sovereign` entry never passes; the URL comes from the server's own origin (`../server-origin.ts`). Harness processes narrow it further (`../harness/AGENTS.md`): `code` edits only in the process's cwd (`onlyEditRoot`), and `sovereign` goes only to a local endpoint. The local-llm harness takes the set as it is (`../local-llm/AGENTS.md`, MCP client).

Opt-outs: `SEMBLE_MCP=off`, `CODEGRAPH_MCP=off`, `CODE_EDIT_MCP=off`; `SEMBLE_MCP_CMD` / `CODEGRAPH_MCP_CMD` replace the launch command (quoted arguments allowed). `ad4m` needs `ad4m.mcpUrl` and a token in `<dataDir>/ad4m-token.json`. `code` is Sovereign's symbol editor (`packages/code-edit/AGENTS.md`).

## `skill` tool (`skill-tools.ts`)

Lists skills (no `name`) or loads one (`name`: its body and its folder). A skill is a folder with a `SKILL.md` (front matter `name`, `description`), named by its folder. Roots, in order: `<configDir>/skills` (`~/.sovereign/skills`), then `~/.claude/skills`; the first root wins a name. A name with a separator, `.` or `..` is refused. Not registered for a Claude Code caller (Claude Code loads skills itself) or for the shared in-process server; a caller not yet in the sessions registry gets it.

## `web_search` tool (`web-search-tools.ts`)

Searches the web through a SearXNG instance: `GET <webSearch.searxngUrl>/search?q=…&format=json`, with `time_range` and `categories` from the `timeRange` (`day`|`month`|`year`) and `category` (`general`|`news`|`science`|`it`) arguments. Returns up to `limit` results (default 8, maximum 20) as `n. title — url — snippet (date)`, snippets cut at 300 characters, after SearXNG's direct answers; with no result it names the engines that failed (`unresponsive_engines`). Timeout 20 s; a timeout, a refused connection, an HTTP error (403: the instance does not have `json` in `search.formats`) or a reply that is not JSON comes back as the call's error. Registered only while `webSearch.searxngUrl` is set, and by the `skill` rule: not for a Claude Code caller (it has WebSearch), not for the shared in-process server, and not on `/api/mcp/subagent` (no caller). The URL is read when a session's tools are listed and again at each call, so a config change needs no restart. It does not read pages: WebFetch does. ToolSearch finds it in category `web`, beside WebFetch ("web search", "search the web", "google").
