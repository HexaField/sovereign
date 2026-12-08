#!/usr/bin/env bash
# Sovereign Wind Tunnel — entry point.
#
# Usage:
#   ./wind-tunnel/run.sh                          # build + run all
#   ./wind-tunnel/run.sh --scenario s1            # run one scenario
#   ./wind-tunnel/run.sh --scenario s1,s3         # run specific scenarios
#   ./wind-tunnel/run.sh --no-build               # skip docker build
#   ./wind-tunnel/run.sh --keep                   # keep containers after run
#   ./wind-tunnel/run.sh --benchmark --scenario s18  # real LLM via host llama-server
#   ./wind-tunnel/run.sh --ui [--baseline]  # UI lane: client build + screenshots
#   ./wind-tunnel/run.sh --ui --ui-script theme-tabs-shots  # another UI script from src/ui
#
# SAFETY: All scenarios run inside Docker containers only.
# No --native flag exists — removed by design. The wind tunnel
# MUST NEVER connect to production Sovereign.
#
# Environment:
#   SOVEREIGN_URL   — override sovereign endpoint (default: http://localhost:5811)
#   MOCK_LLM_URL    — override mock LLM endpoint (default: http://localhost:8900)
#   MOCK_GITHUB_URL — override mock GitHub endpoint (default: http://localhost:8910)

set -euo pipefail
cd "$(dirname "$0")"

COMPOSE_FILE="docker/docker-compose.yml"
NO_BUILD=false
KEEP=false
AD4M=false
BENCHMARK=false
UI=false
SHOTS_PREFIX=after
UI_SCRIPT=thread-decisions-shots
BASELINE=
LITELLM=false
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build)  NO_BUILD=true; shift ;;
    --keep)      KEEP=true; shift ;;
    --native)    echo "✗ REFUSED — --native removed. The wind tunnel runs in Docker only." >&2; exit 1 ;;
    --benchmark) BENCHMARK=true; shift ;;
    --ad4m)      AD4M=true; shift ;;
    --ui)        UI=true; shift ;;
    --ui-script) UI_SCRIPT="$2"; shift 2 ;;
    --shots-prefix) SHOTS_PREFIX="$2"; shift 2 ;;
    --baseline)  BASELINE=--baseline; SHOTS_PREFIX=before; shift ;;
    --litellm)   LITELLM=true; shift ;;
    *)           EXTRA_ARGS+=("$1"); shift ;;
  esac
done

# ad4m lane: overlay the ad4m node, its link-server + provision step, and point
# the s10 scenario at the node's host-exposed MCP. Needs an executor image built
# from an ad4m checkout by ad4m/build-exec-image.sh (AD4M_EXEC_IMAGE, default
# swt-ad4m-exec:latest) and the vendored SDK's build (`pnpm run build` at the
# repo root makes vendor/coasys/ad4m/core/lib), which the provision step loads.
#
# The ad4m lane runs s10 by itself by default. s9 restarts the Sovereign
# container mid-suite; s10's waker then races that reconnect, so the two do not
# share one Sovereign instance. Run the base suite (s1–s9) via plain ./run.sh,
# the ad4m lane via ./run.sh --ad4m. Pass an explicit --scenario to override.
COMPOSE_ARGS=(-f "$COMPOSE_FILE")
if [[ "$AD4M" == "true" ]]; then
  COMPOSE_ARGS+=(-f "docker/docker-compose.ad4m.yml")
  export AD4M_EXEC_IMAGE="${AD4M_EXEC_IMAGE:-swt-ad4m-exec:latest}"
  if ! docker image inspect "$AD4M_EXEC_IMAGE" >/dev/null 2>&1; then
    echo "✗ ad4m lane: no executor image $AD4M_EXEC_IMAGE — build one with" >&2
    echo "    AD4M_SRC=<ad4m checkout> ./wind-tunnel/ad4m/build-exec-image.sh $AD4M_EXEC_IMAGE" >&2
    exit 1
  fi
  if [[ ! -f ../vendor/coasys/ad4m/core/lib/index.js ]]; then
    echo "✗ ad4m lane: the vendored SDK is not built (vendor/coasys/ad4m/core/lib) — run pnpm run build" >&2
    exit 1
  fi
  # Default the ad4m lane to s10 unless the caller chose scenarios explicitly.
  if [[ ! " ${EXTRA_ARGS[*]} " == *" --scenario "* ]]; then
    EXTRA_ARGS+=(--scenario s10)
  fi
  export AD4M_MCP_URL="${AD4M_MCP_URL:-http://localhost:14561}"
  export AD4M_PROVISION_FILE="${AD4M_PROVISION_FILE:-$(pwd)/ad4m/.provision/provision.json}"
  # Fresh Sovereign data per run. The bind mount below IS Sovereign's whole
  # /data/data, so a prior run's sessions + ad4m watch list would otherwise
  # persist — a stale watched perspective churns 404s after s9's restart and
  # delays the current mention's detection past s10's window. Clear via a root
  # container (the provision + sovereign containers write it as root).
  mkdir -p ad4m/.provision
  docker run --rm -v "$(pwd)/ad4m/.provision:/d" alpine:latest \
    sh -c 'rm -rf /d/* /d/.[!.]* 2>/dev/null || true' >/dev/null 2>&1 || true
fi

# Benchmark lane: overlay config that routes local-llm to the host's
# real llama-server (via host.docker.internal). Sovereign still runs
# inside Docker — only the inference call reaches the host.
if [[ "$BENCHMARK" == "true" ]]; then
  COMPOSE_ARGS+=(-f "docker/docker-compose.benchmark.yml")
  export SWT_BENCHMARK_MODE=1
fi

# LiteLLM lane: overlay config that sets SOVEREIGN_LITELLM_URL so Sovereign
# injects ANTHROPIC_BASE_URL into SDK subprocess env. In the wind tunnel,
# mock-llm acts as the litellm endpoint (it handles Anthropic format natively).
# For a test against a real LiteLLM + local model, run litellm separately on
# the host and pass SWT_LITELLM_URL=http://localhost:4000 explicitly.
if [[ "$LITELLM" == "true" ]]; then
  COMPOSE_ARGS+=(-f "docker/docker-compose.litellm.yml")
  export SWT_LITELLM_URL="${SWT_LITELLM_URL:-http://localhost:8900}"
  # Default s32 unless caller specified scenarios
  if [[ ! " ${EXTRA_ARGS[*]} " == *" --scenario "* ]]; then
    EXTRA_ARGS+=(--scenario s32)
  fi
fi

# UI lane: the image includes the client build (the server then serves it on
# :5811) and, instead of the scenarios, src/ui/thread-decisions-shots.ts seeds
# data through the API and takes the screenshots. See README "UI lane".
if [[ "$UI" == "true" ]]; then
  export SWT_WITH_CLIENT=1
fi

# Install deps if missing or older than package.json (a new dependency, e.g. playwright-core for --ui)
if [[ ! -f "node_modules/.package-lock.json" || "package.json" -nt "node_modules/.package-lock.json" ]]; then
  echo "📦 Installing wind-tunnel dependencies..."
  npm install --no-audit --no-fund 2>/dev/null
fi

# Docker mode — the only mode.
cleanup() {
  if [[ "$KEEP" == "false" ]]; then
    echo ""
    echo "🧹 Tearing down containers..."
    docker compose "${COMPOSE_ARGS[@]}" down -v --remove-orphans 2>/dev/null || true
  else
    echo ""
    echo "🔒 Keeping containers (--keep). Stop with:"
    echo "   docker compose ${COMPOSE_ARGS[*]} down -v (from wind-tunnel/)"
  fi
}
trap cleanup EXIT

# Build images
if [[ "$NO_BUILD" == "false" ]]; then
  echo "🔨 Building Docker images..."
  docker compose "${COMPOSE_ARGS[@]}" build
fi

# Start services
echo "🚀 Starting services..."
docker compose "${COMPOSE_ARGS[@]}" up -d

# Wait for health
echo "⏳ Waiting for services to become healthy..."
TIMEOUT=$([[ "$AD4M" == "true" ]] && echo 240 || echo 120)
ELAPSED=0
# Ask for the service by name: the whole JSON of a mock holds paths and project
# names that may contain "sovereign" too.
while ! docker compose "${COMPOSE_ARGS[@]}" ps --format '{{.Health}}' sovereign 2>/dev/null \
    | grep -qx healthy; do
  sleep 1
  ELAPSED=$((ELAPSED + 1))
  if [[ $ELAPSED -ge $TIMEOUT ]]; then
    echo "❌ Sovereign failed to become healthy within ${TIMEOUT}s"
    docker compose "${COMPOSE_ARGS[@]}" logs sovereign | tail -30
    exit 1
  fi
done
echo "✓ Services healthy"
echo ""

# UI lane: screenshots, not scenarios.
if [[ "$UI" == "true" ]]; then
  npx tsx "src/ui/${UI_SCRIPT}.ts" \
    --sovereign-url "http://localhost:5811" \
    --prefix "$SHOTS_PREFIX" $BASELINE \
    --out "$(pwd)/.screenshots"
  exit $?
fi

# Run scenarios
npx tsx src/main.ts \
  --sovereign-url "http://localhost:5811" \
  --mock-llm-url "http://localhost:8900" \
  --mock-github-url "http://localhost:8910" \
  "${EXTRA_ARGS[@]}"
