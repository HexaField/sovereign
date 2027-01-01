// Built-in tool executor — implements the 7 core tools the local-llm backend
// provides natively (Read, Write, Edit, Bash, Grep, Glob, LS). Every tool is
// a real, working implementation against the local filesystem/shell; none of
// them are stubs.
//
// The file tools' paths and Bash's cwd must sit inside `config.allowedCwds`
// (local-llm's `sandbox` config) when that list is non-empty; Read, Grep, Glob
// and LS may also read the session's spill dir. Paths are resolved through
// symlinks (`fs.realpathSync`) before the check, so a symlink cannot escape.
// This is a path check, not a sandbox: a Bash command runs with the user's
// permissions and can touch any file the user can.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { publishDenial, publishReason } from '../../publish-guard.js'
import {
  adaptLineEndings,
  changeSnippets,
  findMatches,
  lineOf,
  missHint,
  type MatchTier,
  type Span
} from './edit-match.js'
import { headAndTail, saveSpill } from './spill.js'

export interface ToolResult {
  content: string
  error?: string
}

export interface ToolExecutorConfig {
  /** Directories tool calls may touch. Empty array = no restriction. */
  allowedCwds: string[]
  /** Maximum ms a Bash/Grep command may run before being killed. */
  bashTimeout: number
  /** Track files read this session — Write/Edit refuse to touch unread files. */
  filesRead: Set<string>
  /** Default working directory for Bash/Grep/Glob/LS when the tool call omits one. */
  cwd: string
  /** The session's folder for large outputs. Bash output over `BASH_SPILL_CHARS` goes to a file
   *  here; Read, Grep, Glob and LS may read it even outside `allowedCwds`. Unset: head and tail only. */
  spillDir?: string
  /** Spill files kept in `spillDir`, newest first. Default `DEFAULT_MAX_SPILL_FILES`. */
  maxSpillFiles?: number
}

const DEFAULT_READ_LIMIT = 2000
const MAX_LINE_CHARS = 2000
/** Bash output above this is cut to its head and tail; the full text goes to the spill dir. */
export const BASH_SPILL_CHARS = 10_000
/** Read refuses a file above this size unless the call gives offset or limit. */
const READ_WHOLE_MAX_BYTES = 256 * 1024
/** Bytes sniffed for a NUL byte to call a file binary. */
const BINARY_SNIFF_BYTES = 8192
const GREP_DEFAULT_HEAD_LIMIT = 250
const GLOB_MAX_RESULTS = 500
const LS_SKIP_DIRS = new Set(['.git', 'node_modules'])

export function createToolExecutor(config: ToolExecutorConfig) {
  const { filesRead } = config

  // Resolve the sandbox roots through symlinks once up front — cheap, and
  // means every per-call containment check is a plain string comparison.
  const allowedRoots = config.allowedCwds.map((dir) => realpathBestEffort(path.resolve(dir)))
  // The read-only tools may also open the session's spill files, wherever the spill dir is.
  const spillRoot = config.spillDir ? realpathBestEffort(path.resolve(config.spillDir)) : undefined
  const readRoots = spillRoot && allowedRoots.length > 0 ? [...allowedRoots, spillRoot] : allowedRoots

  async function execute(toolName: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    try {
      switch (toolName) {
        case 'Read':
          return await executeRead(input)
        case 'Write':
          return await executeWrite(input)
        case 'Edit':
          return await executeEdit(input)
        case 'Bash':
          return await executeBash(input, signal)
        case 'Grep':
          return await executeGrep(input, signal)
        case 'Glob':
          return await executeGlob(input)
        case 'LS':
          return await executeLS(input)
        default:
          return { content: '', error: `Unknown tool: ${toolName}` }
      }
    } catch (err) {
      // Belt-and-braces — no individual tool implementation should throw
      // (they all catch their own fs/process errors), but a tool call must
      // never take down the whole tool loop.
      return { content: '', error: `Tool ${toolName} failed: ${(err as Error).message ?? String(err)}` }
    }
  }

  // ── Path sandboxing ─────────────────────────────────────────────────

  /** Resolve symlinks for a path that may not exist yet — walks up to the
   *  nearest existing ancestor, realpaths that, then re-appends the tail. */
  function realpathBestEffort(absPath: string): string {
    try {
      return fs.realpathSync(absPath)
    } catch {
      let dir = path.dirname(absPath)
      const tail: string[] = [path.basename(absPath)]
      while (dir !== path.dirname(dir)) {
        try {
          const realDir = fs.realpathSync(dir)
          return path.join(realDir, ...tail.reverse())
        } catch {
          tail.push(path.basename(dir))
          dir = path.dirname(dir)
        }
      }
      return absPath
    }
  }

  /** Returns an error string if `target` falls outside every allowed root, else null. */
  function checkAllowedPath(target: string, roots: string[] = allowedRoots): string | null {
    if (roots.length === 0) return null
    const resolved = realpathBestEffort(path.resolve(target))
    const ok = roots.some((root) => resolved === root || resolved.startsWith(root + path.sep))
    if (ok) return null
    return `Path outside allowed sandbox directories: ${resolved}. Allowed: ${allowedRoots.join(', ')}`
  }

  /** `text` as the model gets it: whole when short, else head and tail plus the spill file's path. */
  function spillIfLarge(text: string, label: string, limit: number): string {
    if (text.length <= limit) return text
    if (!config.spillDir) return headAndTail(text, limit)
    try {
      return headAndTail(text, limit, saveSpill(config.spillDir, text, label, config.maxSpillFiles))
    } catch (err) {
      return headAndTail(text, limit, undefined, (err as Error).message)
    }
  }

  // ── Read ─────────────────────────────────────────────────────────────

  async function executeRead(input: Record<string, unknown>): Promise<ToolResult> {
    const filePath = typeof input.file_path === 'string' ? input.file_path.trim() : ''
    if (!filePath) return { content: '', error: 'file_path is required' }
    const resolved = path.resolve(filePath)
    const pathError = checkAllowedPath(resolved, readRoots)
    if (pathError) return { content: '', error: pathError }
    if (!fs.existsSync(resolved)) return { content: '', error: `File not found: ${resolved}` }
    const stat = await fsp.stat(resolved)
    if (stat.isDirectory()) return { content: '', error: `Path is a directory, not a file: ${resolved}` }
    const paged = input.offset !== undefined || input.limit !== undefined
    if (!paged && stat.size > READ_WHOLE_MAX_BYTES) {
      return {
        content: '',
        error:
          `File is ${stat.size} bytes, over the ${READ_WHOLE_MAX_BYTES}-byte limit for a whole read: ${resolved}. ` +
          'Pass offset and limit to read a part, or use Grep to find the lines you need.'
      }
    }

    let buf: Buffer
    try {
      buf = await fsp.readFile(resolved)
    } catch (err) {
      return { content: '', error: `Failed to read file: ${(err as Error).message}` }
    }
    if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      return { content: '', error: `File is binary (it has NUL bytes), so Read cannot show it: ${resolved}` }
    }
    const raw = buf.toString('utf-8')

    const lines = raw.split('\n')
    const offset = Number.isInteger(input.offset) && (input.offset as number) >= 0 ? (input.offset as number) : 0
    const limit =
      Number.isInteger(input.limit) && (input.limit as number) > 0 ? (input.limit as number) : DEFAULT_READ_LIMIT
    const slice = lines.slice(offset, offset + limit)

    filesRead.add(resolved)

    if (slice.length === 0) {
      return {
        content: offset > 0 ? `(no lines at offset ${offset} — file has ${lines.length} lines)` : '(empty file)'
      }
    }

    const numbered = slice.map((line, i) => {
      const lineNo = offset + i + 1
      const truncated = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]` : line
      return `${String(lineNo).padStart(6, ' ')}\t${truncated}`
    })
    const hasMore = offset + slice.length < lines.length
    const body = numbered.join('\n')
    return {
      content: hasMore
        ? `${body}\n\n[File has ${lines.length} lines total; showing ${offset + 1}-${offset + slice.length}. Pass a larger offset to continue.]`
        : body
    }
  }

  // ── Write ────────────────────────────────────────────────────────────

  async function executeWrite(input: Record<string, unknown>): Promise<ToolResult> {
    const filePath = typeof input.file_path === 'string' ? input.file_path.trim() : ''
    const content = typeof input.content === 'string' ? input.content : undefined
    if (!filePath) return { content: '', error: 'file_path is required' }
    if (content === undefined) return { content: '', error: 'content is required' }
    const resolved = path.resolve(filePath)
    const pathError = checkAllowedPath(resolved)
    if (pathError) return { content: '', error: pathError }

    if (fs.existsSync(resolved)) {
      const stat = await fsp.stat(resolved)
      if (stat.isDirectory()) return { content: '', error: `Path is a directory, not a file: ${resolved}` }
      if (!filesRead.has(resolved)) {
        return {
          content: '',
          error: `File exists and has not been read yet: ${resolved}. Read it first, then Write to overwrite it.`
        }
      }
    }

    try {
      await fsp.mkdir(path.dirname(resolved), { recursive: true })
      await fsp.writeFile(resolved, content, 'utf-8')
    } catch (err) {
      return { content: '', error: `Failed to write file: ${(err as Error).message}` }
    }
    filesRead.add(resolved)
    return { content: `File written: ${resolved} (${Buffer.byteLength(content, 'utf-8')} bytes)` }
  }

  // ── Edit ─────────────────────────────────────────────────────────────

  async function executeEdit(input: Record<string, unknown>): Promise<ToolResult> {
    const filePath = typeof input.file_path === 'string' ? input.file_path.trim() : ''
    const replaceAll = input.replace_all === true
    if (!filePath) return { content: '', error: 'file_path is required' }

    // One edit (old_string/new_string) and/or several (edits[]); all match the original file.
    const pairs: Array<{ old: unknown; new: unknown }> = []
    if (input.old_string !== undefined || input.new_string !== undefined) {
      pairs.push({ old: input.old_string, new: input.new_string })
    }
    if (input.edits !== undefined) {
      if (!Array.isArray(input.edits))
        return { content: '', error: 'edits must be an array of {old_string, new_string}' }
      for (const e of input.edits) {
        const item = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>
        pairs.push({ old: item.old_string, new: item.new_string })
      }
    }
    if (pairs.length === 0) return { content: '', error: 'old_string is required' }
    const multi = pairs.length > 1
    if (multi && replaceAll) return { content: '', error: 'replace_all works with one edit only, not with edits[]' }
    const name = (i: number) => (multi ? `edits[${i}].old_string` : 'old_string')
    const edits: Array<{ old: string; new: string }> = []
    for (const [i, p] of pairs.entries()) {
      if (typeof p.old !== 'string') return { content: '', error: `${name(i)} is required` }
      if (typeof p.new !== 'string') return { content: '', error: `${name(i).replace('old_', 'new_')} is required` }
      if (p.old === '') return { content: '', error: `${name(i)} must not be empty — use Write for new files` }
      if (p.old === p.new) {
        return { content: '', error: `${name(i)} and ${name(i).replace('old_', 'new_')} must differ` }
      }
      edits.push({ old: p.old, new: p.new })
    }

    const resolved = path.resolve(filePath)
    const pathError = checkAllowedPath(resolved)
    if (pathError) return { content: '', error: pathError }
    if (!fs.existsSync(resolved)) return { content: '', error: `File not found: ${resolved}` }
    if (!filesRead.has(resolved)) {
      return { content: '', error: `File has not been read yet: ${resolved}. Read it before editing.` }
    }

    let raw: string
    try {
      raw = await fsp.readFile(resolved, 'utf-8')
    } catch (err) {
      return { content: '', error: `Failed to read file: ${(err as Error).message}` }
    }

    const noneApplied = multi ? ' No edits were applied.' : ''
    const replacements: Array<Span & { text: string; edit: number }> = []
    const tiers = new Set<MatchTier>()
    for (const [i, edit] of edits.entries()) {
      const match = findMatches(raw, edit.old)
      if (!match) {
        return {
          content: '',
          error: `${name(i)} not found in ${resolved}.${noneApplied} ${missHint(raw, edit.old, edit.new)}`
        }
      }
      if (match.spans.length > 1 && !replaceAll) {
        const lines = match.spans.slice(0, 5).map((s) => lineOf(raw, s.start))
        const more = match.spans.length > 5 ? ', …' : ''
        return {
          content: '',
          error:
            `${name(i)} found ${match.spans.length} times in ${resolved} (lines ${lines.join(', ')}${more}).${noneApplied} ` +
            `Include more surrounding context to make it unique${multi ? '' : ', or pass replace_all: true'}.`
        }
      }
      tiers.add(match.tier)
      for (const span of match.spans) {
        const text = match.tier === 'exact' ? edit.new : adaptLineEndings(raw.slice(span.start, span.end), edit.new)
        replacements.push({ ...span, text, edit: i })
      }
    }
    replacements.sort((a, b) => a.start - b.start)
    for (let k = 1; k < replacements.length; k++) {
      const [a, b] = [replacements[k - 1], replacements[k]]
      if (b.start < a.end) {
        return {
          content: '',
          error: `edits[${Math.min(a.edit, b.edit)}] and edits[${Math.max(a.edit, b.edit)}] overlap in ${resolved}. Merge them into one edit.${noneApplied}`
        }
      }
    }

    // Replace the file's real text at each span; record where the new text lands for the snippet.
    let updated = ''
    let cursor = 0
    const written: Span[] = []
    for (const r of replacements) {
      updated += raw.slice(cursor, r.start)
      written.push({ start: updated.length, end: updated.length + r.text.length })
      updated += r.text
      cursor = r.end
    }
    updated += raw.slice(cursor)
    try {
      await fsp.writeFile(resolved, updated, 'utf-8')
    } catch (err) {
      return { content: '', error: `Failed to write file: ${(err as Error).message}` }
    }

    const n = replacements.length
    const how = [
      tiers.has('unicode') ? ' Matched after folding Unicode quotes, dashes and spaces.' : '',
      tiers.has('trailing-whitespace') ? ' Matched with trailing whitespace ignored.' : ''
    ].join('')
    return {
      content: `Edited ${resolved} (${n} replacement${n === 1 ? '' : 's'}).${how}\n${changeSnippets(updated, written)}`
    }
  }

  // ── Bash ─────────────────────────────────────────────────────────────

  async function executeBash(input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const command = typeof input.command === 'string' ? input.command : ''
    if (!command.trim()) return { content: '', error: 'command is required' }
    const blocked = publishReason(command)
    if (blocked) return { content: '', error: publishDenial(blocked) }
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? path.resolve(input.cwd) : config.cwd
    const pathError = checkAllowedPath(cwd)
    if (pathError) return { content: '', error: pathError }
    if (!fs.existsSync(cwd)) return { content: '', error: `cwd does not exist: ${cwd}` }

    const requested =
      Number.isInteger(input.timeout) && (input.timeout as number) > 0 ? (input.timeout as number) : undefined
    const timeoutMs = requested ? Math.min(requested, config.bashTimeout) : config.bashTimeout

    const { stdout, stderr, code, timedOut, aborted } = await runCommand(command, [], {
      cwd,
      timeoutMs,
      shell: true,
      signal
    })
    const combined = spillIfLarge(combineOutput(stdout, stderr), 'Bash', BASH_SPILL_CHARS)
    if (aborted) return { content: combined, error: 'Command aborted' }
    if (timedOut) return { content: combined, error: `Command timed out after ${timeoutMs}ms` }
    if (code !== 0) return { content: combined, error: `Command exited with code ${code}` }
    return { content: combined || '(command produced no output)' }
  }

  // ── Grep ─────────────────────────────────────────────────────────────

  async function executeGrep(input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const pattern = typeof input.pattern === 'string' ? input.pattern : ''
    if (!pattern) return { content: '', error: 'pattern is required' }
    const searchPath = typeof input.path === 'string' && input.path.trim() ? path.resolve(input.path) : config.cwd
    const pathError = checkAllowedPath(searchPath, readRoots)
    if (pathError) return { content: '', error: pathError }
    if (!fs.existsSync(searchPath)) return { content: '', error: `Path not found: ${searchPath}` }

    const outputMode =
      input.output_mode === 'content' || input.output_mode === 'count' ? input.output_mode : 'files_with_matches'

    const args: string[] = []
    if (outputMode === 'files_with_matches') args.push('--files-with-matches')
    else if (outputMode === 'count') args.push('--count')
    if (input['-i'] === true) args.push('--ignore-case')
    if (outputMode === 'content') {
      if (input['-n'] !== false) args.push('--line-number')
      if (Number.isInteger(input['-C'])) args.push('--context', String(input['-C']))
      if (Number.isInteger(input['-B'])) args.push('--before-context', String(input['-B']))
      if (Number.isInteger(input['-A'])) args.push('--after-context', String(input['-A']))
    }
    if (typeof input.glob === 'string' && input.glob) args.push('--glob', input.glob)
    if (typeof input.type === 'string' && input.type) args.push('--type', input.type)
    if (input.multiline === true) args.push('--multiline', '--multiline-dotall')
    args.push('--color', 'never', '--no-heading', '--', pattern, searchPath)

    const { stdout, stderr, code, timedOut, aborted } = await runCommand('rg', args, {
      cwd: config.cwd,
      timeoutMs: config.bashTimeout,
      signal
    })
    if (aborted) return { content: '', error: 'rg aborted' }
    if (timedOut) return { content: '', error: `rg timed out after ${config.bashTimeout}ms` }
    // rg exit codes: 0 = matches found, 1 = no matches (not an error), 2 = real error.
    if (code !== 0 && code !== 1) {
      return { content: '', error: stderr.trim() || `rg exited with code ${code}` }
    }

    let lines = stdout.split('\n').filter((l) => l.length > 0)
    if (lines.length === 0) return { content: 'No matches found' }
    const headLimit =
      Number.isInteger(input.head_limit) && (input.head_limit as number) > 0
        ? (input.head_limit as number)
        : GREP_DEFAULT_HEAD_LIMIT
    const truncated = lines.length > headLimit
    lines = lines.slice(0, headLimit)
    const body = lines.join('\n')
    return { content: truncated ? `${body}\n\n[output truncated to ${headLimit} lines]` : body }
  }

  // ── Glob ─────────────────────────────────────────────────────────────

  async function executeGlob(input: Record<string, unknown>): Promise<ToolResult> {
    const pattern = typeof input.pattern === 'string' ? input.pattern : ''
    if (!pattern) return { content: '', error: 'pattern is required' }
    const base = typeof input.path === 'string' && input.path.trim() ? path.resolve(input.path) : config.cwd
    const pathError = checkAllowedPath(base, readRoots)
    if (pathError) return { content: '', error: pathError }
    if (!fs.existsSync(base)) return { content: '', error: `Path not found: ${base}` }

    const regex = globToRegExp(pattern)
    // ripgrep lists the files .gitignore keeps; without rg, walk the tree.
    let results = await listWithRipgrep(base)
    if (!results) {
      results = []
      await walkDir(base, results)
    }

    const matched = results.filter((r) => regex.test(toPosixRelative(base, r.file)))
    matched.sort((a, b) => b.mtimeMs - a.mtimeMs)
    if (matched.length === 0) return { content: 'No files matched' }

    const truncated = matched.length > GLOB_MAX_RESULTS
    const body = matched
      .slice(0, GLOB_MAX_RESULTS)
      .map((m) => m.file)
      .join('\n')
    return { content: truncated ? `${body}\n\n[truncated to ${GLOB_MAX_RESULTS} of ${matched.length} matches]` : body }
  }

  // ── LS ───────────────────────────────────────────────────────────────

  async function executeLS(input: Record<string, unknown>): Promise<ToolResult> {
    const target = typeof input.path === 'string' && input.path.trim() ? path.resolve(input.path) : config.cwd
    const pathError = checkAllowedPath(target, readRoots)
    if (pathError) return { content: '', error: pathError }
    if (!fs.existsSync(target)) return { content: '', error: `Path not found: ${target}` }
    const stat = await fsp.stat(target)
    if (!stat.isDirectory()) return { content: '', error: `Not a directory: ${target}` }

    const ignoreGlobs = Array.isArray(input.ignore)
      ? input.ignore.filter((x): x is string => typeof x === 'string')
      : []
    const ignoreRegexes = ignoreGlobs.map(globToRegExp)

    let entries: Dirent[]
    try {
      entries = await fsp.readdir(target, { withFileTypes: true })
    } catch (err) {
      return { content: '', error: `Failed to list directory: ${(err as Error).message}` }
    }

    const rows: string[] = []
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (ignoreRegexes.some((re) => re.test(entry.name))) continue
      const full = path.join(target, entry.name)
      let kind: string
      let size = 0
      let mtime = ''
      try {
        const st = await fsp.stat(full)
        size = st.size
        mtime = st.mtime.toISOString()
        kind = entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file'
      } catch {
        kind = 'unreadable'
      }
      rows.push(`${kind.padEnd(6)} ${String(size).padStart(10)}  ${mtime}  ${entry.name}${kind === 'dir' ? '/' : ''}`)
    }
    if (rows.length === 0) return { content: '(empty directory)' }
    return { content: rows.join('\n') }
  }

  // ── Shared helpers ───────────────────────────────────────────────────

  /** Files under `dir` that ripgrep lists (it honours .gitignore, .ignore and .rgignore; hidden files
   *  stay in, `.git` and `node_modules` stay out), with mtimes. Null when rg cannot run. */
  async function listWithRipgrep(dir: string): Promise<Array<{ file: string; mtimeMs: number }> | null> {
    const args = ['--files', '--hidden', '--no-require-git', '--glob', '!.git/', '--glob', '!node_modules/', dir]
    const { stdout, code } = await runCommand('rg', args, { cwd: dir, timeoutMs: config.bashTimeout })
    // 0 = files listed, 1 = none, 2 = some paths unreadable (the rest still listed); -1 = rg did not start.
    if (code === null || code === -1 || (code === 2 && !stdout)) return null
    const out: Array<{ file: string; mtimeMs: number }> = []
    for (const file of stdout.split('\n')) {
      if (!file) continue
      try {
        out.push({ file, mtimeMs: (await fsp.stat(file)).mtimeMs })
      } catch {
        /* removed since rg listed it — skip */
      }
    }
    return out
  }

  /** Recursively collect files (not directories) under `dir`, skipping `.git`/`node_modules`. */
  async function walkDir(dir: string, out: Array<{ file: string; mtimeMs: number }>): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return // permission denied / not a directory — skip silently
    }
    for (const entry of entries) {
      if (entry.isDirectory() && LS_SKIP_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walkDir(full, out)
      } else {
        try {
          const st = await fsp.stat(full)
          out.push({ file: full, mtimeMs: st.mtimeMs })
        } catch {
          /* broken symlink or race with deletion — skip */
        }
      }
    }
  }

  return { execute }
}

// ── Free functions (no closure state — pure helpers) ─────────────────────

function combineOutput(stdout: string, stderr: string): string {
  return stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : stdout
}

function toPosixRelative(base: string, file: string): string {
  return path.relative(base, file).split(path.sep).join('/')
}

/** Escape one character for literal inclusion in a RegExp source string. */
function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

/**
 * Convert a glob pattern (`*`, `**`, `?`, `{a,b}`, `[abc]`) into a RegExp
 * anchored to a full match. `**` matches across path separators (zero or
 * more segments); a single `*`/`?` never crosses a `/`.
 */
function globToRegExp(glob: string): RegExp {
  let out = ''
  let i = 0
  const n = glob.length
  while (i < n) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      out += '.*'
      i += 2
      if (glob[i] === '/') i++ // swallow one following slash so '**/*.ts' also matches root files
      continue
    }
    if (c === '*') {
      out += '[^/]*'
      i++
      continue
    }
    if (c === '?') {
      out += '[^/]'
      i++
      continue
    }
    if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end === -1) {
        out += '\\{'
        i++
        continue
      }
      const options = glob
        .slice(i + 1, end)
        .split(',')
        .map((opt) => opt.split('').map(escapeRegExpChar).join(''))
      out += `(?:${options.join('|')})`
      i = end + 1
      continue
    }
    if (c === '[') {
      const end = glob.indexOf(']', i)
      if (end === -1) {
        out += '\\['
        i++
        continue
      }
      out += glob.slice(i, end + 1)
      i = end + 1
      continue
    }
    out += escapeRegExpChar(c)
    i++
  }
  return new RegExp(`^${out}$`)
}

// ── Process runner ─────────────────────────────────────────────────────

interface RunCommandResult {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  aborted: boolean
}

/**
 * Spawn `cmd` (argv-style, or shell:true for a raw command string) and collect output with a timeout.
 * The child leads its own process group, so a timeout or an abort kills the whole group: the shell
 * and every process it started, not only the shell.
 */
function runCommand(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number; shell?: boolean; signal?: AbortSignal }
): Promise<RunCommandResult> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ stdout: '', stderr: '', code: null, timedOut: false, aborted: true })
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, shell: opts.shell ?? false, detached: process.platform !== 'win32' })
    } catch (err) {
      resolve({ stdout: '', stderr: (err as Error).message, code: -1, timedOut: false, aborted: false })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false

    const killGroup = () => {
      try {
        if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL') // the group is already gone; make sure the child is too
      }
    }
    const finish = (result: Omit<RunCommandResult, 'stdout' | 'stderr'> & { stderr?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({
        stdout,
        stderr: result.stderr ?? stderr,
        code: result.code,
        timedOut: result.timedOut,
        aborted: result.aborted
      })
    }
    const onAbort = () => {
      if (settled) return
      killGroup()
      finish({ code: null, timedOut: false, aborted: true })
    }

    const timer = setTimeout(() => {
      if (settled) return
      killGroup()
      finish({ code: null, timedOut: true, aborted: false })
    }, opts.timeoutMs)
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf-8')
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf-8')
    })
    child.on('error', (err) => {
      finish({ code: -1, timedOut: false, aborted: false, stderr: stderr || err.message })
    })
    child.on('close', (code) => {
      finish({ code, timedOut: false, aborted: false })
    })
  })
}
