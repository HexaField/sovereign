/**
 * Is the caller a session that is not Claude Code? Tool groups that stand in for a Claude Code
 * built-in (`skill`, `web_search`) register only then. No caller is the shared in-process server,
 * which is Claude Code's; a caller not yet in the sessions registry counts as not Claude Code.
 */
export function isNonClaudeCaller(
  backendKindOf: (sessionKey: string) => string | undefined,
  caller: string | undefined
): boolean {
  return !!caller && backendKindOf(caller) !== 'claude-code'
}
