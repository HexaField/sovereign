// Concept trees — a repo's mental-model folder (config `forge.mentalModels`), read at a ref with `git show`
// through the repo's local checkout (no checkout switch). The folder's README holds an "## Index": a nested
// list of links to the pages. Each page's title is its first "# " heading; a link to a page the ref does not
// hold is dropped, and its children hang from the nearest page that exists.

import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ConceptPage, ConceptTree } from '@sovereign/core'

const execFileAsync = promisify(execFile)

/** Folder files that are not part of the tree. */
const SKIPPED = new Set(['GLOSSARY.md', 'CONVENTIONS.md'])
const ROOT = 'README.md'

/** The links of the README's "## Index" section, in order, with the parent each one is nested under. */
export function parseConceptIndex(readme: string): Array<{ path: string; title: string; parent: string | null }> {
  const at = readme.search(/^## Index\s*$/m)
  if (at < 0) return []
  const out: Array<{ path: string; title: string; parent: string | null }> = []
  const seen = new Set<string>()
  const stack: Array<{ indent: number; path: string }> = []
  for (const line of readme.slice(at).split('\n').slice(1)) {
    if (line.startsWith('## ')) break
    const m = /^(\s*)[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)/.exec(line)
    if (!m) continue
    const target = m[3].split('#')[0].replace(/^\.\//, '')
    if (!target.endsWith('.md') || /^[a-z]+:|^\//i.test(target) || SKIPPED.has(path.posix.basename(target))) continue
    const indent = m[1].replace(/\t/g, '    ').length
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop()
    const parent = stack[stack.length - 1]?.path ?? null
    stack.push({ indent, path: target })
    if (seen.has(target)) continue
    seen.add(target)
    out.push({ path: target, title: m[2].trim(), parent })
  }
  return out
}

/** Runs `git <args>` in `cwd` and answers stdout; rejects when git fails. */
export type GitRun = (cwd: string, args: string[]) => Promise<string> | string

const runGit: GitRun = async (cwd, args) =>
  (await execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 })).stdout

export interface ConceptSource {
  repo: string
  /** The folder inside the repo ("mental-models"). */
  path: string
  /** A branch, tag or commit. */
  ref: string
}

export interface ConceptLoader {
  /**
   * The tree of `src` in the checkout, or undefined when the ref, the folder or its README is not there.
   * `remote` is the checkout's remote name, tried as `<remote>/<ref>` when the ref itself is no local name.
   */
  load(checkout: string, remote: string | undefined, src: ConceptSource): Promise<ConceptTree | undefined>
}

/** A loader that reads each (repo, folder, commit) once. */
export function createConceptLoader(git: GitRun = runGit): ConceptLoader {
  const bySha = new Map<string, ConceptTree | undefined>()

  const resolve = async (checkout: string, remote: string | undefined, ref: string) => {
    for (const name of remote ? [ref, `${remote}/${ref}`] : [ref]) {
      try {
        const sha = (await git(checkout, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`])).trim()
        if (sha) return sha
      } catch {
        /* try the next name */
      }
    }
    return undefined
  }

  return {
    async load(checkout, remote, src) {
      const sha = await resolve(checkout, remote, src.ref)
      if (!sha) return undefined
      const key = `${src.repo}\n${src.path}\n${sha}`
      if (bySha.has(key)) return bySha.get(key)
      const dir = src.path.replace(/^\/+|\/+$/g, '')
      const read = async (file: string): Promise<string | undefined> => {
        try {
          return await git(checkout, ['show', `${sha}:${path.posix.join(dir, file)}`])
        } catch {
          return undefined
        }
      }
      const readme = await read(ROOT)
      let tree: ConceptTree | undefined
      if (readme !== undefined) {
        const heading = (text: string | undefined) => text && /^# +(.+?)\s*$/m.exec(text)?.[1]
        const pages: ConceptPage[] = [{ id: ROOT, title: heading(readme) || dir || ROOT, parent: null }]
        // A missing page stands for the page it hangs from, so its children reach the nearest page that exists.
        const effective = new Map<string, string>([[ROOT, ROOT]])
        for (const entry of parseConceptIndex(readme)) {
          const text = await read(entry.path)
          const parent = (entry.parent && effective.get(entry.parent)) || ROOT
          if (text === undefined) {
            effective.set(entry.path, parent)
            continue
          }
          effective.set(entry.path, entry.path)
          pages.push({ id: entry.path, title: heading(text) || entry.title, parent })
        }
        tree = { repo: src.repo, ref: sha, pages }
      }
      bySha.set(key, tree)
      return tree
    }
  }
}
