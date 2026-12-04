# Local models (`packages/local-models/`)

Turns llama.cpp model servers on and off and loads models onto them. Linux with systemd user units. The screen is System → Local models (`packages/client/AGENTS.md`).

## What it manages

- **Servers:** `localModels.servers`, each `{ id, label, port, unit, protected?, memoryMax?, conflicts? }`. The default list is a main server (9090, `llama-server.service`) and two locked ones (voice 9091, embeddings 9092).
- **Models:** `localModels.registry`, the `models.json` that the `llama-swap` script also reads. A load writes its `active` key only for the main server (the first unlocked one). A GGUF file under `models_dir` that no entry names can be added from the screen.
- **No state of its own.** The unit files say what a server serves and systemd says whether it runs. Only the operation in progress is held in memory, one at a time.

## A load

`manager.ts` writes the unit file and its `memory.conf` drop-in (the same unit `llama-swap` writes; the port comes from the server entry, not the registry flags), then `daemon-reload`, `reset-failed`, `restart`, and waits for `/health` with the new model. It fails at once when the unit dies or restarts, and after `loadTimeoutSec`. A failed load puts the old files back and restarts the old model if it ran. A Sovereign shutdown during a load leaves the unit loading.

## Memory rules, as code (`rules.ts`, numbers in `localModels.rules`)

| Rule | Check | `force` overrides |
| --- | --- | --- |
| RAM | file × `sizeFactor` + KV cache fits and leaves `keepRamFreeGiB` available | yes |
| GPU memory | file + `gttHeadroomGiB` ≤ free GTT − `gttReserveGiB` (skipped when the driver reports no GTT) | yes |
| One big model | no second server with a model over `bigModelGiB` | no |
| Very big model | a model over `soloModelGiB` runs with no other server | no |
| Memory cap | every load writes `MemoryMax` (`memoryMax`, default 32G) and `MemorySwapMax=0`; a start adds the drop-in to an unlocked unit that has no cap | — |

Memory that the replaced model holds counts as free. The KV size comes from the GGUF header (`gguf.ts`).

Two rules have no code here: this package sends no completions, so `cache_prompt: false` stays the batch client's duty.

## Locked servers (`protected: true`)

The API refuses stop and load with 403, with or without `force`. Start works, without `force`, and never writes the unit or a drop-in. To change a locked server, set `protected: false` in the config. Anything that can write the config (the Config tab, `PATCH /api/config`) can do that.

## API

`GET /api/local-models`; `POST /api/local-models/servers/:id/{start,stop,load}` (`load`: `{ model, force? }`; start and load answer 202, stop answers when done); `POST /api/local-models/models` (`{ key, file, label, ctx, basedOn? }`). WS channel `local-models`: `local-models.operation` (progress) and `local-models.changed`. Wire types: `@sovereign/core/local-models`.

## Agent backends

The model lists in `agentBackend.localLlm.endpoints` would go stale after a load. For endpoints on a loopback port of an unlocked server, `agent-backend/src/local-llm/served-models.ts` replaces the list with what the server answers, keeps the configured names as aliases (so a thread that stored one still reaches that server) and clamps `contextWindow` to the server's.

## Tests

Unit tests use a fake systemctl and fake HTTP (`testing.ts`). `integration.test.ts` drives real systemd and a real llama-server on a test-named unit and a free port. It never touches configured units. It runs only with these set:

- `SOVEREIGN_TEST_LOCAL_MODELS`: a `models.json` whose `models_dir` it may read.
- `SOVEREIGN_TEST_LOCAL_MODELS_FILES`: two small GGUF files under `models_dir`, comma separated.
- `SOVEREIGN_TEST_LLAMA_SERVER` (optional): the llama-server to use instead of the registry's `server_bin`.

Browser check (fake systemd inside the container): `./wind-tunnel/run.sh --ui --ui-script local-models-shots`.
