// A small BM25 ranker for tool schemas: the harness scores a user message
// against the deferred tools at turn start (`ToolSearchRegistry.loadFor`).
// Tokens are lowercase words of 3+ letters without stop words, with a light
// suffix stem, so "scheduled", "schedules" and "schedule" meet.

const K1 = 1.2
const B = 0.75

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'these',
  'those',
  'who',
  'how',
  'what',
  'when',
  'where',
  'which',
  'why',
  'does',
  'did',
  'are',
  'was',
  'were',
  'you',
  'your',
  'can',
  'could',
  'would',
  'should',
  'will',
  'please',
  'use',
  'any',
  'all',
  'from',
  'into',
  'about',
  'there',
  'here',
  'have',
  'has',
  'not',
  'but',
  'its',
  'our',
  'out',
  'too',
  'then',
  'than',
  'also',
  'just',
  'some',
  'get',
  'got',
  'let',
  'now',
  'one',
  'each',
  'only',
  'more',
  'most',
  'other',
  'they',
  'them',
  'their',
  'been',
  'being',
  'like'
])

const SUFFIXES = ['ing', 'ed', 'es', 's']

/** The stem of a lowercase word: one suffix off, then a final "e", each only when 4+ letters stay. */
function stem(word: string): string {
  let w = word
  for (const suffix of SUFFIXES) {
    if (w.endsWith(suffix) && !w.endsWith('ss') && w.length - suffix.length >= 4) {
      w = w.slice(0, -suffix.length)
      break
    }
  }
  return w.endsWith('e') && w.length > 4 ? w.slice(0, -1) : w
}

/** Words of 3+ letters, stop words dropped, stemmed. `snake_case`, `mcp__a__b` and camelCase split. */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
    .map(stem)
}

export interface Bm25Score {
  /** The BM25 score. */
  score: number
  /** The share of the query's distinct terms the document holds, 0 to 1. */
  coverage: number
}

export interface Bm25Index {
  /** Every document's score for the query, in document order. */
  score(query: string): Bm25Score[]
}

/** An index over documents given as token lists. */
export function createBm25Index(docs: string[][]): Bm25Index {
  const n = docs.length
  const avgLen = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, n)
  const freqs = docs.map((d) => {
    const f = new Map<string, number>()
    for (const t of d) f.set(t, (f.get(t) ?? 0) + 1)
    return f
  })
  const docCount = new Map<string, number>()
  for (const f of freqs) for (const t of f.keys()) docCount.set(t, (docCount.get(t) ?? 0) + 1)
  const idf = (t: string) => {
    const df = docCount.get(t) ?? 0
    return Math.log(1 + (n - df + 0.5) / (df + 0.5))
  }
  return {
    score(query) {
      const terms = [...new Set(tokenize(query))]
      return freqs.map((f, i) => {
        let score = 0
        let held = 0
        for (const t of terms) {
          const tf = f.get(t)
          if (!tf) continue
          held++
          score += (idf(t) * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * docs[i].length) / avgLen))
        }
        return { score, coverage: terms.length ? held / terms.length : 0 }
      })
    }
  }
}
