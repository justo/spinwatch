# Scrub sensitive identifiers from the full git history — design

**Issue:** [#41](https://github.com/justo/spinwatch/issues/41) — Scrub real identifiers from working-tree docs (scope expanded to the entire history and all file types).
**Date:** 2026-05-29
**Status:** Approved design, pending spec review.

> ⚠️ This spec deliberately does **not** list the real identifiers. The real → placeholder
> mapping lives in a throwaway `replacements.txt` kept **outside** the repo and deleted
> after use, so this committed document never becomes a new leak.

## Problem

The repo leaks identifiers about the maintainer's personal NAS across both the working
tree and the committed history: a real host/domain, custom ZFS pool names, a username in
paths, and the maintainer's specific drive models + drive counts. (Common public app names
are kept — see the category table.)
This violates the repo's own placeholder policy (CLAUDE.md) and blocks the v1.0 public
release.

The data is spread across ~10–13 commits and ~7 files, **three of which no longer exist
in the working tree** (an old root-path `CONTEXT.md`, a deleted `remote-load.sh`, and an
old-path `deploy.sh`). Editing current files alone would miss these — a true history
rewrite is required.

No secrets, API keys, private IPs, or MAC addresses were ever committed. The leak is
limited to identifiers.

## Constraints & decisions

- **End state:** rewrite history locally, then **force-push to the same repo**. The repo is
  private with 0 forks/0 stars, so there is no third-party copy; issues (41), PRs (3),
  milestones (7), and labels (25) live on GitHub's side and are untouched by a git push —
  preserved with zero migration effort.
- **Preserve** author + committer dates, commit messages, and authorship. `git filter-repo`
  does this by default. Commit **SHAs will change** — unavoidable, since a SHA is a hash of
  the (now-changed) content.
- **Author email left as-is** (preserves authorship; domain remains in commit metadata only).
- **`freenas-boot` kept** — it's a generic product default, not a personal identifier.
- **No force-push without explicit approval** (CLAUDE.md). The rewrite and full verification
  happen first; the push is a separate, explicitly-gated final step.
- **No auto-commit** (CLAUDE.md). Each commit is staged and proposed for approval.

## Categories to scrub vs. keep

| Category | Action |
|---|---|
| Host / domain | Replace with a generic `*.example.lan` host + `example.lan` domain |
| Custom ZFS pool names | Replace with `pool1`, `pool2` |
| `tank` pool | **Keep** (allowed ZFS convention) |
| `freenas-boot` | **Keep** (generic product default) |
| Self-hosted app names (common public OSS) | **Keep** — non-identifiable on their own; serve as realistic generic examples (incl. test fixtures). Only the personal "I moved *my* app data" framing is removed, via the CONTEXT.md rewrite. |
| Username in paths | Replace with `user` |
| Maintainer's **owned** drive models | Replace with valid **non-owned** example models, chosen so `hdddb` tests still pass |
| Drive **counts / inventory** (device table, `N× …`, total spinning count, wattage baseline) | Genericized / removed |
| `ts/hdddb/data/hdddb.yaml` reference catalog | **Keep intact** — generic public product data and a core feature; its regex patterns must keep matching real drives in production |

The critical distinction: scrub anything that describes **the maintainer's own system**;
keep generic **product reference data** (the hdddb catalog) that does not reveal what the
maintainer owns.

## Plan

### Phase A — Backup (before touching anything)

Three independent backups, all written **outside** the repo directory:

1. `git bundle create ../spinwatch-backup-<date>.bundle --all` — single-file snapshot of
   every ref.
2. A full mirror clone (`git clone --mirror`) to a sibling directory.
3. A tar of the working tree (captures untracked files too).

Record the current `main` SHA. Because the force-push is deferred to the very end, the
GitHub remote also remains an untouched backup throughout Phases B–C.

### Phase B — History rewrite (on a fresh clone)

Prerequisite: `brew install git-filter-repo`.

1. `git filter-repo --replace-text replacements.txt` — scrubs every token across all 73
   commits and all refs. (`replacements.txt` = the real → placeholder map, kept outside the
   repo, never committed, deleted after.)
2. Remove `CONTEXT.md` and `docs/CONTEXT.md` historical blobs entirely
   (`--invert-paths --path …`). The file is pure personal inventory; deleting its history is
   safer and simpler than partially scrubbing its device table and counts.

### Phase C — Clean tip commit(s)

On the rewritten history:

1. Re-add a freshly written, **generic** `docs/CONTEXT.md` (keeps the useful generic
   technical learnings; no personal inventory, counts, host, or wattage).
2. Confirm test fixtures reference the example (non-owned) models; verify the `hdddb`
   matching/variant tests still pass.
3. Fix the PLAN.md ↔ REQUIREMENTS.md `/api/config` verb drift (the other half of #41) —
   align on the verb REQUIREMENTS.md specifies.
4. Delete the untracked scratch files (`attributionlog.txt`, `ts/hdddb/report.txt`) and add
   them to `.gitignore` if appropriate.
5. Run `task test` — everything passes.

### Phase D — Verify, then push (explicitly gated)

1. `git grep` every token across **all** history (`--all` / all commits) → must return zero
   matches. Present the result.
2. **The user runs the force-push themselves.** Claude does not run it. Claude provides the
   exact command and the user executes it after reviewing the verified result.
3. Optionally prune stale remote `claude/*` branches.

## Backup / restore

Nothing is irreversible until Phase D. If anything looks wrong beforehand, restore via any
of: `git clone <bundle>`, hard-reset from the mirror clone, or re-pull from `origin` (still
untouched until the push). After the push, the local bundle/mirror remain the restore path.

## Verification / success criteria

- `git grep` for every scrubbed token across all history returns nothing.
- `git log` shows original dates, messages, and authorship preserved (only SHAs changed).
- `task build` and `task test` pass on the rewritten tip.
- `hdddb.yaml` is byte-identical to before (feature intact); its tests pass against the
  example models.
- GitHub issues, PRs, milestones, and labels remain intact after the force-push.
- `replacements.txt` and all backups are removed from / kept out of the repo.

## Out of scope

- Migrating or recreating issues/PRs (force-push to the same repo preserves them).
- Asking GitHub Support to purge unreachable objects — negligible risk for a private,
  fork-free repo, and no secrets are involved.
