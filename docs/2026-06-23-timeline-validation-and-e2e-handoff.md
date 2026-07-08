# DriveTimelinePanel — validation + e2e harness handoff (2026-06-23)

Branch: `feat/drive-timeline-panel` · Issue #13

Short session on top of Phase 4: validated the panel in a real browser and stood up
a committed browser-test harness. **Phase 4 is done, committed, and now proven in
Chromium.** Next is Phase 5 (migrate Dashboard + Timeline pages, delete
`drivestate/`).

## Committed this session
- `ec6cf2c` — Phase 4 (timeline group sync + virtualization). See
  `docs/2026-06-22-drive-timeline-panel-phase4-handoff.md` for the full account.
- `8b86508` — Playwright preview-gallery e2e harness (`ts/frontend/e2e/`).
- testing policy in `ts/frontend/CLAUDE.md` (this commit).

## Green status
- vitest: **34 files / 187 tests**; `tsc` clean; `bun run build` clean (still 80
  prod modules — panel stays dev-only until Phase 5).
- e2e: **6/6** in real Chromium — cross-panel hover sync, cross-panel drag
  (`--dtp-pan` fans to all layers, resets on release), and 30-panel virtualization
  (4 mounted / 26 placeholders), plus visual baselines for 6 gallery cards.

## How to run / verify
- `cd ts/frontend && bun run vitest run` — unit/logic.
- `bun run test:e2e` — browser checks (auto-starts the dev server; resolves a
  baked/cached Chromium via `e2e/browser.ts`, no `playwright install`).
- `bun run test:e2e:update` — refresh visual baselines after an INTENDED look change.
- WSL one-time: `sudo apt-get install -y libnss3 libnspr4 libasound2t64` (Chromium
  libs). Ad-hoc headless exploration is documented in the personal
  `wsl-headless-preview` skill (not in this repo).

## Carried forward / deferred
- **Design alignment NOT done.** The panel's visuals are not close to the Claude
  Design target yet — deliberately deferred; functionality is the current focus.
  Do this later via the design-sync loop (`/preview` card + `scripts/design/
  screenshots.ts`); the `drive-timeline-panel`/`-group` cards are already wired.
- From Phase 4 (still open, fold into Phase 5): IntersectionObserver culls *after*
  first paint (initial 30-panel mount is O(total); steady-state is bounded by
  visible); never `useStore(selectView(group))` for the whole object (rebuilt every
  hover frame — select primitives); 30-panel runtime profiling best done on the real
  Dashboard. Details in the Phase 4 handoff.

## NEXT — Phase 5 (migrate consumers + trash `drivestate/`)
Port `pages/Dashboard.tsx` (`DriveStatePanel` → `DriveTimelinePanel`, group
`"dashboard"`, wrapped in one `TimelineGroupProvider`) and `pages/Timeline.tsx`,
reconcile `useDriveSeries` → `loadDriveHistory`, then delete `components/drivestate/`
(+ dead legacy after confirming no importers). This is where the panel enters the
production bundle. Checkpoint: both pages on the new panel, old code gone,
vitest/tsc/build + `test:e2e` all green.
