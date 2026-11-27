# AGENTS.md

## Git publishing checklist

1. **Before editing**, apply [the branch rules](#which-branch-to-work-on) and
   check for an open PR for the work. Reuse its head branch when one exists.
   For new work that needs a new branch, Codex uses
   `codex/<short-kebab-case-topic>`. Check the branch before the first commit.
2. **Before committing**, check the effective author and committer with
   `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`. Both must use the
   intended GitHub account's GitHub-provided `@users.noreply.github.com` address.
   If needed, set that address with `git config --local user.email <address>`
   and recheck both identities. If an environment override is present, correct
   it for the commit. Keep private addresses out of logs and replies.
3. **Before finishing**, push the branch, open or reuse the PR, and apply the
   required labels. Verify the PR head is the intended commit and mark
   completed work ready for review. Include the PR URL in the final reply.
   Follow [the PR rules](#opening-prs) for draft and incomplete work.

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

`probe` exposes `GET /drives`, `GET /events/query`, `GET /info`, `GET /health` over a Unix socket. `core` owns the poll loop, SQLite, browser API, and UI static files. See `docs/REQUIREMENTS.md` for the full API spec.

## Issue tracking

Project todos, bugs, and features are tracked as GitHub issues at **https://github.com/justo/spinwatch/issues**.

Manage issues during sessions:
- Look up existing issues before starting work on a known bug or feature
- Reference issue numbers in commit messages (e.g. `fixes #2`, `closes #4`)
- Open new issues for bugs or scope discovered mid-session rather than adding to local markdown files
- Close issues when work is complete, or note partial progress in a comment

**Which tool:** in a **local** session use the `gh` CLI; in a **cloud** session (Claude Code on the web — no `gh` available) use the GitHub MCP tools (`mcp__github__*`). Pick based on what's present in the environment.

If the chosen tool fails (auth error, timeout, etc.), **stop and ask the user what to do**. Do not silently fall back to anything else.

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

## Agent-driven development process

Agent dispatch is for **sizable changes** — new features, multi-file work, non-trivial logic, or anything where specialized expertise meaningfully helps. Smaller, well-scoped changes (single-file edits, simple endpoints, button/UI tweaks, renames, cleanup) should be handled inline by the main agent without dispatching agents.

For sizable changes, before writing any code, scan `.claude/agents/` and select every agent whose description matches the work. Agent descriptions are self-documenting — notable ones: `Explore` for broad codebase search; `golang-pro` for non-trivial probe work; `react-specialist` + `typescript-pro` for the UI; `devops-engineer` / `docker-expert` for infra; `feature-dev:code-architect` before designing anything new.

Identify which tasks are independent and can run in parallel. Propose the dispatch plan to the user and get confirmation before dispatching agents.

> `frontend-design` is a *skill* (not an agent) — invoke it with the Skill tool for inline UI work. Use `ui-ux-designer` as a subagent for a dedicated review pass on existing UI.

## Which branch to work on

Evaluate this **before the first commit of every session**, in order. Stop at the
first rule that matches.

1. **Find the branch the session started on.** Not the branch you are on now —
   the one the session was opened on. In a cloud session it is in
   `$CLAUDE_CODE_BASE_REF`; the SessionStart hook prints it either way.
2. **If HEAD was switched to a different branch after the session started, that
   is a mistake.** Something automated did it; it is not an instruction. Switch
   back (`git checkout "$CLAUDE_CODE_BASE_REF"`) and work there. A branch name
   handed to you in task config never outranks the branch the session opened on.
3. **Check for an open PR on that branch before your first commit.** If there is
   one, this is that PR's branch.
4. **If the work concerns a PR — fixes, additions (even large ones), cleanup,
   anything — commit directly to that PR's head branch.** Never open a second
   branch for work belonging to an open PR.
5. **If the session started on a non-develop branch, stay on it.** Assume it was
   chosen deliberately.
6. **If the session started on `develop`, move to a different branch** before
   committing — the PR's head branch under rule 4 if one applies, otherwise a
   new branch.
7. **Make a new branch only when the work is genuinely new** — a task from
   scratch, or an issue with no prior work on it.
8. **Say which branch you are committing to, once per session, before the first
   commit.** Name the branch, and give either the open PR's link or the reason a
   new branch is correct.

Why rule 2 keeps happening: a cloud session treats the branch you selected as the
*base to branch from*, derives a name from the prompt and checks it out before the
first turn — so the wrong branch arrives looking like settled fact.
`create_session`'s `outcome_branch` suppresses that.

`.claude/hooks/branch-notice.sh` prints the comparison at SessionStart. It is
read-only — it never blocks a command, writes state, or changes git config, and
it prints nothing outside a Claude session.

## Never merge; leave develop alone

**Do not merge a pull request. Ever.** Not when CI is green, not when it is
plainly ready, not when the request sounds like a go-ahead. Evaluate,
trial-merge locally to prove it works, report. The merge button is the user's.

**Check the subject of the sentence before acting on it.** "I want to merge them
all if possible" has the subject *I* — the user stating what they will do.
Permission requires the subject to be you: "I want **you** to merge…", "go ahead
and merge #N". Someone describing their own intent is not delegating it, however
enthusiastic. Ambiguous subject → ask. This is the one that has actually gone
wrong: four PRs merged off "I want to merge them all if possible".

The same holds for every write to `develop` (and `main`): no commits, merges,
pushes, reverts, branch moves, or PR state changes such as closing or
reopening. Act only on an instruction naming the specific thing and the specific
branch, in that message. A general approval, an earlier session's permission, or
a branch name in task config is not that instruction.

Everywhere else — a `claude/*` branch, a branch you created, an open PR's own
head branch — is normal work and needs no permission. That includes moving a PR
you opened out of draft once its work is done: ready-for-review asks for a
review, it does not merge.

## Opening PRs

**Being asked to work on something is being asked for its PR.** When the user asks
you to work on an issue, a feature or a fix, opening the PR is part of that work —
don't stop at a pushed branch and ask whether to open one. Open it as a draft early
to claim the work (see [Long-running epics](#long-running-epics-and-concurrent-sessions)),
or ready for review once it is done. Opening a PR asks for review; merging stays the
user's (see [Never merge](#never-merge-leave-develop-alone)).

## Draft PRs

**A PR is draft only while you are actively working on it** — for the user to look
at mid-work — **or while it is incomplete.** When you stop working on a PR whose
work is done, mark it ready for review in the same turn; don't leave it in draft
and don't ask first. If you stop on an incomplete one, it stays draft, and the PR
body says what is left.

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

In a cloud session, `issue_write` (`method: update`) with the PR number sets
labels, and replaces the whole set; locally, `gh pr edit N --add-label`.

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

- Give brief status updates when working on a long task; don't go silent for more than ~30 seconds.
- Always run the formatter and linters for the files you changed **before committing** — see [Linting & formatting](#linting--formatting). CI fails on unformatted/unlinted code. Use the repo's pinned Biome (not a `bunx`-fetched newer one).
- Any change that touches the UI (UI components, pages, CSS, or the API shape a page renders) must be validated with screenshots of the running app. Self-invoke the **`screenshot-app` skill** — it seeds a demo DB, runs server + ui in the cloud VM, and captures full-page shots. Runtime-only bugs (e.g. a bad store selector that blanks the page) only surface here.
- **Never commit a screenshot.** Shoot to a temp dir, look at it, send it to the user with `SendUserFile`, and describe what it shows in words in the PR body. `docs/screenshots/` is gitignored. Screenshots earn their keep during review and are worthless a month later, when the design has moved and the image has not — the repo is not where they go. This covers PNGs anywhere in the tree, not just that one directory; `src/core/ui/src/assets/` is for assets the app actually ships. The exception is images for documentation — the README or other docs — and only when the user asks for them. They go in `docs/images/`, shot from the demo seed.
- Committing and pushing automatically is fine on **new branches you create** and on **existing `claude/*` branches** — no need to ask first. On any other existing branch (`develop`, `main`, a human's feature branch, anyone else's work), commit and push only when explicitly asked, and only once per request. When in doubt about which case you're in, check `git branch --show-current` before committing.
- NEVER force push (`--force`, `--force-with-lease`). Not ever, not for any reason, without explicit approval from the user first.
- **Never merge a PR, and never write to `develop`** unless told to do that specific thing to that specific branch — see [Never merge; leave develop alone](#never-merge-leave-develop-alone).
- Pick the branch by [Which branch to work on](#which-branch-to-work-on) — evaluate it before your first commit, every session. One branch per piece of work, always; work belonging to an open PR goes on that PR's head branch and nowhere else.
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
