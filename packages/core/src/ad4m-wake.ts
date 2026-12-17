/**
 * The text of an AD4M mention wake, and how many messages before the mention
 * it carries. Config (`ad4m.wake`) holds it; the waker reads it at every wake.
 *
 * Template syntax:
 * - `{name}` is replaced by a value. An unknown name stays as written.
 * - `[[ ... ]]` is a segment: if any placeholder inside it is empty, the whole
 *   segment is left out. It may span lines.
 * - A line that is empty after rendering is dropped.
 *
 * Template placeholders: `{body}` (the text), `{address}` (the item),
 * `{author}`, `{verified}` (a label below), `{timestamp}`, `{via}` (a label
 * below), `{parents}`, `{ancestors}`, `{context}` (the preceding messages, one
 * `contextLine` each).
 *
 * `contextLine` placeholders: `{author}` (last 6 characters of the DID),
 * `{time}` (HH:MM:SS, UTC), `{text}` (clipped).
 *
 * `routed` holds the wake of a mention delivered to the thread that wrote in the
 * space (see Ad4mRoutingConfig). Both templates take every placeholder above plus
 * `{wake}` (the plain wake, rendered from `template`), `{answered}` (the item of
 * ours the mention replies to; empty for a probable reply), `{postedAt}` (when
 * the thread last wrote in that parent) and `{presenceThread}` (the presence-internal
 * thread to hand a stray message to).
 */
export interface Ad4mWakeConfig {
  template: string
  /** How many messages before the item (same parent) the wake carries. 0 = none. */
  contextMessages: number
  contextLine: string
  /** The wake of a mention routed to the thread that wrote in the space. */
  routed: {
    /** The mention is a reply to a message this thread wrote. */
    explicit: string
    /** The mention came soon after this thread wrote in the same parent; nothing links it to that message. */
    probable: string
  }
  labels: {
    verified: string
    unverified: string
    /** `{via}` when a mention link woke the agent. */
    viaLink: string
    /** `{via}` when the agent's name or DID in the text woke it. */
    viaText: string
    /** `{parents}` when the mention has none. */
    unknownParents: string
  }
}

export const DEFAULT_AD4M_WAKE: Ad4mWakeConfig = {
  template: [
    '[AD4M] You were mentioned[[: "{body}"]]',
    'Item: {address}',
    '[[By: {author} ({verified})]]',
    '[[At: {timestamp}]]',
    '[[Matched by: {via}]]',
    'Parents: {parents}',
    '[[Ancestors: {ancestors}]]',
    '[[Before it:',
    '{context}]]'
  ].join('\n'),
  contextMessages: 5,
  contextLine: '{author} {time}: {text}',
  routed: {
    explicit: [
      '[AD4M reply] This message answers one you wrote in this space ({answered}).',
      '{wake}',
      'Check that it continues your own conversation there. If it does not, hand it to the presence-internal thread with sessions_send to {presenceThread} and do not act on it.'
    ].join('\n'),
    probable: [
      '[AD4M probable reply] You wrote in this space at {postedAt}, and this message came soon after. Nothing links it to your message: it may be a reply, or a coincidence.',
      '{wake}',
      'Confirm that it continues your own conversation in this space: it must answer what you wrote or follow from it, not only come after it. If it does not, hand it to the presence-internal thread with sessions_send to {presenceThread} and do not act on it.'
    ].join('\n')
  },
  labels: {
    verified: 'signature verified',
    unverified: 'signature NOT verified',
    viaLink: 'a mention link',
    viaText: 'your name or DID in the text; a mention link may also exist',
    unknownParents: '(unknown)'
  }
}

/**
 * Where a mention goes. Config `ad4m.routing`, read at each wake.
 * A mention that replies to a message one of Sovereign's threads wrote through the AD4M
 * tools goes to that thread; a mention in the parent such a thread wrote in within
 * `windowMs` goes to the most recent one as a probable reply; any other goes to
 * presence-internal.
 */
export interface Ad4mRoutingConfig {
  /** false = every mention goes to presence-internal, as before. */
  enabled: boolean
  /** How long after a thread wrote in a parent a mention there counts as a probable reply, in ms. */
  windowMs: number
  /** How long a record of who wrote what is kept, in ms. Must be at least `windowMs`. */
  retainMs: number
}

export const DEFAULT_AD4M_ROUTING: Ad4mRoutingConfig = {
  enabled: true,
  windowMs: 10 * 60_000,
  // A reply to an old message still routes: an explicit reply needs the record, not the window.
  retainMs: 7 * 24 * 3_600_000
}
