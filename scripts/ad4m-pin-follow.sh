#!/usr/bin/env bash
# Follow the ad4m executor: when the executor runs an SDK commit that the
# superproject does not pin, check the new pin in a sibling worktree, open a
# pull request for it, and merge it when every check passes. See "To move the
# pin" in the root AGENTS.md.
#
# With SOVEREIGN_URL set, this checkout is the one a running Sovereign serves
# from. Before the update, the script tests the running server against the new
# executor. After the merge, it fast-forwards this checkout and rebuilds its SDK.
# The running process keeps the old SDK. A restart happens only when that test
# failed: at once when no thread or subagent is working, else on the user's word
# (a notification, and a message to SOVEREIGN_NOTIFY_THREAD). The pin changes no
# Sovereign source, so a restart loads the new SDK without a rebuild.
#
# Usage: scripts/ad4m-pin-follow.sh [--dry-run]
#   --dry-run  do everything up to the commit (worktree, SDK build, checks, pin
#              line), then stop and keep the worktree. Nothing is committed or pushed.
#
# Environment:
#   AD4M_STATUS_FILE  (required) the executor's status.json: `deployed_sha`, `last_result`.
#   AD4M_HOST         (required) URL of the executor for the integration test.
#   AD4M_TOKEN_FILE   (required) JSON file with the executor token for the integration test.
#   AD4M_LOG_DIR      optional. Where the step logs go. Default: a new directory under ${TMPDIR:-/tmp}.
#   AD4M_BASE_REF     optional. The ref the worktree starts from. Default: origin/main.
#   SOVEREIGN_URL     optional. The running Sovereign this checkout serves, e.g.
#                     http://127.0.0.1:5801. Unset: the script stops after the merge.
#   SOVEREIGN_NOTIFY_THREAD  optional. A thread id that gets each notification
#                     as a message too, so a reply there can act on it.
#
# When a check (build, type check, tests, integration test) fails, the pin
# still goes to a pull request: a draft whose body names the failed check and
# holds the end of its log. The fix for the new SDK goes on that branch. The
# user gets a notification.
#
# Exit codes: 0 = nothing to do, or done (merged, a draft PR open, or dry run
#             with every check passed); non-zero = a step failed (worktree, SDK
#             build, install, push, merge, checkout update, restart). The user
#             gets a notification. A failed setup step keeps the worktree, with
#             the step's log in `AD4M_PIN_FAILURE.log`. The script edits no
#             Sovereign source except the pin line in AGENTS.md.

set -euo pipefail

DRY_RUN=0
case "${1:-}" in
  --dry-run) DRY_RUN=1 ;;
  '') ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

: "${AD4M_STATUS_FILE:?set AD4M_STATUS_FILE to the executor status.json}"
: "${AD4M_HOST:?set AD4M_HOST to the executor URL}"
: "${AD4M_TOKEN_FILE:?set AD4M_TOKEN_FILE to the executor token file}"
BASE_REF="${AD4M_BASE_REF:-origin/main}"
SOVEREIGN_URL="${SOVEREIGN_URL:-}"
SUBMODULE=vendor/coasys/ad4m

# The repo is the checkout this script lives in; the main checkout owns the
# shared .git directory, the dev certs and the built node-pty.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
COMMON_GIT="$(cd "$REPO" && cd "$(git rev-parse --git-common-dir)" && pwd)"
MAIN="$(dirname "$COMMON_GIT")"
[ -d "$COMMON_GIT/modules/$SUBMODULE" ] || die "no submodule objects at $COMMON_GIT/modules/$SUBMODULE: run git submodule update --init in the main checkout"

command -v jq >/dev/null || die "jq is required"
command -v gh >/dev/null || die "gh is required"

# 1. Does the executor run a release it deployed?
[ -r "$AD4M_STATUS_FILE" ] || die "cannot read $AD4M_STATUS_FILE"
LAST_RESULT="$(jq -r '.last_result // ""' "$AD4M_STATUS_FILE")"
DEPLOYED="$(jq -r '.deployed_sha // ""' "$AD4M_STATUS_FILE")"
if [ "$LAST_RESULT" != "deployed" ]; then
  exit 0
fi
[[ "$DEPLOYED" =~ ^[0-9a-f]{40}$ ]] || die "deployed_sha in the status file is not a full sha: '$DEPLOYED'"

# 2. Is it already the pin on main?
log "fetch origin"
git -C "$REPO" fetch --quiet origin
PINNED="$(git -C "$REPO" ls-tree origin/main "$SUBMODULE" | awk '{print $3}')"
[ -n "$PINNED" ] || die "origin/main has no $SUBMODULE entry"
if [ "$PINNED" = "$DEPLOYED" ]; then
  exit 0
fi

SHORT="${DEPLOYED:0:9}"
BRANCH="chore/ad4m-pin-$SHORT"
WT="${MAIN}-ad4m-pin-${SHORT}"

# 3. Is the PR already open?
if [ -n "$(git -C "$REPO" ls-remote --heads origin "$BRANCH")" ]; then
  log "branch $BRANCH is on origin: the pull request is already open"
  exit 0
fi
log "executor runs ${SHORT}, main pins ${PINNED:0:9}: moving the pin"

[ ! -e "$WT" ] || die "$WT exists from an earlier run: fix it by hand or remove it (git worktree remove --force)"
if git -C "$REPO" show-ref --verify --quiet "refs/heads/$BRANCH"; then
  die "local branch $BRANCH exists from an earlier run: delete it or use its worktree"
fi

LOG_DIR="${AD4M_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/ad4m-pin-${SHORT}.XXXXXX")}"
mkdir -p "$LOG_DIR"
log "step logs: $LOG_DIR"

# --- Sovereign: tools, notifications, active work -----------------------------

# sovereign_tool <name> <json arguments>: one call to a tool on Sovereign's MCP
# endpoint; the text of the result on stdout.
sovereign_tool() {
  local h=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream') sid
  sid="$(curl -s --max-time 30 -D - -o /dev/null "$SOVEREIGN_URL/api/mcp" "${h[@]}" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"ad4m-pin-follow","version":"1"}}}' \
    | tr -d '\r' | awk -F': ' 'tolower($1)=="mcp-session-id"{print $2}')"
  [ -n "$sid" ] || return 1
  curl -s --max-time 30 -o /dev/null "$SOVEREIGN_URL/api/mcp" "${h[@]}" -H "mcp-session-id: $sid" \
    -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  curl -s --max-time 60 "$SOVEREIGN_URL/api/mcp" "${h[@]}" -H "mcp-session-id: $sid" \
    -d "$(jq -cn --arg n "$1" --argjson a "$2" '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:$n,arguments:$a}}')" \
    | sed -n 's/^data: //; /^{/p' | jq -er '.result.content[0].text'
}

# tell <title> <body>: a notification to the user, and the same text to
# SOVEREIGN_NOTIFY_THREAD. Without SOVEREIGN_URL, only the log.
tell() {
  log "tell: $1. $2"
  [ -n "$SOVEREIGN_URL" ] || return 0
  sovereign_tool notifications_send "$(jq -cn --arg t "$1" --arg b "$2" '{title:$t,body:$b}')" >/dev/null \
    || log "the notification failed"
  [ -z "${SOVEREIGN_NOTIFY_THREAD:-}" ] \
    || sovereign_tool sessions_send "$(jq -cn --arg k "$SOVEREIGN_NOTIFY_THREAD" --arg t "[ad4m pin-follow] $1. $2" '{sessionKey:$k,text:$t}')" >/dev/null \
    || log "the message to $SOVEREIGN_NOTIFY_THREAD failed"
}

# A failed run tells the user. Each step that can fail sets FAIL_WHAT first.
FAIL_WHAT="the ad4m pin update"
trap 'rc=$?; [ "$rc" -eq 0 ] || [ "$DRY_RUN" -eq 1 ] || tell "ad4m pin update failed" "${FAIL_WHAT} failed (exit $rc). Logs: $LOG_DIR"' EXIT

# active_work: the labels of working threads and subagents, comma separated;
# empty = nothing works. A failed query counts as work.
active_work() {
  local threads agents
  threads="$(curl -sf --max-time 45 "$SOVEREIGN_URL/api/threads" \
    | jq -er '[(.threads // .)[] | select(.agentStatus != "idle" or ((.runningSubagents // 0) > 0)) | .label] | join(", ")')" \
    || threads="(the thread list did not answer)"
  agents="$(sovereign_tool agents_list '{}' \
    | jq -er '[.agents[] | select(.status == "working") | .label] | join(", ")')" \
    || agents="(the subagent list did not answer)"
  echo "${threads}${threads:+${agents:+, }}${agents}"
}

# running_compatible: the running server works against the new executor. Its
# SDK is the one on disk in this checkout (the old pin): ask the server through
# its SDK, then run the integration test here.
running_compatible() {
  curl -sf --max-time 30 "$SOVEREIGN_URL/api/ad4m/status" | jq -e '.connected == true and (.did | length > 0)'
  curl -sf --max-time 60 "$SOVEREIGN_URL/api/ad4m/perspectives" | jq -e '.perspectives | type == "array"' >/dev/null
  integration "$REPO"
}

STEP_NO=0
# step <name> <function>: run the function in the worktree, its output in a log.
# On failure the log goes into the worktree and the script stops, worktree kept.
step() {
  local name="$1" fn="$2" rc=0 file
  STEP_NO=$((STEP_NO + 1))
  file="$LOG_DIR/$(printf '%02d' "$STEP_NO")-$name.log"
  log "step $STEP_NO: $name"
  FAIL_WHAT="the $name step (log: $file)"
  set +e
  ( set -euo pipefail; "$fn" ) >"$file" 2>&1
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if [ -d "$WT" ]; then cp "$file" "$WT/AD4M_PIN_FAILURE.log"; fi
    log "FAILED: step $STEP_NO ($name), exit $rc. Log: $file"
    log "The worktree stays at $WT for a fix; the log is $WT/AD4M_PIN_FAILURE.log"
    tail -n 30 "$file" >&2 || true
    exit 1
  fi
}

# --- steps (each runs with cwd = the worktree, except create_worktree) ---------

create_worktree() {
  git -C "$REPO" worktree add "$WT" -b "$BRANCH" "$BASE_REF"
}

setup_worktree() {
  cd "$WT"
  git submodule update --init --reference "$COMMON_GIT/modules/$SUBMODULE" "$SUBMODULE"
  if [ -e "$MAIN/.certs" ] && [ ! -e .certs ]; then ln -s "$MAIN/.certs" .certs; fi
}

checkout_sdk() {
  cd "$WT/$SUBMODULE"
  git fetch --tags origin
  git cat-file -e "$DEPLOYED^{commit}" 2>/dev/null || git fetch origin "$DEPLOYED"
  git checkout --quiet "$DEPLOYED"
  test "$(git rev-parse HEAD)" = "$DEPLOYED"
}

build_sdk() {
  cd "$WT/$SUBMODULE/core"
  # No lockfile: an untracked one in the submodule fails the commit hook.
  pnpm install --ignore-workspace --config.lockfile=false
  # The SDK's own tsc (TypeScript 4.9) reports type errors in the SDK's sources
  # but still emits, so its exit status does not count; the lib check below does.
  ./node_modules/.bin/tsc || true
  npx rollup -c rollup.config.js
  grep -q mintSubscriptionId lib/index.js
  # A fresh lib: built after this run began.
  test -n "$(find lib/index.js -newer "$LOG_DIR/.started")"
  cd ..
  # Built files are untracked or ignored; a dirty tracked file is a surprise.
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    git status --porcelain --untracked-files=no
    echo "the SDK tree has modified tracked files after the build" >&2
    exit 1
  fi
}

install_deps() {
  cd "$WT"
  pnpm install
  # pnpm skips install scripts: node-pty's native binary comes from the main checkout.
  local src dst
  src="$(ls -d "$MAIN"/node_modules/.pnpm/node-pty@*/node_modules/node-pty 2>/dev/null | head -n 1)"
  dst="$(ls -d "$WT"/node_modules/.pnpm/node-pty@*/node_modules/node-pty 2>/dev/null | head -n 1)"
  [ -d "$src/build" ] || { echo "no node-pty build in the main checkout" >&2; exit 1; }
  [ -n "$dst" ] || { echo "no node-pty in the worktree" >&2; exit 1; }
  cp -R "$src/build" "$dst/"
}

build_all() { cd "$WT" && pnpm run build; }
check_all() { cd "$WT" && pnpm -r check; }
test_all() { cd "$WT" && pnpm test; }

integration() { # integration [dir]: the worktree, or the checkout given
  cd "${1:-$WT}"
  local json="$LOG_DIR/integration${1:+-running}.json"
  rm -f "$json"
  SOVEREIGN_AD4M_IT=1 SOVEREIGN_AD4M_HOST="$AD4M_HOST" SOVEREIGN_AD4M_TOKEN_FILE="$AD4M_TOKEN_FILE" \
    pnpm exec vitest run packages/tasks/src/ad4m.integration.test.ts --reporter=json --outputFile="$json"
  # It skips when the executor does not answer: a skip is a failure here.
  jq -e '.numPassedTests >= 1 and .numFailedTests == 0 and .numPendingTests == 0 and .numTodoTests == 0' "$json" >/dev/null \
    || { echo "the integration test did not run to a pass (skipped or failed):"; jq -c '{numPassedTests,numFailedTests,numPendingTests}' "$json"; exit 1; }
  jq -c '{numPassedTests,numFailedTests,numPendingTests}' "$json"
}

SDK_VERSION=""
update_pin_line() {
  cd "$WT"
  SDK_VERSION="$(git -C "$SUBMODULE" describe --tags --exact-match 2>/dev/null || true)"
  SDK_VERSION="${SDK_VERSION#v}"
  if [ -z "$SDK_VERSION" ]; then
    SDK_VERSION="$(jq -r '.version' "$SUBMODULE/core/package.json")"
  fi
  [ -n "$SDK_VERSION" ] && [ "$SDK_VERSION" != null ] || { echo "no SDK version found" >&2; exit 1; }
  echo "$SDK_VERSION" >"$LOG_DIR/sdk-version"
  # The line reads: currently `<sha>`, the `staging` release <version>;
  local pattern='currently `[0-9a-f]{7,40}`, the `[a-z]+` release [^;]+;'
  grep -Eq "$pattern" AGENTS.md || { echo "AGENTS.md has no 'currently \`sha\`, the \`staging\` release ...;' pin line" >&2; exit 1; }
  local replacement="currently \`${DEPLOYED:0:9}\`, the \`staging\` release ${SDK_VERSION};"
  local tmp
  tmp="$(mktemp "$WT/AGENTS.md.XXXXXX")"
  sed -E "s/$pattern/$replacement/" AGENTS.md >"$tmp"
  cat "$tmp" >AGENTS.md
  rm -f "$tmp"
  grep -Fq "$replacement" AGENTS.md || { echo "the pin line substitution matched nothing" >&2; exit 1; }
}

# The only files a run may change: the pin, its lockfile effects, the pin line.
check_tree() {
  cd "$WT"
  local extra
  extra="$(git status --porcelain --untracked-files=no | awk '{print $2}' | grep -vxE "AGENTS.md|$SUBMODULE|pnpm-lock.yaml" || true)"
  if [ -n "$extra" ]; then
    echo "unexpected changes (a step edited Sovereign source):" >&2
    echo "$extra" >&2
    exit 1
  fi
}

# check <name> <function>: like step, but a failure stops only the remaining
# checks. The pin still goes to a pull request, a draft that carries the log:
# the new SDK broke Sovereign, and the fix belongs on that branch.
FAILED_STEP=""
FAILED_LOG=""
check() {
  local name="$1" fn="$2" rc=0 file
  [ -z "$FAILED_STEP" ] || return 0
  STEP_NO=$((STEP_NO + 1))
  file="$LOG_DIR/$(printf '%02d' "$STEP_NO")-$name.log"
  log "check $STEP_NO: $name"
  set +e
  ( set -euo pipefail; "$fn" ) >"$file" 2>&1
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    FAILED_STEP="$name"
    FAILED_LOG="$file"
    log "FAILED: check $STEP_NO ($name), exit $rc. Log: $file"
  fi
}
result() { # result <name>: passed, failed, or not run
  if [ "$FAILED_STEP" = "$1" ]; then echo "failed"
  elif [ -n "$(ls "$LOG_DIR"/*-"$1".log 2>/dev/null)" ]; then echo "passed"
  else echo "not run"; fi
}

: >"$LOG_DIR/.started"

RESTART_NEEDED=""
if [ -n "$SOVEREIGN_URL" ]; then
  log "test the running server against the new executor"
  if ( set -euo pipefail; running_compatible ) >"$LOG_DIR/00-running.log" 2>&1; then
    log "the running server works with the new executor"
  else
    RESTART_NEEDED=1
    log "the running server fails against the new executor; log: $LOG_DIR/00-running.log"
  fi
fi

step create-worktree create_worktree
step setup-worktree setup_worktree
step checkout-sdk checkout_sdk
step build-sdk build_sdk
step install install_deps
step pin-line update_pin_line
check build build_all
check check check_all
check test test_all
check integration integration
step tree check_tree

SDK_VERSION="$(cat "$LOG_DIR/sdk-version")"
if [ "$DRY_RUN" -eq 1 ]; then
  log "dry run: stopping before the commit (failed check: ${FAILED_STEP:-none}). Worktree kept at $WT"
  [ -z "$FAILED_STEP" ]
  exit $?
fi

# 6. Commit, push, open the pull request.
TEST_SUMMARY="$(sed -E 's/\x1b\[[0-9;]*m//g' "$LOG_DIR"/*-test.log 2>/dev/null | grep -E '^ *Tests +[0-9]+' | tail -n 1 | sed -E 's/^ +//' || true)"
INTEGRATION_SUMMARY="$(jq -r '"\(.numPassedTests) passed, \(.numFailedTests) failed, \(.numPendingTests) skipped"' "$LOG_DIR/integration.json" 2>/dev/null || result integration)"
TITLE="ad4m: SDK pin to ${SHORT} (${SDK_VERSION}), the release the executor runs"
RESULTS="- \`pnpm run build\`: $(result build)
- \`pnpm -r check\`: $(result check)
- \`pnpm test\`: $(result test)${TEST_SUMMARY:+ (${TEST_SUMMARY})}
- ad4m integration test (real executor): ${INTEGRATION_SUMMARY}"
FAILURE=""
if [ -n "$FAILED_STEP" ]; then
  FAILURE="
## The check that failed: ${FAILED_STEP}

The new SDK breaks Sovereign. Fix the break on this branch, then mark the pull request ready. The last lines of the log:

\`\`\`
$(sed -E 's/\x1b\[[0-9;]*m//g' "$FAILED_LOG" | tail -n 60)
\`\`\`
"
fi

log "commit"
cd "$WT"
git add AGENTS.md "$SUBMODULE"
if ! git diff --quiet -- pnpm-lock.yaml; then git add pnpm-lock.yaml; fi
git commit --quiet -F - <<EOF
$TITLE

The executor runs ad4m ${DEPLOYED}, release ${SDK_VERSION}. Main pinned ${PINNED:0:9}.
Checks run on this branch, in a new worktree, with the SDK rebuilt:
${RESULTS}
EOF

log "push $BRANCH"
git push origin "$BRANCH:$BRANCH"
[ -n "$(git ls-remote --heads origin "$BRANCH")" ] || die "$BRANCH is not on origin after the push"

NEXT="The script merges this pull request because every check passed. It restarts the running service only when the service fails against the new executor."
[ -z "$FAILED_STEP" ] || NEXT=""
BODY="$(cat <<EOF
## What

Moves the ad4m SDK pin from \`${PINNED:0:9}\` to \`${SHORT}\` (${SDK_VERSION}).

## Why

The executor runs ${SHORT}. The SDK and the executor must be the same release, because the RPC and event API change between releases.

## How

A script made this branch in a new worktree. It checked out the SDK commit, rebuilt the SDK, and ran the checks. It changed only the pin and the pin line in \`AGENTS.md\`.

## Test results

${RESULTS}
${FAILURE}
${NEXT}
EOF
)"
log "open the pull request${FAILED_STEP:+ (draft: $FAILED_STEP failed)}"
FAIL_WHAT="opening the pull request"
PR_URL="$(gh pr create --base main --head "$BRANCH" --title "$TITLE" --body "$BODY" ${FAILED_STEP:+--draft} | tail -n 1)"
log "pull request: $PR_URL"

# 7. Remove the worktree. --force is needed because it holds a submodule.
log "remove the worktree"
cd "$REPO"
git worktree remove --force "$WT"

if [ -n "$FAILED_STEP" ]; then
  tell "ad4m ${SDK_VERSION} breaks Sovereign" "The ${FAILED_STEP} check failed. The draft ${PR_URL} needs a fix on its branch."
  exit 0
fi

# 8. Merge.
log "merge $PR_URL"
FAIL_WHAT="the merge of $PR_URL"
gh pr merge "$PR_URL" --merge
[ "$(gh pr view "$PR_URL" --json state --jq .state)" = MERGED ]
git branch -D "$BRANCH" >/dev/null

[ -n "$SOVEREIGN_URL" ] || { log "done: merged"; exit 0; }

# 9. Bring this checkout, the one the running service serves, to the merge. The
# running process keeps the SDK it loaded; the next start loads the new one.
sync_checkout() {
  cd "$REPO"
  [ "$(git branch --show-current)" = main ] || { echo "the checkout is on '$(git branch --show-current)', not main" >&2; exit 1; }
  [ -z "$(git status --porcelain --untracked-files=no)" ] || { git status --short >&2; echo "the checkout has uncommitted changes" >&2; exit 1; }
  git pull --ff-only origin main
  git submodule update --init "$SUBMODULE"
  WT="$REPO" build_sdk
  cd "$REPO"
  pnpm install
}
step sync-checkout sync_checkout

if [ -z "$RESTART_NEEDED" ]; then
  log "done: merged; the running service works with the new executor, so it needs no restart"
  exit 0
fi

# 10. The running service fails against the new executor: restart it now when
# nothing works, else ask the user.
ACTIVE="$(active_work)"
if [ -n "$ACTIVE" ]; then
  tell "Sovereign needs a restart for ad4m ${SDK_VERSION}" "The running service fails against the new executor (log: $LOG_DIR/00-running.log). Working now: ${ACTIVE}. Say go to restart it (bin/sovereign restart in $REPO), or no-go."
  exit 0
fi
log "restart the service: nothing works"
FAIL_WHAT="the restart after ad4m ${SDK_VERSION}"
"$REPO/bin/sovereign" restart
for _ in $(seq 1 24); do
  if curl -sf --max-time 10 "$SOVEREIGN_URL/api/ad4m/status" | jq -e '.connected == true' >/dev/null; then
    log "done: merged and restarted; the service is connected to the executor"
    exit 0
  fi
  sleep 5
done
FAIL_WHAT="the AD4M connection after the restart"
exit 1
