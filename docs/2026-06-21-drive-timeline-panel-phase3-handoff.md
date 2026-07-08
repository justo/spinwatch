# DriveTimelinePanel — Phase 3 handoff (2026-06-21)

Branch: `feat/drive-timeline-panel` · Issue #13

Pause point: **Phase 3 (remaining tracks + hover model) complete and unit-tested.**
Not yet committed. Resume by committing, then starting Phase 4 (group sync +
virtualization).

Plan + design specs:
- `docs/2026-06-17-drive-timeline-panel-plan.md`
- `docs/2026-06-17-drive-timeline-panel-design.md`
- Phase 2 handoff: `docs/2026-06-20-drive-timeline-panel-phase2-handoff.md`

---

## What landed

| Task | Files | Notes |
|---|---|---|
| 3.1 | `lib/sparkline.ts` (+test), `tracks/ActivitySparklineTrack.tsx` (+test) | `sparkBars` buckets the window and measures session concurrency, normalized to the busiest bucket; bounded by width, not data density. Base-geometry only (memoized). |
| 3.2 | `tracks/ProcessActivityTrack.tsx` (+test) | `packLanes` bars; bar-anchored tooltip **portalled to `<body>`** (so the row's pan-clip can't eat it); click → `emit`. Height grows with lane count via `processTrackHeight`. |
| 3.3 | `hooks/useTimelineHover.ts` (+test) | `{ time, isCursorHere, isCursorInPanel }` from `selectView`, three primitive subscriptions. Built + tested; first real consumers arrive in Phase 4 (cross-panel suppression). |
| 3.4 | `hooks/useTimelineInteractions.tsx` (+test) | `TimelineInteractionProvider` + `useTimelineInteractions()`; default no-op so tracks work outside a provider. |
| 3.5 | `ProcessHoverContext.tsx`, `PowerStateTrack.tsx` (+test) | Panel-local process-hover channel. `PowerDimOverlay` (thin leaf in PowerStateTrack) scrims the window outside the hovered process's span — bands stay memoized. |
| 3.6 | `store/timelineSlice.ts`, `PowerStateTrack.tsx` (+test) | `loadDriveHistory` now also fetches `api.getEvents({ disk_id })` → `wakeEvents` (`toWakeEvent`, confidence `unknown`/null → `low`). Wake markers render on the power track, opacity by confidence. |

### Panel restructured for track-element interaction (design §2.3)
Phase 2 put an **opaque gesture overlay on top** of the track stack — that would
block process-bar hover/click. The panel is now a **two-column layout**: a fixed
`LABEL_W` label gutter + a content column that **is** the gesture surface and
*wraps* the tracks. Element events bubble up to it, so pan/zoom and bar
hover/click coexist. `TrackRow` was split into `TrackLabel` (gutter) +
`TrackContentRow` (content); both subscribe to the same slice so the two columns
stay row-aligned by height. The pan transform moved to the shared content layer;
`CrosshairOverlay` is `pointer-events: none` (z-index 4, below the portalled
tooltip).

### `useDragPan` now captures the pointer lazily
Capturing on `pointerdown` swallowed the `click` a bar needs. It now captures
**only once movement crosses the threshold** (i.e. it's unambiguously a drag), so a
stationary press leaves the element's click intact. All existing drag-pan tests
still pass unchanged.

### Preview fixture extended
`src/preview/registry.tsx` now seeds `activityByPool.tank` (5 IO sessions, some
overlapping) and three wake events of varying confidence, so the activity/process
tracks, lane packing, tooltip, dim-spotlight, and wake markers are all exercisable
at `/preview` (`bun run dev`, dev-only route).

### Verified green
- `bun run vitest run` → **30 files / 172 tests**
- `bun run tsc --noEmit -p .` → clean (full typecheck of all new files)
- `bun run build` → clean. **Note:** the prod bundle is unchanged at 80 modules
  because the panel is reachable only through the **dev-only** `/preview` route
  (`App.tsx`: `import.meta.env.DEV ? lazy(...) : null`); it enters the production
  graph in Phase 5 when pages migrate onto it. Interactive verification is via
  `bun run dev` → `/preview` (not the screenshot harness — there is no design card
  for this panel).

---

## Bug fixed this session (read before touching the registry)

`tracks/registry.ts` (committed, Phase 1, power+axis only) **coexisted with** an
untracked `tracks/registry.tsx`. TypeScript/Vite resolve `.ts` before `.tsx`, so
`./tracks/registry` silently imported the **2-track** file — the new sparkline +
process tracks were never registered, and the suite passed because nothing asserted
the new tracks render *in the panel*. Fixed by consolidating the 4-track stack into
`registry.ts` and deleting `registry.tsx`. A new `DriveTimelinePanel` test seeds
pool activity and asserts `process-bar` + `spark-bar` render, so this can't regress.

Also: track selectors must return a **stable** empty reference (`EMPTY_ACTIVITY`),
never `?? []` — a fresh array per call makes `useStore` re-render forever
("Maximum update depth exceeded"). Mirrors `EMPTY_POWER`.

---

## Deviations carried into later phases

1. **`hoverOrigin` track is hardcoded to `'power'`** (panel `onMove`). Deriving the
   track from cursor-Y needs each row's y-range; deferred to Phase 4, where
   `useTimelineHover`'s `isCursorHere`/`isCursorInPanel` start driving cross-panel
   suppression. Today nothing visual depends on it (dim is driven by the discrete
   `ProcessHoverContext`, not `hoverOrigin`).
2. **Carried from Phase 2 (still open):** overscan rendering not wired
   (`useTimeScale`/`overscanWindow` ready); pan not clamped at `now`.

---

## NEXT STEP — Phase 4 (group sync + virtualization)
`TimelineGroupProvider` (shared view + imperative cross-panel drag controller),
`hoverOrigin` primary/secondary across panels (first real `useTimelineHover`
consumers), `usePanelVisible` (`IntersectionObserver`) virtualization, and a
2-panel `GroupDemo` in `/preview`. Profile a 30-panel page against the §1 targets.

## Process notes
- Per repo CLAUDE.md: never commit/push unless asked; subject ≤ ~60 chars + at most
  one body paragraph; `Co-Authored-By: Claude Opus 4.8` trailer. Fictional
  identifiers only.
- TDD throughout: pure math (`sparkBars`) and the hook first, then the tracks, then
  the panel wiring + the regression test that would have caught the shadowing.
