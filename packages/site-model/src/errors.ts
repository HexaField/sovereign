// The error of a site's data. It sits in its own file so the loader and the ledger can both use it without a cycle.

/** A problem in the site's data. The message names the file. */
export class SiteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SiteError'
  }
}
