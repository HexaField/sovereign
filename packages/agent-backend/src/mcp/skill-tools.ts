// The `skill` tool: skills for harnesses that have no skill loader of their own.
//
// A skill is a folder holding a SKILL.md: YAML front matter (`name`, `description`) and a
// body of instructions. Claude Code lists and loads skills itself, so a Claude Code caller
// does not get this tool; every other harness (local-llm, ACP, CLI harnesses) does.
//
// Roots are searched in order and the first root with a name wins (Sovereign's own skills
// folder before ~/.claude/skills). A skill is named by its folder, as Claude Code names it.

import fs from 'node:fs'
import path from 'node:path'
import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { isNonClaudeCaller } from './caller-kind.js'

export interface SkillMcpDeps {
  /** Skill roots, first wins on a name clash. Read at each call, so new skills show at once. */
  roots(): string[]
  /** The backend kind of a session (`claude-code`, `local-llm`, `acp`), when known. */
  backendKindOf(sessionKey: string): string | undefined
}

export interface SkillInfo {
  name: string
  description: string
  /** The skill's folder: paths in its body are relative to it. */
  dir: string
}

/** `key: value` pairs of a SKILL.md front matter: plain, quoted, and `>`/`|` block values. */
export function parseFrontMatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  const lines = match[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let value = kv[2].trim()
    if (/^[>|][+-]?$/.test(value)) {
      const block: string[] = []
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) block.push(lines[++i].trim())
      value = value.startsWith('>') ? block.filter(Boolean).join(' ') : block.join('\n').trim()
    } else if (/^(['"]).*\1$/.test(value)) {
      value = value.slice(1, -1)
    }
    fields[kv[1]] = value
  }
  return { fields, body: text.slice(match[0].length) }
}

/** Every skill under the roots, first root first; a later root's same name is hidden. */
export function listSkills(roots: string[]): SkillInfo[] {
  const seen = new Set<string>()
  const out: SkillInfo[] = []
  for (const root of roots) {
    let folders: string[]
    try {
      folders = fs.readdirSync(root).sort()
    } catch {
      continue // a root that does not exist lists nothing
    }
    for (const name of folders) {
      if (seen.has(name)) continue
      const dir = path.join(root, name)
      let text: string
      try {
        text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')
      } catch {
        continue
      }
      seen.add(name)
      out.push({ name, description: parseFrontMatter(text).fields.description ?? '', dir })
    }
  }
  return out
}

/** The skill of that name from the first root that has it, with its body. */
export function loadSkill(roots: string[], name: string): (SkillInfo & { body: string }) | undefined {
  // A name is one folder: no separators, no `..`.
  if (!name || name !== path.basename(name) || name === '..' || name === '.') return undefined
  for (const root of roots) {
    const dir = path.join(root, name)
    let text: string
    try {
      text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')
    } catch {
      continue
    }
    const { fields, body } = parseFrontMatter(text)
    return { name, description: fields.description ?? '', dir, body: body.trim() }
  }
  return undefined
}

export const SKILL_DESCRIPTION =
  'Skills are task instructions kept as files. Without `name`: list every skill with its description. ' +
  'With `name`: return that skill’s instructions and its folder (paths in the instructions are relative to it). ' +
  'Load a skill whose description fits the task before you start the task, and follow it.'

const okText = (text: string) => ({ content: [{ type: 'text' as const, text }] })

/** `skill`, for a caller that is not a Claude Code session (Claude Code loads skills itself). */
export function skillTools(deps: SkillMcpDeps | undefined, caller: string | undefined): any[] {
  if (!deps || !isNonClaudeCaller(deps.backendKindOf, caller)) return []
  return [
    tool(
      'skill',
      SKILL_DESCRIPTION,
      { name: z.string().optional().describe('The skill to load. Omit it to list the skills.') },
      async (args) => {
        const roots = deps.roots()
        const name = args.name?.trim()
        if (!name) {
          const skills = listSkills(roots)
          if (!skills.length) return okText(`No skills in ${roots.join(', ')}.`)
          return okText(skills.map((s) => `- ${s.name}: ${s.description || '(no description)'}`).join('\n'))
        }
        const skill = loadSkill(roots, name)
        if (!skill) {
          const names = listSkills(roots).map((s) => s.name)
          return {
            ...okText(`No skill named ${name}. Skills: ${names.join(', ') || 'none'}.`),
            isError: true
          }
        }
        return okText(`# Skill: ${skill.name}\nBase directory: ${skill.dir}\n\n${skill.body}`)
      },
      { annotations: { readOnlyHint: true } }
    )
  ]
}
