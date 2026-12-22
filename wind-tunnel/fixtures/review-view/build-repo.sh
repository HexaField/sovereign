#!/usr/bin/env bash
# Builds the Review view fixture (src/ui/review-view-shots.ts): one repo, two pull request branches and a worktree
# for each. Identity, dates and git settings are fixed, so every build gives the same commit shas: the Sovereign image
# runs this, and the UI script runs it again on the host to learn the shas it gives the mock GitHub. It adds no remote;
# the image does that (docker/sovereign.Dockerfile).
#
#   main (2 commits, checked out in <dir>/org/basket)
#   feat/stock-hold     2 commits off main, worktree <dir>/work/basket-hold, DIRTY (one edit, one new file)
#   feat/basket-count   2 commits off main and a merge of side/basket-copy, worktree <dir>/work/basket-count, clean
#
#   bash build-repo.sh <dir that does not exist yet>
set -euo pipefail

root="$1"
[[ -e "$root" ]] && { echo "build-repo: $root exists already" >&2; exit 1; }
repo="$root/org/basket"
mkdir -p "$root/org" "$root/work"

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
put() { # <path> <line>…: writes the file
  local file="$repo/$1"
  shift
  mkdir -p "$(dirname "$file")"
  printf '%s\n' "$@" > "$file"
}

git init -q -b main "$repo"
put README.md '# Basket' 'A small shop basket.'
put src/shelf.ts 'export const shelf: string[] = []'
commit '2026-11-02T09:00:00Z' 'Basket: shelf and checkout'
put src/basket.ts 'export const basket: string[] = []' 'export const total = (): number => basket.length'
commit '2026-11-03T09:00:00Z' 'Add the basket total'

g checkout -qb feat/stock-hold
put src/hold.ts 'export const held = new Map<string, number>()' 'export const hold = (id: string, n: number): void => { held.set(id, n) }'
commit '2026-11-10T10:00:00Z' 'Hold stock while an order is placed'
put src/hold.ts 'export const held = new Map<string, number>()' 'export const hold = (id: string, n: number): void => { held.set(id, n) }' 'export const release = (id: string): void => { held.delete(id) }'
put src/cancel.ts "import { release } from './hold.js'" 'export const cancel = (id: string): void => release(id)'
commit '2026-11-11T10:00:00Z' 'Release held stock on cancel'

g checkout -q main
g checkout -qb feat/basket-count
put src/basket.ts 'export const basket: string[] = []' 'export const total = (): number => basket.length' 'export const count = (): number => basket.length'
commit '2026-11-12T10:00:00Z' 'Count the items in the basket'
g checkout -qb side/basket-copy
put src/copy.ts "export const empty = 'Your basket is empty'"
commit '2026-11-13T10:00:00Z' 'Reword the empty basket text'
g checkout -q feat/basket-count
put src/header.ts "import { count } from './basket.js'" 'export const badge = (): string => String(count())'
commit '2026-11-14T10:00:00Z' 'Show the count in the header'
GIT_COMMITTER_DATE='2026-11-15T10:00:00Z' GIT_AUTHOR_DATE='2026-11-15T10:00:00Z' \
  g merge -q --no-ff -m 'Merge side/basket-copy into feat/basket-count' side/basket-copy

g checkout -q main
g worktree add -q "$root/work/basket-hold" feat/stock-hold
g worktree add -q "$root/work/basket-count" feat/basket-count

# The hold worktree has work in progress: an edit and a new file
printf '%s\n' 'export const held = new Map<string, number>()' 'export const hold = (id: string, n: number): void => { held.set(id, n); console.log(id) }' 'export const release = (id: string): void => { held.delete(id) }' > "$root/work/basket-hold/src/hold.ts"
printf '%s\n' 'Expire holds after an hour.' > "$root/work/basket-hold/NOTES.md"
