# seed/

Default content Sovereign copies into a **new** config dir on first boot.

- `seed/skills/<name>/` — skill folders copied into `<config dir>/skills/<name>/`.

The copy rule is **copy-if-missing**: a skill folder is copied only when `<config dir>/skills/<name>/` does not exist. Sovereign never overwrites, updates or deletes anything already in the config dir — the config dir is the user's private, version-controlled state. A skill removed from `seed/` in a later release stays in existing config dirs; only new installs (or a config dir where the folder is absent) receive it.

The folder is harness-neutral on purpose: it lives at the repo root, not inside `.claude/`, `.devin/` or any other harness folder. Skills here reach threads through `<config dir>/skills` (see `threadExtraSkills` in `packages/agent-backend/AGENTS.md`).
