---
name: design-sync
description: Fetch the latest Claude Design output and start design work on SpinWatch. Use when the user invokes /design-sync, passes a Claude Design share link, and either names a component/page to implement or wants a prioritized list of design tasks. Pulls the design bundle, then drives the design → code screenshot loop documented in docs/DESIGN_WORKFLOW.md.
user-invocable: true
---

# design-sync

Pulls the latest Claude Design bundle from a share link and begins design work,
using the screenshot-sync workflow (`task design:*`, full guide in
`docs/DESIGN_WORKFLOW.md`). Two ways to proceed: implement a **named** component
/ page, or **propose a prioritized list** of design tasks and let the user pick.

## Inputs (from the invocation arguments)

- **Share link** — a Claude Design URL like
  `https://api.anthropic.com/v1/design/h/<id>?open_file=<path>`. Required to pull
  fresh designs. These links are **short-lived**; if absent, reuse what's already
  in `design/incoming/` or ask for a fresh link.
- **Optional target** — a component or page name (e.g. "badges", "drive table",
  "dashboard"). If given, go to **Mode A**; otherwise **Mode B**.

## Step 1 — Pull the latest bundle

If a share link was provided:

```bash
task design:pull URL='<share-link>'
```

- On HTTP 404, the link has **expired** — ask the user to regenerate a fresh
  share link in Claude Design and pass it again. Do not guess or reuse an old id.
- On success the bundle lands in `design/incoming/` (gitignored), including
  `_ds_manifest.json`. Then list what's safe to work on:

```bash
task design:candidates   # active cards only; archived "do not use" excluded
```

## Step 2 — Pick the work

### Mode A — the user named a component or page

1. Resolve it to a manifest card key (see `task design:candidates`). If nothing
   matches, show the candidate list and ask which one.
2. **Approval gate** — echo the design link and confirm before writing code:
   ```bash
   task design:link -- <card-or-path>
   ```
   Paste the printed URL and ask the user to confirm it's the right (non-stale)
   design. Never implement an `Archived — do not use` file.
3. Make sure the card is in the preview registry
   (`ts/frontend/src/components`… via `ts/frontend/src/preview/registry.tsx`); add
   an entry keyed to the card if it isn't there yet.
4. Start the app and shoot the pair:
   ```bash
   task front:dev &              # serves :5173 (component mode needs no backend)
   task design:shot -- <card>    # → design/shots/<card>/{design,app}.png
   ```
5. **Read both PNGs** (`design/shots/<card>/design.png` and `app.png`), describe
   the drift, then edit the component and/or `ts/frontend/src/index.css` to close
   it. Re-run `task design:shot -- <card>` and repeat until they match.
6. Keep tokens honest: `task design:tokens` should report zero drift.
7. For sizable component/page work, follow the repo's agent-dispatch guidance in
   `CLAUDE.md` (e.g. `react-specialist` + `typescript-pro`).

### Mode B — no target: propose design tasks

1. Run `task design:candidates` and compare against the app's current coverage:
   - Which Components-group cards (`badges`, `buttons`, `card`, `alerts`, `forms`,
     `graph`, `table`, `timeline`, …) are **not yet** in
     `ts/frontend/src/preview/registry.tsx`, or visibly drift when shot.
   - Cross-reference the `ui_kits/spinwatch/` screens for page-level work
     (dashboard, drives, timeline, pools, alerts, settings, drive-detail modal).
2. Optionally shoot a few wired cards (`task design:shot -- <card>`) to ground the
   assessment in real drift rather than guesswork.
3. Present a **short, prioritized list** of concrete tasks — each with the card
   key, what's off, and rough effort — and ask the user to choose. When they pick,
   switch to **Mode A** for that item.

## Notes

- **Browser**: `design:shot` uses whatever Chromium the environment bakes at
  `PLAYWRIGHT_BROWSERS_PATH` (`/opt/pw-browsers`) — never run `playwright install`
  (its CDN is blocked in cloud). Locally, `task design:browser` once, or set
  `SW_CHROMIUM`.
- **Fonts**: if the design side renders with fallback fonts, the network policy is
  blocking Google Fonts / Lucide CDNs — note it; the loop still works.
- **Scope**: this skill brings design into code one piece at a time. Don't
  mass-port the whole UI kit in one pass — work card by card, verifying each.
- Commit/push only when the user asks.
