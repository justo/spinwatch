---
name: design-sync
description: Fetch the latest Claude Design output and start design work on SpinWatch. Use when the user invokes /design-sync, passes a Claude Design share link, and either names a component/page to implement or wants a prioritized list of design tasks. Pulls the design bundle, then drives the design → code screenshot loop documented in docs/DESIGN_WORKFLOW.md.
user-invocable: true
---

# design-sync

Pulls the latest Claude Design bundle from a share link and begins design work via
the screenshot-sync loop. All steps run through the scripts in
`src/core/ui/scripts/design/` (run them from the `src/core/ui` directory). Two
ways to proceed: implement a **named** component / page, or **propose a
prioritized list** of design tasks and let the user pick.

Background and rationale live in `docs/DESIGN_WORKFLOW.md`.

## Inputs (from the invocation arguments)

- **Share link** — a Claude Design URL like
  `https://api.anthropic.com/v1/design/h/<id>?open_file=<path>`. Needed to pull
  fresh designs. These links are **short-lived**; if none was given, reuse what's
  already in `design/incoming/` or ask for a fresh one.
- **Optional target** — a component or page name (e.g. "badges", "drive table",
  "dashboard"). If given → **Mode A**; otherwise → **Mode B**.

## Step 1 — Pull the latest bundle

From `src/core/ui`, if a share link was provided:

```bash
bun run scripts/design/pull.ts '<share-link>'
```

- On HTTP 404 the link has **expired** — ask the user to regenerate a fresh share
  link in Claude Design and pass it again. Never reuse an old id or guess.
- Success extracts the bundle into `design/incoming/` (gitignored). Then list what
  is safe to work on (archived "do not use" cards are excluded):

```bash
bun run scripts/design/candidates.ts
```

## Step 2 — Pick the work

### Mode A — the user named a component or page

1. Resolve it to a manifest card key from the candidates list. If nothing matches,
   show the list and ask which one.
2. **Approval gate** — print the design link and confirm before writing code:
   ```bash
   bun run scripts/design/link.ts <card-or-path>
   ```
   Share the printed URL and ask the user to confirm it's the right, current
   design. Never implement an `Archived — do not use` file.
3. Ensure the card is in the preview registry
   (`src/core/ui/src/preview/registry.tsx`); add an entry keyed to the card if
   it isn't there yet.
4. Start the app and shoot the pair:
   ```bash
   task front:dev &                            # serves :5173 (component mode needs no backend)
   bun run scripts/design/screenshots.ts <card>   # → design/screenshots/<card>/{design,app}.png
   ```
5. **Read both PNGs** (`design/screenshots/<card>/design.png` and `app.png`), describe
   the drift, then edit the component and/or `src/core/ui/src/index.css` to close
   it. Re-run the shot and repeat until they match.
6. Keep tokens honest: `bun run scripts/design/tokens.ts` should report zero drift.
7. For sizable component/page work, follow the agent-dispatch guidance in
   `CLAUDE.md` (e.g. `react-specialist` + `typescript-pro`).

### Mode B — no target: propose design tasks

1. Run `bun run scripts/design/candidates.ts` and compare against the app's
   current coverage:
   - Which Components-group cards (`badges`, `buttons`, `card`, `alerts`, `forms`,
     `graph`, `table`, `timeline`, …) are **not yet** in
     `src/core/ui/src/preview/registry.tsx`, or visibly drift when shot.
   - Cross-reference the `ui_kits/spinwatch/` screens for page-level work
     (dashboard, drives, timeline, pools, alerts, settings, drive-detail modal).
2. Optionally shoot a few wired cards to ground the assessment in real drift
   rather than guesswork.
3. Present a **short, prioritized list** of concrete tasks — each with the card
   key, what's off, and rough effort — and ask the user to choose. When they pick,
   switch to **Mode A**.

## Environment

`screenshots.ts` needs Chromium and renders the design previews from `file://`.

- **Cloud (Claude Code on the web):** the image bakes a browser at
  `PLAYWRIGHT_BROWSERS_PATH` (`/opt/pw-browsers`); `screenshots.ts` auto-detects it. Never
  run `playwright install` — its CDN is blocked by the network policy.
- **Local — WSL (Ubuntu under Windows) or macOS:** there's no baked browser, so
  install one **once**:
  ```bash
  cd src/core/ui
  bunx playwright install chromium          # macOS
  bunx playwright install --with-deps chromium   # WSL/Linux (pulls system libs via apt; needs sudo)
  ```
  `screenshots.ts` falls back to Playwright's installed Chromium automatically. Override
  the binary anytime with `SW_CHROMIUM=/path/to/chrome`.
- Run Claude Code (and these scripts) **inside** WSL, not native Windows — the
  scripts assume a Unix shell with `tar`. The dev server and the screenshot
  browser both live inside WSL and talk over `localhost`, so it just works.
- **Fonts:** locally the preview pages load Google Fonts + Lucide from CDN fine.
  In cloud, if the design side renders with fallback fonts, the network policy is
  blocking those CDNs — note it; the loop still works.

## Notes

- This skill brings design into code **one piece at a time** — don't mass-port the
  whole UI kit in a single pass; work card by card, verifying each.
- Commit/push only when the user asks.
