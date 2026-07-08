# DriveTimelinePanel — Phase 1 handoff (2026-06-19)

Branch: `feat/drive-timeline-panel` · Issue #13 (depends on #12, #84)

Pause point: **Phase 1 complete and committed; Phase 1 checkpoint (screenshot
compare) not yet run.** Resume by verifying the panel against the design, then
starting Phase 2.

Plan + design specs:
- `docs/2026-06-17-drive-timeline-panel-plan.md`
- `docs/2026-06-17-drive-timeline-panel-design.md`

---

## Where we stand

**Phase 0 — Foundations: complete** (committed before this session; verified this
session). Shared types, store `views`/`history`/`activityByPool` + selectors, and
the pure libs `timeWindow` / `bands` / `lanes` / `segments`, all unit-tested.

**Phase 1 — Static panel: complete** (this session). Five commits on top of
Phase 0:

```
5987d7a Add DriveTimelinePanel container + preview mount (#13)   # task 1.9
d55e94c Add timeline EmptyState + track registry (#13)            # tasks 1.7, 1.8
c76d6c6 Add timeline panel chrome + ms formatters (#13)           # task 1.6
48501e9 Add power + axis tracks and useResizeWidth (#13)          # tasks 1.3–1.5
38c4876 Add timeline power palette + track contract (#13)         # tasks 1.1, 1.2
```

Task-by-task:

| Task | Files | Notes |
|---|---|---|
| 1.1 | `tracks/powerStatePalette.ts` (+test) | registry-driven colour/text + `NODATA_HATCH`/`SKELETON_HATCH`; `windowStats` derives asleep%/wakes from the registry `asleep` flag; `isAwake`/`isAsleep` exported. Colours ported from design `panel-data.jsx` `STATES`/`STATE_TEXT`. |
| 1.2 | `tracks/TrackDefinition.ts` | the pluggable track contract (`TrackDefinition`, `TrackRenderProps`, `TrackSelectCtx`); re-exports `TimeScale`/`TimeWindow`. Base props deliberately exclude `hoverTime`. |
| 1.3 | `tracks/PowerStateTrack.tsx` (+test) | `React.memo`, `useMemo` over `quantizeBands`; bands as absolute divs; `unknown`→hatch; live-edge pulse when `now >= window.end-1000`. |
| 1.4 | `tracks/TimeAxisTrack.tsx` (+test) | consumes `axisTicks`/`chooseStep`; ms/local labels via `lib/format` + `useTimeFormat` (12/24h). |
| 1.5 | `hooks/useResizeWidth.ts` (+test) | ResizeObserver → width; fallback 860 (used in tests/SSR — no ResizeObserver there). |
| 1.6 | `TimelinePanelHeader.tsx` (+test), `TimelineToolbar.tsx`, `TimelineRangeStrip.tsx`, `lib/format.ts` (+test), `timeline.css` | presentational chrome ported from design `panel.jsx`; `timeline.css` holds the exploration's `dtp-chip`/`dtp-poolchip`/`dtp-spin` + keyframes `dtp-pulse`/`dtp-shimmer`/`dtp-rot`. |
| 1.7 | `EmptyState.tsx` (+test), `Labeled.tsx` | treatment A (hatched NO-DATA band + caption over a real axis). `Labeled`/`LABEL_W` extracted to avoid a panel↔EmptyState import cycle. |
| 1.8 | `tracks/registry.ts` (+test) | ordered `TIMELINE_TRACKS` = `[power, axis]`, both `alwaysVisible`. |
| 1.9 | `DriveTimelinePanel.tsx` (+test), `src/preview/registry.tsx` | layout container: header/toolbar/range-strip + registry-driven track stack sharing one `[window]→px` scale; empty-state branch; per-track store subscription via `TrackRow`. Mounted in `/preview` under key `drive-timeline-panel` with a deterministic 24h fixture exercising all five states. |

All new timeline code is under `ts/frontend/src/components/timeline/`.

### Verified green
- `cd ts/frontend && bun run vitest run` → **21 files / 121 tests pass**
- `bun run tsc --noEmit -p .` → clean
- `bun run build` → clean (80 modules)

---

## Environment gotcha (do this first on resume)

The checkout was missing the bun workspace symlink for `@spinwatch/shared`, which
made Vite fail to resolve it (4 test files errored) even though `tsc` passed. Fix
is a one-liner — no code change, working tree stays clean:

```bash
cd ts && bun install      # recreates frontend/node_modules/@spinwatch/shared symlink
```

If `bun run vitest run` reports `Failed to resolve import "@spinwatch/shared"`,
this is the cause.

---

## Design access (confirmed working this session)

- Live design source is the **claude.ai/design** project **"SpinWatch Design
  System"** (`projectId 1c501552-b87e-486c-9388-7637e1b3c4bc`), reachable via the
  official **`DesignSync`** tool (read scopes granted to the claude.ai login).
- Visual source of truth for this component: `timeline_explore/panel.jsx`,
  `timeline_explore/panel-data.jsx`, `timeline_explore/index.html` (holds the
  `dtp-*` CSS), and `frontend/css/timeline.css` (the *old* `.ds-`/`.tlx-` CSS — not
  used by the new panel).
- The custom `/design-sync` skill (share-link + `scripts/design/*` screenshot loop)
  is **disabled on this branch** (commit `67d87de`, "conflicts with the official
  one"). The standard `screenshot.ts` loop renders `preview/<card>.html`; there is
  no `preview/*.html` for the new panel — its design lives in the
  `timeline_explore/` canvas. Plan for the diff: screenshot the canvas directly,
  not via the standard loop (see next step).

---

## NEXT STEP — Phase 1 checkpoint (screenshot compare)

Verify `DriveTimelinePanel` against the design before starting Phase 2.

Agreed approach (per Justin): run **headless Chromium against the freshly-pulled
`timeline_explore/` design files**, and shoot the app's `/preview`
`drive-timeline-panel` card, then compare side by side. Concretely:

1. Pull the live `timeline_explore/*` (+ `colors_and_type.css`) via `DesignSync`
   `get_file` into a scratch dir; render `timeline_explore/index.html` headless for
   the **design** side. (Network-blocked CDNs for React/Babel/fonts may need a
   local shim — note if fallback fonts appear.)
2. `cd ts/frontend && bun run dev`; screenshot the `drive-timeline-panel` card at
   `/preview` for the **app** side.
3. Compare; adjust the panel; repeat.

### Deviations from the design to confirm/adjust at the checkpoint
1. **Track width** = `stackWidth − LABEL_W` (no overflow). The design literally
   paints at `innerW` and lets the card clip ~58px on the right (incl. the
   live-edge pulse). Confirm the right edge / live-edge x matches, or switch to the
   design's clip behaviour.
2. **Dropped** the design's `sleep`→`opacity: 0.92` special-case, to honour the
   plan's "never branch on specific state keys outside the registry (only
   `unknown`)" rule. Confirm this reads acceptably.
3. **Live-edge pulse** placement at the track-region right edge.

---

## Remaining phases (from the plan)

- **Phase 2** — single-panel interaction: `useTimeScale`, `useWheelZoom`,
  `useDragPan` (transform + commit + overscan), crosshair hover via store,
  presets, now-jump.
- **Phase 3** — remaining tracks + hover model: `ActivitySparklineTrack`, new
  windowed `ProcessActivityTrack`, `useTimelineHover` primary/secondary, wake
  markers.
- **Phase 4** — group sync + virtualization: `TimelineGroupProvider`,
  `hoverOrigin` across panels, `usePanelVisible`; profile 30 panels.
- **Phase 5** — migrate Dashboard + Timeline pages to `DriveTimelinePanel`, delete
  `components/drivestate/` (+ dead legacy), drop old 4-state `PowerState` shim.
- **Phase 6** — deferred/proof: IO-recording track (pluggability proof),
  fetch-on-pan, touch layout.

---

## Process notes for whoever resumes
- Per repo CLAUDE.md: never commit/push unless asked; commit subjects ≤ ~60 chars
  + at most one body paragraph; end with the `Co-Authored-By: Claude Opus 4.8`
  trailer. No fictional real identifiers — fixtures use `/dev/sda`, `tank`, etc.
- Commit cadence used here: one commit per task group, suite + `tsc` green first.
- Tests are co-located `*.test.ts(x)`, Vitest + happy-dom + Testing Library;
  run from `ts/frontend`.
