import type { AuthoredRecord, AuthoredStore } from './authored.js'

// Where a mention goes: to the thread that wrote the message it answers, to the thread that
// wrote in the same parent a moment ago, or to presence-internal. Pure; the waker supplies the
// facts (what the mention links to, the parents) and the server the thread check.

export type Route =
  | { kind: 'explicit'; threadId: string; answered: string; postedAt: number }
  | { kind: 'probable'; threadId: string; postedAt: number }
  | { kind: 'presence' }

export interface RouteInput {
  store: Pick<AuthoredStore, 'byInstance' | 'inParent'>
  perspective: string
  /** The mention's parents (channel, call record), nearest first. */
  parents: string[]
  /** Addresses the mention replies to (`replyTargets`). */
  answered: string[]
  /** A thread that wrote in the parent no later than this long before `now` can be a probable reply. */
  windowMs: number
  now: number
  enabled: boolean
  /** False for a thread that was deleted: the mention goes on to the next candidate, then presence-internal. */
  threadExists: (threadId: string) => boolean
}

/**
 * Explicit first: a mention that answers a message a thread wrote goes to that thread, however
 * old. Else the newest thread that wrote under one of the mention's parents within the window.
 * Else presence-internal. A route never names a thread that does not exist.
 */
export function decideRoute(input: RouteInput): Route {
  if (!input.enabled) return { kind: 'presence' }
  const { store, perspective } = input
  for (const address of input.answered) {
    const hit = store.byInstance(perspective, address)
    if (hit && input.threadExists(hit.threadId)) {
      return { kind: 'explicit', threadId: hit.threadId, answered: address, postedAt: hit.at }
    }
  }
  for (const parent of input.parents) {
    const hit = store
      .inParent(perspective, parent)
      .find((r: AuthoredRecord) => input.now - r.at <= input.windowMs && input.threadExists(r.threadId))
    if (hit) return { kind: 'probable', threadId: hit.threadId, postedAt: hit.at }
  }
  return { kind: 'presence' }
}

// ── What a mention replies to ──────────────────────────────────────────────────

export interface LinkRef {
  source: string
  predicate: string
  target: string
}

/** The last path segment of a predicate, lower case, with separators removed: `we://responds_to` → `respondsto`. */
const leaf = (predicate: string): string => (predicate.split(/[/:#]/).pop() ?? '').toLowerCase().replace(/[_-]/g, '')

/** A link from the message to what it answers (`respondsTo`, `inThread`, `replyTo`). */
const FORWARD = new Set(['respondsto', 'inthread', 'replyto', 'inreplyto'])
/** A link from what is answered to the message (WE's `we://response`: a reply hangs off what it answers). */
const BACKWARD = new Set(['response', 'responses', 'reply', 'replies'])

/**
 * The addresses `message` answers, from its links: those it points at with a respondsTo or
 * inThread link, and those that point at it with a response link. Each address once, in
 * the order found.
 */
export function replyTargets(message: string, links: { outgoing: LinkRef[]; incoming: LinkRef[] }): string[] {
  const out: string[] = []
  const add = (a: string) => {
    if (a && a !== message && !out.includes(a)) out.push(a)
  }
  for (const l of links.outgoing) if (FORWARD.has(leaf(l.predicate))) add(l.target)
  for (const l of links.incoming) if (BACKWARD.has(leaf(l.predicate))) add(l.source)
  return out
}
