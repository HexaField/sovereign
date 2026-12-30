/** What the chat input shows when POST /api/uploads refuses or fails: the
 *  server's `{ error }` (a too-large file answers 413 `<name> is larger than 2 GB`,
 *  the limit being config `uploads.maxFileMb`), else the HTTP status. The client
 *  checks no size itself, so the server's setting is the only limit. */
export async function uploadFailure(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown }
    if (typeof body?.error === 'string' && body.error) return body.error
  } catch {
    /* not JSON: a proxy page or an empty body */
  }
  return `File upload failed: ${res.status}`
}
