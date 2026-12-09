---
name: reviewable-pr
description: Write a pull request description that a reviewer can work through step by step in the Forge. It covers the What, Why and How format, the change map, and the change-map block that binds each bullet to the code it describes, checked with `graphcoder change-map check`. It also explains what Graphcoder computes and how the Forge shows the result. Use it whenever you open a PR, push to one, or update its description, in any repo whose PRs the Forge shows.
---

# Reviewable pull requests

A reviewer reads a PR in the order its description gives. In the Forge, a PR card has three tabs:

- **Overview**: state, CI, reviewers and the structure summary (modules, symbols, reach, tests).
- **Review**: the What, Why and How sections of the description.
- **Graph diff**: the review steps of the description on the left, the changed symbols as a graph in the middle, the text diff on the right. A step filters the graph and the text diff to the code that the step names. A last step, "Other changes", holds every change unit that no shift or bullet holds. A description that passes the check has none.

The steps come from the description you write. A step shows the right code only when the description binds it to that code. This skill tells you how to write a description that does that, and how to prove it with a script. The aim: the reviewer spends attention on the change, not on finding where it is.

## What Graphcoder computes

Graphcoder indexes both sides of a change with codegraph: the merge base of the PR with its base branch, and the head commit. From the two indexes it computes:

- **Change units.** The units of code the PR changes:
  - A **symbol unit** for each added, changed, moved or removed symbol. Its id is `<path>#<container chain>.<name>`, for example `src/stock/ledger.ts#ReservationLedger.reserve`. Containers are class, struct, interface, trait, enum, namespace and module. When two symbols in one file get the same id, the id gets `@<kind>`, then `~<n>` in line order. Whitespace in an id becomes `_`.
  - A **file unit** (id: the file path) for the changed lines of a file outside every changed symbol (imports, top-level statements, blank lines), or for a changed file that has no changed symbol (docs, config, lockfiles, CSS).
- **The graph diff.** The changed symbols, the code edges that the PR adds, removes or keeps between them (calls, instantiates, extends, implements, overrides, references, type_of, returns), the unchanged symbols at the other end of an added or removed edge, and the class or module that holds each drawn symbol.
- **The structure summary.** Modules touched, reach (the most hops between two changed symbols), and the tests that statically reach the change.

Each unit must belong to exactly one review step. The change-map block in the description assigns them.

## The process

1. **List the units.** Run, from a checkout that holds both commits:

   ```
   graphcoder change-map list --repo <checkout> --base <base branch or sha> --head <head sha or branch>
   ```

   It prints the units by file. The CLI lives in the Sovereign repo: run it as `node <sovereign checkout>/packages/graphcoder-cli/dist/index.js` after `pnpm --filter @sovereign/graphcoder-cli build` there. `--repo` may point at any git repository, not only Sovereign. The command fetches nothing: fetch the base and head first. It indexes both sides in a scratch worktree, so it takes seconds on a small repo and longer on a large one.

2. **Group the units.** Decide the single idea of the PR, then the few groups that a reviewer should read in order: the core idea first, then the layers that follow from it, then clients and callers, then tests and docs. Each group has bullets. A bullet names one file or a tight set of files, or a few symbols, and says what changed in terms of types, functions and behaviour. A step should be small enough to review in one sitting.

3. **Write the description** in the format below.

4. **Write the block.** At the end of the description, add one line per bullet that binds it to units.

5. **Check it.**

   ```
   graphcoder change-map check --repo <checkout> --base <base> --head <head> --body <file>
   ```

   Exit 0 means that every unit is in exactly one bullet and every entry names a changed unit. Exit 1 lists the problems. Exit 2 is an error (a missing commit, a bad argument). Fix the problems and check again until it exits 0. Use `--body -` to read the description from stdin.

6. **Open or update the PR** with the checked description (`gh pr create --body-file <file>`, `gh pr edit <n> --body-file <file>`).

7. **After every push that changes the code, do steps 1, 4 and 5 again.** New units need a bullet, and removed units leave entries that name nothing. Update the size table and the test counts in the same edit. A stale description is a bug.

## The description format

Write in short sentences, in the active voice, with one statement per sentence. Use the real names of files, types and functions. Describe the base against the head: never mention an earlier version of the PR or what an intermediate commit did. Cite no private plans or paths. The description must stand alone.

```markdown
### What

One paragraph: what the PR does. No background.

### Why

One paragraph: the problem, need or constraint behind it.

### How

#### Mental model shifts

- Before: <what a reviewer believed>. Now: <what is true after this PR>.

#### Change map

One idea: <the single idea of the PR, in one sentence>.

**1. <Group title> (≈ +<added> / −<removed>)**

- `path/to/file.ts`: <what changed: types, functions, behaviour>.
- `path/a.ts`, `path/b.ts`: <what changed>.

**2. <Group title> (≈ +N / −M)**

- ...

Reading order: <files in the order to read them>.

<contract blocks, tables, diagrams, before/after screenshots>

| Area           | +   | −   |
| -------------- | --- | --- |
| Implementation | N   | M   |
| Tests          | N   | M   |
| Docs           | N   | M   |

<test plan and results>

<!-- change-map v1
s1: <entries>
1.1: <entries>
1.2: <entries>
2.1: <entries>
-->
```

Rules for the parts:

- **Mental model shifts** are optional. A small fix has none. Give one bullet per shift that a reviewer must update in their head.
- **The change map** is required. Groups are numbered, bold lines (`**1. Title**`) followed by bullets. The parser reads only groups that have bullets. Say which changes are mechanical (renames, moved code, generated files), so the reviewer can skim them. Put tables and paragraphs after the groups, never more bullets: the parser reads a bullet after a group as part of it.
- **Contracts**: show changed or new interfaces as TypeScript or Rust types in fenced code.
- **Diagrams**: ASCII, tables, or Mermaid. A `;` inside a Mermaid block ends a statement, so use none. Parse each Mermaid block with the `mermaid` package before you push.
- **Screenshots** are required for any visible change: one pair per changed surface, Before from the base branch and After from the head, side by side, with test data only. Write "new screen" where there is no Before. Check every pixel.
- **Connective text**: one or two sentences per part. Never repeat in prose what a diagram or table shows.
- **Size table**: from `git diff --numstat <base>...HEAD`, split into implementation, tests, docs, and generated files or lockfiles when the PR touches them.

## The change-map block

```
<!-- change-map v1
s1: src/stock/ledger.ts
1.1: src/stock/ledger.ts#ReservationLedger src/stock/ledger.ts#ReservationLedger.reserve
1.2: src/stock/ledger.test.ts
2.1: src/orders/
3.1: docs/ README.md
-->
```

- **Placement**: an HTML comment, so GitHub does not show it. It may sit anywhere in the description, with its opening `<!-- change-map v1` at the start of a line. There is one block per description. Fenced code is ignored.
- **Keys**: `sN` is the Nth mental model shift. `G.B` is bullet B of change-map group G. Both count from 1.
- **Entries**: separated by spaces. An entry is one of these:
  - a unit id, for one symbol, or one file unit;
  - a file path, for every unit in that file;
  - a folder ending in `/`, for every unit under it.
- **Precedence**: for each unit, the longest matching entry wins: a unit id, then a file path, then a deeper folder, then a folder above. So you can give `src/orders/` to one bullet and `src/orders/receipt.ts` to another: the receipt units go to the second.
- **Coverage**: every unit must be in exactly one change-map bullet. Shift lines (`sN`) cover nothing: they show which code a shift is about, and they may repeat units that bullets also hold.
- **Bind tests and docs too.** Test files, fixtures, docs, lockfiles and CI files are units like the rest.

Prefer file paths and folders. Use unit ids only when one file splits across two bullets.

### Check problems and their fixes

| Problem | Fix |
| --- | --- |
| `The body has no change-map block.` | Add the block. |
| `The body has no numbered groups with bullets under "Change map".` | Write the groups as `**1. Title**` lines, each followed by `- ` bullets. |
| `Key K names no step of the body.` | The key counts a group or bullet that does not exist. Count again from 1. |
| `Change-map bullet K has no entry in the block.` | Give the bullet a line, or merge it into another bullet. |
| `Entry E of K names no changed unit.` | A typo, or the code no longer changes there. Run `list` again. |
| `Unit U is in no change-map bullet.` | Add its file or folder, or its id, to the bullet that describes it. If no bullet describes it, the change map is incomplete: add a bullet. |
| `Unit U is in more than one change-map bullet (K1, K2) by E.` | Two entries of equal length match it. Make one of them more specific (a unit id beats a file path). |

## How the Forge uses it

- The Forge reads the description and resolves the block against the change units of the head commit. The step list shows **Bound to the code** when the check passes. Otherwise it lists the problems, and the reviewer sees exactly what the description gets wrong.
- Without a block, the Forge matches each step from its code spans (`` `path/file.ts` ``, `` `src/dir/` ``, symbol names) and shows **Matched from the text**. Matching from text is a guess. The block makes the steps exact.
- Selecting a step filters the graph to that step's symbols and shows its hunks. A bullet that names a whole folder gives a large, unfocused step: split it.

## Checklist before you ask for review

- [ ] `change-map check` exits 0 on the current head.
- [ ] What, Why and How are present. The change map opens with its one idea and closes with a reading order.
- [ ] The size table and the test results match the current head.
- [ ] Every visible change has Before and After screenshots.
- [ ] The description mentions no earlier version of the PR and no private paths.
