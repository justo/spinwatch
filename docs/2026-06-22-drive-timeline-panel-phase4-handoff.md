# DriveTimelinePanel — Phase 4 handoff (2026-06-22)

Branch: `feat/drive-timeline-panel` · Issue #13

Pause point: **Phase 4 (group sync + virtualization) complete and unit-tested.**
Not yet committed. Resume by committing, then starting Phase 5 (migrate Dashboard +
Timeline pages onto the panel, delete `drivestate/`).

Plan + design specs:
- `docs/2026-06-17-drive-timeline-panel-plan.md`
- `docs/2026-06-17-drive-timeline-panel-design.md`
- Phase 3 handoff: `docs/2026-06-21-drive-timeline-panel-phase3-handoff.md`

---

## What landed

| Task | Files | Notes |
|---|---|---|
| 4.1 | `TimelineGroupProvider.tsx` (+test) | `createGroupController()`: a scroll-layer registry + one shared `--dtp-pan` it fans out to **every** registered layer. `TimelineGroupProvider` shares one controller across a group; `useGroupController(fallback)` returns it, or a panel-private fallback when there's no provider (lone-panel pan still works). |
| 4.2 | `DriveTimelinePanel.tsx` | The panel registers its scroll layer with the controller and routes drag offset through it, so a drag on any grouped panel slides all of them in lockstep (compositor-only, zero React renders mid-drag). Commit-on-release still writes the window once via `setView`. |
| 4.3 | `lib/trackHit.ts` (+test), `DriveTimelinePanel.tsx`, `tracks/PowerStateTrack.tsx` (+tests), `tracks/TrackDefinition.ts` | Removed the `hoverOrigin` `track:'power'` hardcode: `pickTrackByOffset` maps cursor-Y → the track row under it (pure, tested; DOM `offsetTop/Height` read once per hover frame on the hovered panel only). First real `useTimelineHover` consumer: `PowerCrosshairHighlight`, a thin leaf that brightens the single power segment under the synced crosshair (design §2.2's sanctioned cheap per-frame effect) — brighter on the panel/track the cursor is physically in, fainter on secondaries. `group` added to `TrackRenderProps` (optional, so tracks still render standalone in tests). |
| 4.4 | `hooks/usePanelVisible.ts` (+test), `DriveTimelinePanel.tsx` | `IntersectionObserver` (rootMargin 400px) → off-screen panels collapse to a same-height placeholder (height measured while visible). Defaults to visible when IO is absent (tests/SSR/preview), so a lone panel always renders fully. |
| 4.5 | `preview/registry.tsx` | New `drive-timeline-group` card: two panels (`/dev/sda` on `tank`, `/dev/sdb` on `pool2`) in one `TimelineGroupProvider` sharing a `preview-compare` window — verifies zoom/pan/hover (shared store view) **and** drag (imperative controller) mirror across both. Plus a `drive-timeline-stress` card (30 synced panels) for the checkpoint's virtualization/perf pass. |

### Why "cross-panel sync" was mostly already there
Zoom, scroll (committed window), and hover all live in the **shared store view**
(`views[group]`), and every panel/overlay subscribes to it by group — so those three
already mirrored across panels before Phase 4. The one thing the store can't carry
at per-frame rate is the **in-flight drag offset** (§1.8's two-tier model). That
imperative path is the substance of 4.1/4.2; the controller is the only new
cross-panel primitive.

### Verified green
- `bun run vitest run` → **34 files / 187 tests** (was 30/172)
- `bun run tsc --noEmit -p .` → clean
- `bun run build` → clean, **still 80 modules** — the panel is reachable only via the
  dev-only `/preview` route; it enters the prod graph in Phase 5. Interactive
  verification: `bun run dev` → `/preview` → `drive-timeline-group`.

The `Error: connect ECONNREFUSED 127.0.0.1:3000` line in the vitest output is
pre-existing (a test touches the API client); the suite still reports all green.

---

## Deviations / things deliberately left

1. **30-panel profiling not done as a standalone pass.** Virtualization caps mounted
   tracks at the visible ~5, and hover/pan are off the band-render path by
   construction (§1.1/§1.6), so the targets should hold — but it hasn't been
   measured on a real 30-drive page. Phase 5 puts the panel on the live Dashboard,
   which is the natural place to profile it. Do it there.
2. **Group controller writes synchronously per pointermove, not from a free-running
   rAF loop.** `setDragOffset(dx)` rAF-coalesces non-zero moves (so multiple
   pointermoves in a frame collapse to one write) but applies the **release (dx=0)
   synchronously** — a trailing rAF reset would flash a 1-frame snap-back against the
   store commit. Net effect matches §1.6 (one composited write per frame, commit
   once on release) without a persistent loop.
3. **Cursor-Y→track uses live DOM `offsetTop/Height`.** Correct in the browser;
   in jsdom those read 0 so `hoverOrigin.track` falls back to `'power'` in tests. The
   *math* is covered by `pickTrackByOffset`'s unit tests; the DOM read is a thin,
   untested adapter.
4. **`ProcessHoverContext` is still panel-local** (Phase 3). Cross-panel
   process-dim was explicitly out of scope; the crosshair highlight (4.3) is the
   group-coherent hover effect. Promote the context to the group controller only if
   a future design wants the process spotlight mirrored across panels.

## Open findings to weigh in Phase 5 (surfaced while pressure-testing P4)

- **Virtualization culls *after* first paint, not before.** `usePanelVisible`
  defaults to `visible: true` (so a lone panel / jsdom always render fully), and a
  real `IntersectionObserver` fires its first callback *after* the initial paint. So
  on a 30-drive Dashboard, all 30 panels mount once on load, then the ~25 off-screen
  ones collapse a frame later. **Steady-state interaction cost is still bounded by
  the visible ~5** (the lever that matters for hover/pan), but the initial mount is
  O(total). A clean fix (default to collapsed when IO is present) needs a *functional*
  IO in the test env — jsdom ships a **non-firing stub** (`typeof IntersectionObserver
  === 'function'` but it never calls back), so flipping the default today would leave
  every panel test stuck on a placeholder. Do this in Phase 5 alongside a real IO mock.
- **Two per-panel per-frame hover leaves now, not one.** `CrosshairOverlay` *and*
  `PowerCrosshairHighlight` both subscribe to `hoverTime` and re-render on each
  coalesced hover frame. Both are tiny leaves and the memoized bands stay off the
  path (verified by the `memo` boundary), so the §1.1 budget holds — but the
  per-mounted-panel hover work is ~2 leaves, not ~1. Keep new hover-reactive leaves
  to this same shape.
- **Footgun for Phase 5 consumers: never subscribe to the whole view object.**
  `setView` rebuilds `views[group]` (and a fresh `hoverOrigin` object) every hover
  frame, so `useStore(selectView(group))` re-renders **every frame** on hover.
  Today every consumer selects *primitives* (`?.start`, `?.hoverTime`, …) so nothing
  churns — but a Phase 5 page that does `const v = useStore(selectView(group))` and
  reads `v.start` will re-render the whole subtree on hover. Add a `selectWindow`
  primitive-pair selector if that pattern shows up.

## Not yet done — the checkpoint's interactive half
The numbers (187 tests, tsc, build) are green, but **Phase 4's checkpoint also asks
to profile a 30-panel page against the §1 targets, and that hasn't been run.** A
`drive-timeline-stress` preview card (30 synced panels) now exists for exactly this:
`bun run dev` → `/preview` → scroll it and confirm (a) off-screen panels show as
placeholders, (b) a drag on one panel slides all visible ones, (c) hover stays
smooth with DevTools Performance showing only crosshair/highlight leaves repainting.
Recommended before declaring Phase 4 closed; it also de-risks Phase 5's migration.

## NEXT STEP — Phase 5 (migrate consumers + trash `drivestate/`)
Port `pages/Dashboard.tsx` (`DriveStatePanel` → `DriveTimelinePanel`, group
`"dashboard"`, wrapped in one `TimelineGroupProvider`) and `pages/Timeline.tsx`,
reconcile `useDriveSeries` → `loadDriveHistory`, then delete `components/drivestate/`
(+ dead legacy `StateTimeline.tsx`/`DriveCard.tsx` after confirming no importers).
This is also where the panel finally enters the production bundle and where the
30-panel profiling pass should happen. Checkpoint: both pages on the new panel, old
code gone, suite/tsc/build green.

## Process notes
- Per repo CLAUDE.md: never commit/push unless asked; subject ≤ ~60 chars + at most
  one body paragraph; `Co-Authored-By: Claude Opus 4.8` trailer. Fictional
  identifiers only.
- TDD throughout: pure cores first (`createGroupController`, `pickTrackByOffset`,
  `usePanelVisible`), then the panel wiring + a 2-panel group-sync integration test
  asserting a controller drag fans `--dtp-pan` out to both scroll layers.
