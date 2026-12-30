# Sovereign wind-tunnel test image.
# Builds from source and runs headlessly with mock LLM endpoints.
#
#   docker build -f wind-tunnel/docker/sovereign.Dockerfile -t swt-sovereign .
#
# Run context: repo root (so COPY . gets the full monorepo).

FROM node:22-bookworm AS build

WORKDIR /app

# Install pnpm
RUN corepack enable && corepack prepare pnpm@latest --activate

# Copy everything — monorepo packages change together so fine-grained
# cache layers offer diminishing returns vs maintenance cost.
COPY . .

# Install with dev deps (needed for build tooling).
RUN NODE_ENV=development pnpm install --no-frozen-lockfile

# Build all server-side packages.
# The client build is skipped unless WITH_CLIENT=1 (the UI lane, run.sh --ui):
# headless scenarios don't serve the UI. The vite config reads dev TLS certs
# that the build context leaves out (.dockerignore), so the UI build makes
# throwaway ones; they only matter to the dev server.
ARG WITH_CLIENT=0
RUN pnpm -r --filter '!@sovereign/client' build
RUN if [ "$WITH_CLIENT" = "1" ]; then \
      mkdir -p .certs && \
      openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
        -keyout .certs/localhost.key -out .certs/localhost.cert && \
      pnpm --filter @sovereign/client build && rm -rf .certs; \
    fi

# The codegraph CLI ships inside the @colbymchenry/codegraph dependency (with its
# own Node). No telemetry from the image.
ENV DO_NOT_TRACK=1

# Graphcoder fixture (s48, s49): graphcoder-server's tiny-ts project, committed
# and indexed on main. Two branches carry a change for s49 (the structure of a
# change): structure-base adds a test, feature changes the code on top
# (wind-tunnel/fixtures/graphcoder-change). main stays checked out.
RUN mkdir -p /app/.wt-fixtures/graphcoder && \
    cp -r packages/graphcoder-server/test-fixtures/tiny-ts /app/.wt-fixtures/graphcoder/tiny-ts && \
    cd /app/.wt-fixtures/graphcoder/tiny-ts && \
    git init -q -b main && git add -A && \
    git -c user.email=wt@example.com -c user.name=wt commit -qm fixture && \
    git checkout -qb structure-base && git apply /app/wind-tunnel/fixtures/graphcoder-change/1-base.patch && \
    git add -A && git -c user.email=wt@example.com -c user.name=wt commit -qm 'test add' && \
    git checkout -qb feature && git apply /app/wind-tunnel/fixtures/graphcoder-change/2-head.patch && \
    git -c user.email=wt@example.com -c user.name=wt commit -qam 'change math' && \
    git checkout -q main && \
    /app/packages/graphcoder-server/node_modules/.bin/codegraph init .

# Forge review fixture (src/ui/forge-review-shots.ts): one pull request as two
# commits with fixed shas (wind-tunnel/fixtures/forge-review/build-repo.sh).
# The checkout alone sits in org/, the folder the script makes an org of. Its
# origin URL names a GitHub repo, which Forge discovery reads; insteadOf sends
# git's fetches to the bare copy beside the org, so none leaves the container.
RUN fixture=/app/.wt-fixtures/forge-review && url=https://github.com/acme-labs/pantry.git && \
    bash wind-tunnel/fixtures/forge-review/build-repo.sh $fixture/org/pantry && \
    git clone -q --bare $fixture/org/pantry $fixture/origin/pantry.git && \
    cd $fixture/org/pantry && \
    git remote add origin $url && \
    git config url.$fixture/origin/pantry.git.insteadOf $url && \
    git fetch -q origin && \
    /app/packages/graphcoder-server/node_modules/.bin/codegraph init .

# Work view fixture (src/ui/work-view-shots.ts): nine pull request branches,
# two with a worktree (wind-tunnel/fixtures/work-view/build-repo.sh). Same
# origin trick as above; the worktrees sit in work/, beside the org folder.
RUN fixture=/app/.wt-fixtures/work-view && url=https://github.com/acme-labs/basket.git && \
    bash wind-tunnel/fixtures/work-view/build-repo.sh $fixture && \
    git clone -q --bare $fixture/org/basket $fixture/origin/basket.git && \
    cd $fixture/org/basket && \
    git remote add origin $url && \
    git config url.$fixture/origin/basket.git.insteadOf $url && \
    git fetch -q origin && \
    /app/packages/graphcoder-server/node_modules/.bin/codegraph init .

# ── Runtime stage ────────────────────────────────────────────────────
FROM node:22-bookworm-slim

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@latest --activate && \
    apt-get update && apt-get install -y --no-install-recommends curl git python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

# Turn off optional native deps that the wind tunnel does not exercise. The
# image has no Chromium: browser tools and PDF export answer with an error.
ENV SEMBLE_MCP=off
# The bundled codegraph CLI on PATH: the code index (and through it Graphcoder)
# runs it; without it the code index stays off. Sessions keep the tool set they
# had before it was reachable: no codegraph MCP server.
ENV PATH=/app/packages/graphcoder-server/node_modules/.bin:$PATH
ENV CODEGRAPH_MCP=off
ENV DO_NOT_TRACK=1
# Let the Claude Code SDK run as root inside the container.
ENV IS_SANDBOX=1

COPY --from=build /app /app

# A `gh` on PATH that answers the task importer's calls from mock-github
# (wind-tunnel/docker/gh-shim.mjs); every other gh call fails as a missing gh would.
COPY wind-tunnel/docker/gh-shim.mjs /usr/local/bin/gh
RUN chmod 755 /usr/local/bin/gh

# Config + data dirs for headless operation
RUN mkdir -p /data/config /data/data
COPY wind-tunnel/docker/config.json /data/config/config.json

ENV SOVEREIGN_CONFIG_DIR=/data/config
ENV SOVEREIGN_DATA_DIR=/data/data
ENV HOST=0.0.0.0
ENV PORT=5801

# The mock LLM URL gets injected via docker-compose or run args.
ENV ANTHROPIC_API_KEY=sk-ant-mock-key-wind-tunnel
# ANTHROPIC_BASE_URL set by compose

EXPOSE 5801

HEALTHCHECK --interval=2s --timeout=3s --retries=15 \
  CMD curl -sf http://localhost:5801/health || exit 1

CMD ["node", "packages/server/dist/index.js"]
