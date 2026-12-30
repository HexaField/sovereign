#!/usr/bin/env node
// The wind tunnel's `gh`: the image has no GitHub CLI, so this script sits on PATH as `gh` and answers the calls the
// task importer (packages/tasks/src/import.ts) makes, from mock-github over HTTP:
//
//   gh api <path> [--jq <expr>]                                  GET <path>; --jq takes `.a.b`, `.a.b != null`, `== null`
//   gh issue view <n> -R <owner/repo> --json <fields>            fields: title, state, url
//   gh pr view <n> -R <owner/repo> --json <fields>               fields: title, state, isDraft, url, headRefName
//
// Anything else (`gh auth token` among them) exits 1, as a missing gh would fail, so code that reads a token from gh
// behaves as it did before the shim. An HTTP error prints gh's `gh: <message> (HTTP <status>)` and exits 1.
//
// Environment: SWT_GH_API_URL — the mock's base URL (default http://mock-github:8910).

const API = (process.env.SWT_GH_API_URL || 'http://mock-github:8910').replace(/\/+$/, '')

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

/** The value after `flag`, or undefined. */
function option(args, flag) {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

async function get(path) {
  const res = await fetch(`${API}/${path.replace(/^\/+/, '')}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: 'token wind-tunnel' }
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) fail(`gh: ${body.message || res.statusText} (HTTP ${res.status})`)
  return body
}

/** The subset of jq the importer uses: a field path, optionally compared with null. */
function jq(value, expr) {
  const m = /^\s*(\.[\w.]*)\s*(?:(==|!=)\s*null)?\s*$/.exec(expr)
  if (!m) fail(`gh shim: unsupported --jq expression: ${expr}`)
  let v = value
  for (const key of m[1].split('.').filter(Boolean)) v = v == null ? null : (v[key] ?? null)
  if (m[2] === '==') return v === null
  if (m[2] === '!=') return v !== null
  return v
}

/** gh prints a string result raw and anything else as JSON. */
function print(v) {
  process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`)
}

/** `gh issue|pr view`: the REST answer in gh's --json field names. */
async function view(kind, args) {
  const n = args[2]
  const repo = option(args, '-R') ?? option(args, '--repo')
  const fields = option(args, '--json')
  if (!/^\d+$/.test(n ?? '') || !repo || !fields) fail(`gh shim: unsupported: gh ${args.join(' ')}`)
  const raw = await get(`repos/${repo}/${kind === 'pr' ? 'pulls' : 'issues'}/${n}`)
  const all = {
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    state: raw.merged ? 'MERGED' : String(raw.state).toUpperCase(),
    isDraft: Boolean(raw.draft),
    headRefName: raw.head?.ref
  }
  const out = {}
  for (const f of fields.split(',')) {
    if (!(f in all) || (kind === 'issue' && (f === 'isDraft' || f === 'headRefName')))
      fail(`gh shim: unsupported --json field: ${f}`)
    out[f] = all[f]
  }
  print(out)
}

const args = process.argv.slice(2)
try {
  if (args[0] === 'api' && args[1]) {
    const body = await get(args[1])
    const expr = option(args, '--jq')
    print(expr ? jq(body, expr) : body)
  } else if ((args[0] === 'issue' || args[0] === 'pr') && args[1] === 'view') {
    await view(args[0], args)
  } else {
    fail(`gh shim: unsupported: gh ${args.join(' ')}`)
  }
} catch (err) {
  fail(`gh: ${err.message}`)
}
