# AGENTS.md

## Commands

```bash
task build          # build all services
task test           # test all services
task dev            # start server + ui with hot reload
task infra:deploy   # build images and ship to TrueNAS
```

Bringing Claude Design output into the app is a repeatable, component-by-component
loop — pull the share link, screenshot design vs app at matching viewports, edit,
re-shoot. Mechanics and the underlying `scripts/design/*` are documented
in **`docs/DESIGN_WORKFLOW.md`**.

Seed a demo database (fictional data, no probe needed) for local dev/QA with
`task server:seed` (writes `src/core/server/demo.db`); the seeding logic is
`src/core/server/scripts/seed-demo.ts`.

Per-service commands, key files, and env vars are in subdirectory AGENTS.md files (`src/probe/`, `src/core/server/`, `src/core/ui/`).

## Linting & formatting

Run the relevant checks below **before every commit**. CI
(`.github/workflows/ci.yml`) no longer runs on PRs — it runs manually or as the
Release workflow's gate — so an unformatted or unlinted file fails the release.
All `task` commands are run from the repo root; `task` sets the working directory.

**TypeScript / JS / JSON / CSS — anything under `src/core/`** (server, ui, shared, hdddb): Biome.

```bash
task fmt          # format-write the whole src/core workspace (Biome)
task fmt:check    # check only — the CI gate
```

- Biome is **pinned** in `src/core/package.json` (currently 2.6.3). `bunx biome` will
  silently fetch a *newer* Biome that formats differently — it passes locally then
  fails CI. Install the pinned version first (`cd src/core && bun install --frozen-lockfile`)
  so `task fmt` uses it, or call the local binary directly:
  `src/core/node_modules/.bin/biome format --write .`.

**UI only — changes under `src/core/ui/`** also need eslint:

```bash
task ui:lint      # eslint (CI gate)
```

**Go — anything under `src/probe/`:**

```bash
gofmt -w src/probe/   # format (CI fails on any `gofmt -l .` output)
task probe:lint   # go vet
```

Shortcuts: `task lint` runs probe vet + ui eslint; `task test` runs all suites.

## Architecture

Two containers:

```
probe  (privileged)     CAP_SYS_ADMIN + CAP_SYS_RAWIO + CAP_SYS_PTRACE + apparmor:unconfined + pid:host + /dev + /mnt
core   (unprivileged)   poll loop + SQLite + REST/SSE + UI static files
```

`probe` exposes `GET /drives`, `GET /events/query`, `GET /info`, `GET /health` over a Unix socket. `core` owns the poll loop, SQLite, browser API, and UI static files. See `src/probe/openapi.yaml` for the Probe API spec.

## Issue tracking

Project todos, bugs, and features are tracked as GitHub issues at **https://github.com/justo/spinwatch/issues**.

Manage issues during sessions:
- Look up existing issues before starting work on a known bug or feature
- Reference issue numbers in commit messages (e.g. `fixes #2`, `closes #4`)
- Open new issues for bugs or scope discovered mid-session rather than adding to local markdown files
- Close issues when work is complete, or note partial progress in a comment

Do not maintain separate task lists in memory files or markdown — GitHub issues are the source of truth.

### Before planning on an issue

- **Read what was closed on the subject.** A closing comment is a finding — especially on
  `not_planned` issues, where it is the only record. #75's closing comment held the
  constraint that invalidated three issues opened six days later; it cost a month. Search
  `state:closed` too.
- **Check the issue against the tree.** Work lands and issues stay open — an audit of one
  epic found three of thirty already shipped. `git log --grep="#N"` and grep for the
  symbols it proposes, then close it naming the commit, or say in a comment which half
  shipped. Conversely `Closes #N` in a PR body stops the drift starting.
- **If an investigation's tooling outgrows its experiment, stop.** A page, a registry and
  an export format to run six commands by hand is the wrong ratio. Run it by hand, record
  the result, and build the tool only if the result demands one.

### Long-running epics, and concurrent sessions

Large bodies of work run across many sessions, often in parallel. **Derive status;
never restate it, and never keep a hand-written status document.**

The live example is **`epic:platform-integration`** (#224 — TrueNAS platform
integration). The same rules apply to any epic:

- **Where things stand** — the epic's **sub-issue progress bar** is the source of
  truth for the epic's own work; its **label** is the wider footprint including
  consumer issues that predate it. Both are queries, not documents.
- **Before starting an issue**, check whether someone already has it: `issue_read`
  with `method: get` returns `closed_by_pull_requests`. An open PR saying
  `Closes #N` means another session is on it — pick something else.
- **Claim work by opening a draft PR early**, with `Closes #N` in the body. That is
  the lock, the link, and where the work lives. Merging it closes the issue and
  moves the progress bar with no bookkeeping. Mark it ready for review as soon as
  you stop working on it — see [Draft PRs](#draft-prs).
- **Never edit an epic's body to record progress.** Concurrent sessions
  read-modify-write it and silently clobber each other — the issues API has no
  optimistic concurrency on bodies. An epic body is a map: thesis, phase ordering,
  standing constraints. Progress is issue state.
- **Decisions that change scope go in a comment on the affected issue**, not in the
  epic body. The epic links; the issue decides. A session reading that issue then
  gets the decision and its reasoning together.
- Design research belongs in `docs/` with a date-prefixed filename, referenced from
  the epic — not pasted into issue bodies where it cannot be diffed or reviewed.

## Which branch to work on

Start new contribution branches from `develop`. Follow-up work on an open PR
belongs on that PR's head branch.

## Opening PRs

Submit contributions for review in a PR targeting `develop`. Maintainers handle
merges and updates to the protected branches. Use the PR labels below for
release notes and link the issue when the PR resolves one.

## Draft PRs

Use draft status for work in progress. Mark the PR ready when it is ready for
review, and document any outstanding work in the draft PR description.

## PR labels

**Label every PR when you open it.** Release notes are sorted by PR labels
(the `release-notes` skill), and a linked issue's labels do not count — the
label has to be on the PR.

- **One `type:` label.** `type:feat`, `type:bug`, `type:security` and
  `type:perf` are what a user sees, and appear in the notes. `type:chore`,
  `type:refactor` and `type:test` are left out of them; docs-only and CI work is
  `type:chore`. A mixed PR takes the most user-visible type.
- **`area:hdddb`** as well, when drive database data or tier meanings change.
- **`upgrade-note`** as well, when someone upgrading has to do or know
  something: a destructive migration, an env var added, renamed or removed, a
  compose change, a rollback barrier. Say what under "Anything to watch out
  for?" in the PR body — the label only points at it.

Use GitHub's label controls or `gh pr edit N --add-label`.

## Unproven assumptions

Code that makes a claim about the **real world** it cannot check here — the shape
of a host binary's output, a platform behaviour, a threshold picked rather than
measured — does not merge on a note in the PR body. A merged PR is not a queue;
nobody reopens it.

Instead:

1. `// UNVALIDATED(#N):` in the code, naming an **open** issue labelled
   `needs:live-validation`. Say what breaks if the claim is wrong, not just that
   it is unchecked.
2. A row in `docs/CAPTURE-REQUESTS.md` saying what to run on the NAS to settle
   it, and whether running it wakes a drive.
3. Both come out when the capture lands: a fixture under
   `src/probe/test/hostsim/testdata/<tool>/`, the marker deleted, the issue
   closed.

The owner can instead retire a claim as a tolerance when a miss would be visible
or would do little harm. The marker and its row come out, and the issue closes as
not planned with the reason. Don't mark a retired claim again without new
evidence.

**Never write a fixture from documentation.** A file under `testdata/` is output
captured from a real system or it does not exist. A plausible reconstruction is
not a weaker fixture, it is a worse one — it proves only that the parser agrees
with whoever wrote it, and it does so while looking like evidence. #270 is what
that costs. Until a capture exists the parser's shape stays a string literal in
its own test, where it is visibly a guess.

Sanitise when the fixture is **derived**, never by running a regex over raw
output — column widths and field lengths are what these parsers key on, so
scrubbing the sample can destroy the thing under test.

**`docs/CAPTURE-REQUESTS.md` is a live queue, not a one-off audit.** A new marker
adds a row to it in the same change; a landed capture deletes one. The row is
what makes a marker actionable — it names the command, whether running it wakes a
drive, and which issue it closes — so a marker without one tells a reader the
code is guessing and nothing about how to stop it.

`scripts/check-validation-markers.sh` (`task validation`, and a CI job) holds
three invariants, so none of this depends on remembering: every marker names an
**open** issue, every marker's issue has a **row in `CAPTURE-REQUESTS.md`**, and
every fixture directory records **what it was captured from**. The standing
inventory — what is assumed and what breaks if it is wrong — is
`docs/2026-09-11-unproven-assumptions.md`.

Rank by silence, not severity: an assumption whose wrong answer degrades to
"unknown" rather than an error is the dangerous kind, because it never produces a
bug report.

## Code comments

**Default to no comment.** Write one only for what the code cannot say: a
decision and its rejected alternative, a constraint from outside the file, a
hazard that looks like a bug, a non-obvious failure mode. Everything else —
what a function does, what a line does, restating an identifier — is noise that
goes stale.

- One or two lines. A paragraph means the reasoning belongs in the PR, the
  issue, or a `docs/` page, with the comment pointing at it.
- No section banners, no narration of a diff ("now also handles X"), no
  restating the test name above a test.
- Prefer a clearer name or a smaller function over a comment explaining a
  murky one.

The long entries in the `## Key files` tables of the sub-directory AGENTS.md
files are the deliberate exception — that is where the depth lives. A package
doc is not: keep it to a few lines and point at the table row.

**This rule is enforced, because stating it was not enough.**
`.claude/hooks/comment-block-notice.sh` runs after every Write/Edit and flags
comment blocks of four or more lines in `.go`/`.ts`/`.tsx` files under `src/`.
It inspects only the text of that edit, never the whole file — the existing
tree runs 25–53% comments, and a file-level check would fire on every legacy
file touched until it was tuned out. It is read-only: it cannot block or alter
a write, it only says so. Trim the block, or move the depth into the `Key
files` table.

## Guidelines

- Always run the formatter and linters for the files you changed **before committing** — see [Linting & formatting](#linting--formatting). CI fails on unformatted/unlinted code. Use the repo's pinned Biome (not a `bunx`-fetched newer one).
- Any change that touches the UI (UI components, pages, CSS, or the API shape a page renders) must be validated with screenshots of the running app. Self-invoke the **`screenshot-app` skill** — it seeds a demo DB, runs server + ui in the cloud VM, and captures full-page shots. Runtime-only bugs (e.g. a bad store selector that blanks the page) only surface here.
- **Never commit a screenshot.** Capture and inspect screenshots in a temporary directory. Describe the result in the PR body. `docs/screenshots/` is gitignored. Screenshots earn their keep during review and are worthless a month later, when the design has moved and the image has not — the repo is not where they go. This covers PNGs anywhere in the tree, not just that one directory; `src/core/ui/src/assets/` is for assets the app actually ships. The exception is images for documentation — the README or other docs — and only when the user asks for them. They go in `docs/images/`, shot from the demo seed.
- Commit messages must be concise — a short subject line plus at most one paragraph of body. For small or obvious changes (renames, single-line tweaks, cleanup), a one-line subject with no body is preferred.
- Private information must never reach the repo — see [No private information](#no-private-information) below. This is a hard rule, not a guideline.

## No private information

**Before writing anything to disk, check it for real identifiers.** Check first —
catching it after the write is a failure, not a save. Published container images are
built from this repo, so anything that lands here can leave the machine.

This applies to **every** write, not just source code: docs, comments, test fixtures,
seed data, config, compose files, commit messages, PR and issue text, and screenshots.

**Never commit a real:**

- Pool, dataset, share, or snapshot name
- Hostname, SSH host alias, IP or MAC address, or NAS URL
- Absolute path from the NAS or the local machine (`/mnt/...`, `/Users/...`, `/home/...`)
- Drive serial number, WWN, or serial↔model pairing taken from real hardware
- Installed app, container, or service name from the live system
- Username, email address, API token, or password

Assume anything discovered at runtime is real: the live SQLite DB, probe or `midclt`
output, `smartctl` dumps, CSV captures under `tools/`, shell history, `.env.local`, and
your own earlier tool output in this session.

**Use fictional placeholders instead.** `tank` is fine as a ZFS convention; everything
else uses obvious throwaways — `pool2`, `mypool`, `mynas`, `foobar`, `SERIAL123`.

**If you are unsure whether a string is safe, STOP and ASK the user before writing it.**
Do not guess, do not partially redact, and do not write it with a note to fix later.
Asking costs one message; a leak is permanent and may require rewriting git history.
