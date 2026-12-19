#!/usr/bin/env bash
# Builds the Forge review fixture repo: main holds base/, the branch
# feat/reservation-ledger holds head/. Identity, dates and git settings are
# fixed, so every build gives the same two commit shas: the Sovereign image
# runs this, and src/ui/forge-review-shots.ts runs it again on the host to
# learn the shas it gives the mock GitHub. It adds no remote; the image does
# that (docker/sovereign.Dockerfile).
#
#   bash build-repo.sh <dir that does not exist yet>
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$1"
[[ -e "$repo" ]] && { echo "build-repo: $repo exists already" >&2; exit 1; }

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=Alex GIT_AUTHOR_EMAIL=alex@example.com
export GIT_COMMITTER_NAME=Alex GIT_COMMITTER_EMAIL=alex@example.com

g() {
  git -C "$repo" -c core.autocrlf=false -c core.excludesFile=/dev/null \
    -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"
}
commit() { # <date> <message>
  g add -A
  GIT_AUTHOR_DATE="$1" GIT_COMMITTER_DATE="$1" g commit -qm "$2"
}

git init -q -b main "$repo"
cp -R "$here/base/." "$repo/"
cp -R "$here/mental-models" "$repo/mental-models" # the concept tree (config forge.mentalModels); same on both sides
commit '2026-11-02T09:00:00Z' 'Pantry: shelf and checkout'

g checkout -qb feat/reservation-ledger
g rm -qr .
cp -R "$here/head/." "$repo/"
cp -R "$here/mental-models" "$repo/mental-models"
commit '2026-11-30T16:00:00Z' 'Reserve stock while an order is placed'

# A later push to the same pull request: one more file on top of the head. The
# UI script moves the mock's head to it to see the graph survive a push.
g checkout -qb feat/reservation-ledger-push
cat > "$repo/src/stock/expiry.ts" <<'TS'
import { ReservationLedger } from './ledger.js'

/** Release the reservations of orders that were never completed. */
export function expireStale(ledger: ReservationLedger, stale: string[]): number {
  for (const orderId of stale) ledger.release(orderId)
  return stale.length
}
TS
commit '2026-12-01T09:00:00Z' 'Expire reservations of abandoned orders'

g checkout -q main
