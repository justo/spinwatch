---
name: screenshot-app
description: Run SpinWatch (server + UI) against a seeded demo database in the cloud VM and capture full-page screenshots of the live app for UI validation. Use whenever a change touches the UI (UI components, pages, CSS, or the API shape a page renders) — self-invoke it to verify the change actually renders and to show the user before/after. Screenshots are validation evidence, never committed. Not for design-vs-code comparison of a single component (use design-sync for that).
user-invocable: true
---

# screenshot-app

Boots the real app against a **seeded demo DB** (no probe/NAS needed) and shoots
full-page screenshots of whatever routes you name. Use it to *see* a UI change
render before you claim it works.

**Policy:** any change that touches the UI gets shot this way before the PR is
opened or called done. **Never commit the output.** `docs/screenshots/` is
gitignored and the PNGs that used to live there have been deleted — they were
~6 MB of images no doc ever embedded, stale within a release of being taken.

Two moving scripts, both committed:
- `src/core/server/scripts/seed-demo.ts` — fictional data (drives, 24h history, wakes, alerts).
- `src/core/ui/scripts/design/app-screenshot.ts` — shoots routes on a running server.

## Steps

Run from the repo root. Background the servers and poll readiness — never
`sleep`-and-hope.

### 1. Seed a throwaway DB

```bash
DB="$(mktemp -d)/demo.db"
( cd src/core/server && DB_PATH="$DB" bun run scripts/seed-demo.ts )
```

### 2. Start the backend (poll loop disabled — no probe, so it won't overwrite the seed)

```bash
( cd src/core/server && DB_PATH="$DB" PORT=3000 bun run src/index.ts ) >/tmp/sw-server.log 2>&1 &
```

Wait for it: `curl -sf http://localhost:3000/api/alerts` returns JSON.

### 3. Start the UI (Vite proxies /api → :3000)

```bash
( cd src/core/ui && bun run dev ) >/tmp/sw-vite.log 2>&1 &
```

Wait for it: `curl -sf http://localhost:5173/` returns 200.

### 4. Shoot the routes you changed

```bash
( cd src/core/ui && SW_SHOT_DIR=/tmp/sw-shots \
    bun run scripts/design/app-screenshot.ts / /drives /timeline )
```

Routes map to `/` (dashboard), `/drives`, `/timeline`, `/settings`, `/probe/logs`.
Output PNGs land in `SW_SHOT_DIR` (one per route, named by slug and viewport width).

For a responsive change, shoot the same routes at more than one width —
`SW_SHOT_WIDTH` / `SW_SHOT_HEIGHT` set the viewport (default 1440x1024) and the
width lands in the filename, so several widths share one directory. Add
`SW_SHOT_FULL=1` to capture the whole scroll height rather than one screenful:

```bash
( cd src/core/ui && for w in 390 768 1440; do
    SW_SHOT_DIR=/tmp/sw-shots SW_SHOT_WIDTH=$w SW_SHOT_FULL=1 \
      bun run scripts/design/app-screenshot.ts / /drives /events
  done )
```

### 5. Look at the results

**Read each PNG** (the Read tool renders images). This is the point — confirm the
change rendered and nothing regressed. Runtime-only bugs (e.g. a bad zustand
selector that infinite-loops to a blank page) surface here and nowhere else, so
don't skip the visual check. If the page is blank/wrong, check `/tmp/sw-server.log`
and `/tmp/sw-vite.log` and the browser console, fix, re-shoot.

### 6. Tear down

```bash
fuser -k 3000/tcp 5173/tcp 2>/dev/null
```

## Getting the screenshots in front of a human

Send them with the **SendUserFile** tool. That is the whole delivery path — they
show up in chat, the user looks at them, and they disappear with the container.
For a before/after, shoot on `develop` first, then on the branch, and send both.

Do **not** commit them to embed in the PR body. There is no API that uploads an
image to a GitHub comment, which is why the old rule reached for `git` — but the
cost was a permanent 6 MB of dead weight for a picture that is interesting for
about a day. If a shot is worth keeping on the PR, the user drags it into the
comment box themselves and GitHub hosts it; describe what it shows in the PR
body and let them decide.

Say what you saw, in words, in the PR body — a reviewer reading it in six months
is better served by "the FAULTED pill renders above the timeline and the bars
tint orange" than by a screenshot of a design that has since moved on.

## Notes

- Chromium is baked at `PLAYWRIGHT_BROWSERS_PATH` (`/opt/pw-browsers`); the script
  auto-detects it. Never run `playwright install` (CDN blocked in cloud).
- **Shots are 1x by default.** 2x quadruples the bytes and reads no better on a
  normal display. `SW_SHOT_SCALE=2` when a detail genuinely needs it.
- The demo's drive-state bars can read `NO DATA` if the seed's coverage window
  drifts from wall-clock — that's a seeding artifact, not a UI bug; call it out so
  reviewers don't misread it.
- Working directory persists between Bash calls in this harness — prefer
  subshells `( cd … && … )` so a stray `cd` doesn't strand later commands.
- Customize the demo by editing `seed-demo.ts`; keep all data fictional per
  `CLAUDE.md` (placeholder pools/devices/app names only).
