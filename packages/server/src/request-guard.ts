// Request guard: refuses requests a web page on another site makes through the
// user's browser.
//
// Sovereign has no login by design: the network (loopback, the tailnet) decides
// who reaches the port. That leaves the browser as the way in: any page the user
// opens can send requests to http://localhost:5801 or the tailnet name, and the
// browser sends them. This guard refuses them, for HTTP and for the WebSocket
// upgrade (browsers apply no CORS to WebSockets).
//
// A request is a browser request when it carries `Origin` or `Sec-Fetch-Site`.
// curl, the voice nodes, MCP clients and Node's fetch send neither, so the
// guard lets them through unchanged. For a browser request:
//   - `Sec-Fetch-Site: cross-site` is refused, except a top-level navigation to
//     the app shell (a link into Sovereign) and a no-cors read of
//     /api/files/view (a sandboxed page loading the files beside it). Neither
//     can read a response: Sovereign sends no CORS headers.
//   - an `Origin` is allowed only when its host:port is the request's own Host
//     (or X-Forwarded-Host, set by tailscale serve and the Vite dev proxy), or
//     when it is listed in `server.allowedOrigins`.
//   - the Host must be a local name: an IP literal, localhost, a single-label
//     name, a private suffix (.ts.net, .local, .lan, .internal, .home.arpa),
//     this machine's hostname, or the host of an allowed origin. A public DNS
//     name pointed at a local address (DNS rebinding) makes the page
//     same-origin with Sovereign; this check refuses it.

import os from 'node:os'
import net from 'node:net'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { RequestHandler } from 'express'

export interface RequestGuardOptions {
  /** Browser origins allowed besides the server's own (config `server.allowedOrigins`). Read per request. */
  allowedOrigins: () => readonly string[]
  /** Names of this machine; default `os.hostname()`. */
  localHostnames?: () => readonly string[]
}

export type GuardVerdict = { ok: true } | { ok: false; reason: string }

interface GuardedRequest {
  method?: string
  url?: string
  headers: IncomingHttpHeaders
}

const PRIVATE_SUFFIXES = ['.ts.net', '.local', '.lan', '.internal', '.home.arpa', '.localhost']

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name]
  const s = Array.isArray(v) ? v[0] : v
  return s?.split(',')[0]?.trim() || undefined
}

interface HostPort {
  hostname: string
  port: string | null
}

/** Parses a Host header value (`name`, `name:port`, `[v6]:port`). */
function parseHost(value: string | undefined): HostPort | null {
  if (!value) return null
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d{1,5}))?$/i.exec(value.trim())
  if (!m) return null
  return { hostname: m[1].toLowerCase().replace(/\.$/, ''), port: m[2] ?? null }
}

function parseOrigin(value: string): URL | null {
  try {
    const u = new URL(value)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

function originPort(u: URL): string {
  return u.port || (u.protocol === 'https:' ? '443' : '80')
}

/** The Origin names the host the request went to (default ports compare equal). */
function sameHost(origin: URL, host: HostPort | null): boolean {
  if (!host || origin.hostname.toLowerCase() !== host.hostname) return false
  return host.port === null ? origin.port === '' : host.port === originPort(origin)
}

function normalizedOrigins(list: readonly string[]): URL[] {
  return list.map((o) => parseOrigin(o.trim())).filter((u): u is URL => u !== null)
}

function isLocalHostname(hostname: string, opts: RequestGuardOptions, allowed: URL[]): boolean {
  const bare = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname
  if (net.isIP(bare)) return true
  if (bare === 'localhost' || !bare.includes('.')) return true
  if (PRIVATE_SUFFIXES.some((s) => bare.endsWith(s))) return true
  const names = (opts.localHostnames ? opts.localHostnames() : [os.hostname()]).map((n) => n.toLowerCase())
  if (names.includes(bare)) return true
  return allowed.some((u) => u.hostname.toLowerCase() === hostname)
}

function isAppNavigation(req: GuardedRequest): boolean {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  if (header(req.headers, 'sec-fetch-mode') !== 'navigate') return false
  if (header(req.headers, 'sec-fetch-dest') !== 'document') return false
  const url = req.url ?? '/'
  return !url.startsWith('/api/') && !url.startsWith('/ws') && !url.startsWith('/health')
}

/**
 * A sandboxed page under /api/files/view loading the files beside it: its origin is opaque (`null` or no
 * Origin), so its Referer must name this server. A page on another site (a `<script src>` to a file) sends
 * its own Referer, or none, and is refused.
 */
function isSandboxedFileRead(req: GuardedRequest, hosts: HostPort[]): boolean {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  const origin = header(req.headers, 'origin')
  if (!(req.url ?? '').startsWith('/api/files/view/') || (origin !== undefined && origin !== 'null')) return false
  const referer = parseOrigin(header(req.headers, 'referer') ?? '')
  return !!referer && hosts.some((h) => sameHost(referer, h))
}

export function checkRequest(req: GuardedRequest, opts: RequestGuardOptions): GuardVerdict {
  const origin = header(req.headers, 'origin')
  const site = header(req.headers, 'sec-fetch-site')
  if (origin === undefined && site === undefined) return { ok: true }

  const allowed = normalizedOrigins(opts.allowedOrigins())
  const host = parseHost(header(req.headers, 'host'))
  const forwarded = parseHost(header(req.headers, 'x-forwarded-host'))

  // Every host must be local: a rebound page is same-origin, so it can set X-Forwarded-Host itself.
  const hosts = [host, forwarded].filter((h): h is HostPort => h !== null)
  if (!hosts.length || !hosts.every((h) => isLocalHostname(h.hostname, opts, allowed))) {
    return { ok: false, reason: `host ${header(req.headers, 'host') ?? '(none)'} is not a local name` }
  }

  if (isSandboxedFileRead(req, hosts)) return { ok: true }

  if (site === 'cross-site') {
    if (isAppNavigation(req)) return { ok: true }
    return { ok: false, reason: 'cross-site request' }
  }

  if (origin === undefined) return { ok: true }
  const o = parseOrigin(origin)
  if (o && (sameHost(o, host) || sameHost(o, forwarded))) return { ok: true }
  if (o && allowed.some((a) => a.origin === o.origin)) return { ok: true }
  return { ok: false, reason: `origin ${origin} is not allowed` }
}

/** Express middleware: answers 403 to a refused request. Install before every route. */
export function createRequestGuard(opts: RequestGuardOptions): RequestHandler {
  return (req, res, next) => {
    const verdict = checkRequest({ method: req.method, url: req.originalUrl, headers: req.headers }, opts)
    if (verdict.ok) {
      next()
      return
    }
    console.warn(`[request-guard] refused ${req.method} ${req.originalUrl}: ${verdict.reason}`)
    res.status(403).json({ error: `refused: ${verdict.reason} (see server.allowedOrigins)` })
  }
}

/** `verifyClient` for the WebSocket server: the same check on the upgrade request; a refusal answers 403. */
export function createWsOriginVerifier(
  opts: RequestGuardOptions
): (
  info: { origin: string; secure: boolean; req: IncomingMessage },
  callback: (result: boolean, code?: number, message?: string) => void
) => void {
  return ({ req }, callback) => {
    const verdict = checkRequest({ method: req.method, url: req.url, headers: req.headers }, opts)
    if (verdict.ok) {
      callback(true)
      return
    }
    console.warn(`[request-guard] refused WebSocket upgrade ${req.url}: ${verdict.reason}`)
    callback(false, 403, 'Forbidden')
  }
}
