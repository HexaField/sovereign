// What a thread's session is offered: which tools it may not call and which
// skills it lists. Both shrink the prompt, and both are policy from the config
// (`agentBackend.claudeCode`), whose default values live in `@sovereign/config`
// defaults.ts.

import fs from 'node:fs'
import path from 'node:path'
import type { Options as SdkOptions } from '@anthropic-ai/claude-agent-sdk'
import { defaults } from '@sovereign/config'
import type { ClaudeCodeConfig } from './types.js'

/** False for a name the SDK's `skills` option throws on: one would stop every thread from starting. */
const sdkAccepts = (name: string) => !/^$|^\s|\s$|[(),*\\\p{Cc}]|^\//u.test(name)

/** The folders of `dir` that hold a SKILL.md. The CLI lists a skill by its folder name. */
function folderSkillNames(dir: string): string[] {
  let folders: string[]
  try {
    folders = fs.readdirSync(dir)
  } catch {
    return []
  }
  return folders.filter((folder) => fs.existsSync(path.join(dir, folder, 'SKILL.md')))
}

/**
 * The SDK options for a thread's session, from the config and the skills folder
 * as they stand now. The skills list is `<configDir>/skills` plus the
 * configured extras. It is left out, so the session lists every skill, when the
 * config says 'all' or the folder holds no skill (logged once).
 */
export function createThreadSurface(): (cfg: ClaudeCodeConfig) => Pick<SdkOptions, 'disallowedTools' | 'skills'> {
  let warned = false
  return (cfg) => {
    const policy = defaults.agentBackend.claudeCode
    const disallowedTools = cfg.threadDisallowedTools ?? policy.threadDisallowedTools
    const extra = cfg.threadExtraSkills ?? policy.threadExtraSkills
    if (extra === 'all') return { disallowedTools }
    const dir = cfg.configDir && path.join(cfg.configDir, 'skills')
    const names = (dir ? folderSkillNames(dir) : []).filter(sdkAccepts)
    if (names.length === 0) {
      if (!warned) console.warn(`[claude-code] no skills in ${dir || 'an unset config dir'}: threads list every skill`)
      warned = true
      return { disallowedTools }
    }
    return { disallowedTools, skills: [...new Set([...names, ...extra.filter(sdkAccepts)])] }
  }
}
