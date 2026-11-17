---
name: release-notes
description: Draft the CHANGELOG.md section for a versioned SpinWatch release from what merged since the last tag, and open the PR that carries it. Use when asked to write, draft or prepare release notes or a changelog entry for a version, or to get a versioned release ready to run.
user-invocable: true
---

# release-notes

`/release-notes <version>` — e.g. `/release-notes 0.2.0`.

A versioned release needs a `## <version>` section in `CHANGELOG.md` on
`develop` before the Release workflow will run; that section becomes the GitHub
Release body. This skill writes it. The process around it is
`docs/RELEASING.md`.

## Steps

1. **Version.** Use the argument. With none, propose one from "Choosing a
   version number" in `docs/RELEASING.md` and ask.
2. **Range.** `git fetch origin develop --tags`, then
   `git describe --tags --abbrev=0 --match 'v*' origin/develop` is the base.
   No tag means this is the first versioned release: describe what SpinWatch
   does today in a short section, rather than listing its history.
3. **Collect.** `git log --first-parent --format='%s' <base>..origin/develop`.
   Each subject is one squashed PR and ends in its number. Read the PR body
   wherever the title does not say what a user would notice.
4. **Drive database.** Run `bun scripts/coverage.ts` in `src/core/hdddb` at the
   base and at `origin/develop`, and report the difference: families newly
   recognised, models researched, tier meanings revised.
5. **Upgrade notes.** Check `git diff <base>..origin/develop` for
   `src/core/server/src/db/migrations.ts` and `schema.sql`,
   `infra/docker-compose.yml`, and env vars in the sub-directory `CLAUDE.md`
   files. A destructive migration is a rollback barrier — say so, per "Rolling
   back" in `docs/RELEASING.md`.
6. **Write** the section at the top of `CHANGELOG.md`, under the intro.
7. **Check** with `scripts/changelog-section.sh <version>` — its output is
   exactly what gets published.
8. **PR** to `develop`, titled `Release notes for v<version>`. Running the
   Release workflow afterwards is the user's.

## Section shape

```markdown
## 0.2.0 — 2026-01-31

One or two sentences: what this release is about.

### Features

- What you can now do, in the user's terms. (#123)

### Fixes

- What was wrong, as the user saw it. (#124)

### Drive database

- 14 newly researched models across 3 families; ...

### Upgrade notes

- Anything to do or know before or after upgrading; rollback barriers.
```

Drop a heading that has nothing under it. The date is the day the release is
expected to run.

## What goes in

Write for someone running SpinWatch on their NAS, not for someone reading the
diff.

- Say what changed for them, not how it was done. "Timeline loads only the
  range on screen", not "tile cache keyed by range store".
- One line per change; merge PRs that together make one change.
- Leave out CI, tests, refactors, docs, design-sync passes and dependency bumps
  — unless a bump fixes a security issue, which goes under Fixes.
- Security fixes say what was exposed and to whom, without a recipe.
- Nothing from a real system: no pool, host, serial or path. See "No private
  information" in the root `CLAUDE.md`.
