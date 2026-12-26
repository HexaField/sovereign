// Measured cosine similarity of (intention, PR title) pairs: nomic-embed-text through the local embeddings server,
// both sides with the `search_query: ` prefix (`embedText(text, 'search_query')` in @sovereign/embeddings).
// 19 pairs, three intentions. `onTopic` is a person's judgement of whether the PR serves the intention.
// The unit test reads this file and never calls the server. Measure again when the embedding model changes.

export interface MeasuredPair {
  intention: string
  title: string
  onTopic: boolean
  similarity: number
}

const PASSKEY = 'Let people sign in with a passkey instead of a password.'
const REPORT = 'Make the weekly report export to PDF and CSV.'
const BATTERY = 'Run the sensor gateway on battery for a week without a charge.'

export const MEASURED_PAIRS: MeasuredPair[] = [
  { intention: PASSKEY, title: 'Add WebAuthn registration endpoint', onTopic: true, similarity: 0.609 },
  { intention: PASSKEY, title: 'Show passkey prompt on the login page', onTopic: true, similarity: 0.801 },
  { intention: PASSKEY, title: 'Fix session cookie expiry after sign-in', onTopic: true, similarity: 0.614 },
  { intention: PASSKEY, title: 'Remove the password reset email flow', onTopic: true, similarity: 0.617 },
  { intention: PASSKEY, title: 'Bump the chart library to v4', onTopic: false, similarity: 0.493 },
  { intention: PASSKEY, title: 'Translate the pricing page into German', onTopic: false, similarity: 0.48 },
  { intention: PASSKEY, title: 'Speed up image resizing in the upload worker', onTopic: false, similarity: 0.503 },
  { intention: REPORT, title: 'Add CSV export for the weekly report', onTopic: true, similarity: 0.924 },
  { intention: REPORT, title: 'Render report tables to PDF with page breaks', onTopic: true, similarity: 0.645 },
  { intention: REPORT, title: 'Schedule the report email for Monday morning', onTopic: true, similarity: 0.654 },
  { intention: REPORT, title: 'Add dark mode to the settings screen', onTopic: false, similarity: 0.474 },
  { intention: REPORT, title: 'Migrate the build from webpack to vite', onTopic: false, similarity: 0.525 },
  { intention: REPORT, title: 'Rate-limit the public search API', onTopic: false, similarity: 0.507 },
  { intention: BATTERY, title: 'Lower the radio duty cycle between readings', onTopic: true, similarity: 0.602 },
  { intention: BATTERY, title: 'Batch uploads to cut wake-ups', onTopic: true, similarity: 0.517 },
  { intention: BATTERY, title: 'Report battery voltage in the status packet', onTopic: true, similarity: 0.681 },
  { intention: BATTERY, title: 'Redesign the marketing site header', onTopic: false, similarity: 0.406 },
  { intention: BATTERY, title: 'Add a Spanish locale to the mobile app', onTopic: false, similarity: 0.499 },
  { intention: BATTERY, title: 'Update the contributor guide', onTopic: false, similarity: 0.498 }
]
