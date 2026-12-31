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
   Each subject is one squashed PR and ends in its number. Fetch each PR's
   labels — locally `gh pr list --state merged --base develop --search
   "merged:>=<base date>" --json number,title,labels --limit 500`; in a cloud
   session `gh api -X GET search/issues -f q='repo:justo/spinwatch is:pr
   is:merged merged:>=<base date>' --paginate`.
4. **Sort by label** (see "PR labels" in the root `AGENTS.md`):

   | Label | Goes under |
   | --- | --- |
   | `type:feat` | Features |
   | `type:bug`, `type:perf` | Fixes |
   | `type:security` | Security |
   | `area:hdddb` | Drive database |
   | `upgrade-note` | Upgrade notes, as well as its type's section |
   | `type:chore`, `type:refactor`, `type:test`, `dependencies` | left out |

   An unlabelled PR is not left out: read it and place it yourself. Read the PR
   body wherever the title does not say what a user would notice, and always
   for `upgrade-note`.
5. **Drive database.** Run `bun scripts/coverage.ts` in `src/core/hdddb` at the
   base and at `origin/develop`, and report the difference: families newly
   recognised, models researched, tier meanings revised.
6. **Upgrade notes.** Besides the `upgrade-note` PRs, check `git diff <base>..origin/develop` for
   `src/core/server/src/db/migrations.ts` and `schema.sql`,
   `infra/docker-compose.yml`, and env vars in the sub-directory `AGENTS.md`
   files. A destructive migration is a rollback barrier — say so, per "Rolling
   back" in `docs/RELEASING.md`.
7. **Write** the section at the top of `CHANGELOG.md`, under the title.
8. **Check** with `scripts/changelog-section.sh <version>` — its output is
   exactly what gets published.
9. **PR** to `develop`, titled `Release notes for v<version>`. Running the
   Release workflow afterwards is the user's.

## Section shape

```markdown
## 0.2.0 — 2026-01-31

One or two sentences: what this release is about.

### Features

- What you can now do, in the user's terms. (#123)

### Fixes

- What is fixed. (#124)

### Security

- What was exposed and to whom. (#125)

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
- State the new functionality or the fix in one short line, without background,
  cause or old behavior, unless necessary to understand the statement. "Drives
  keep their own history when device names change after a reboot", not "After a
  reboot, readings could be recorded under the wrong drive if device names had
  moved".
- Be honest without being negative: lead with what works now, and prefer "stays
  on during heavy writes" to "no longer turns itself off". Never claim more than
  the PR delivers.
- One line per change; merge PRs that together make one change.
- Upgrade notes hold only what someone upgrading has to do, or will see change
  in their existing data. Leave out edge cases and limits.
- Never hard-wrap. Write each paragraph and each bullet as one unbroken line,
  however long. GitHub Releases keeps every line break, so wrapped text comes
  out broken in the draft and the published release.
- Leave out CI, tests, refactors, docs and dependency bumps
  — unless a bump fixes a security issue, which goes under Security.
- Security fixes say what was exposed and to whom, without a recipe.
- Nothing from a real system: no pool, host, serial or path. See "No private
  information" in the root `AGENTS.md`.
