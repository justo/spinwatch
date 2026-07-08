# DriveTimelinePanel — Phase 2 handoff (2026-06-20)

Branch: `feat/drive-timeline-panel` · Issue #13

Pause point: **Phase 2 (single-panel interaction) complete, unit-tested, and
verified interactively in `/preview`.** Not yet committed. Resume by committing,
then starting Phase 3 (remaining tracks + hover model).

Plan + design specs:
- `docs/2026-06-17-drive-timeline-panel-plan.md`
- `docs/2026-06-17-drive-timeline-panel-design.md`
- Phase 1 handoff: `docs/2026-06-19-drive-timeline-panel-phase1-handoff.md`

---

## What landed

| Task | Files | Notes |
|---|---|---|
| 2.1 | `hooks/useTimeScale.ts` (+test), `lib/timeWindow.ts` `overscanWindow` (+test) | overscan scale (layer wider than viewport). **Delivered + tested but not wired into the panel** — see deviation 1. |
| 2.2 | `hooks/useWheelZoom.ts` (+test), `lib/timeWindow.ts` `zoomWindow`/`MIN_SPAN`/`MAX_SPAN` (+test) | cursor-anchored, rAF-throttled, accumulates within a frame; clamps span to `[5min, 90d]`. |
| 2.3 | `hooks/useDragPan.ts` (+test), `lib/timeWindow.ts` `panWindow` (+test) | pointer drag → imperative `--dtp-pan` transform during drag; commits `panWindow` on release; sub-threshold = click. |
| 2.4 | `CrosshairOverlay.tsx` (+test) | subscribes `selectView(group).hoverTime` **alone**; panel `onMouseMove` → rAF-coalesced `setView`. |
| 2.5 | `DriveTimelinePanel.tsx` (+test) | toolbar presets + track toggles + range-strip "now ⇥" wired to `setView`/`setTrackConfig`. |

### Panel is now store-driven (was a fixed `window` prop in Phase 1)
- New prop: **`group`** (shared view key). The `window` prop is gone; the window
  lives in `selectView(group)` and every interaction round-trips through `setView`.
- The panel subscribes to `start`/`end`/`preset` as **primitives** (not the whole
  view object) so `hoverTime` changes re-render only the crosshair, not the stack.
- Seeds the group view from `activePreset` on mount if absent.
- `src/preview/registry.tsx` updated: seeds a `'preview'` group view + passes `group`.

### Verified green
- `bun run vitest run` → **25 files / 151 tests**
- `bun run tsc --noEmit -p .` → clean
- `bun run build` → clean (80 modules)
- Interactive (`/preview`, headless Chrome): wheel zoom (1d→13h, cursor-anchored),
  drag-pan (start shifts, span preserved, stats recompute), hover crosshair, presets,
  now-jump — all confirmed.

---

## Gotcha fixed this session (read before adding interaction hooks)

The preview seeds history in a `useLayoutEffect` that runs **after** the panel's
effects, so on first mount the panel is in its empty-state branch and the
interaction surface doesn't exist. Hooks that attached native listeners via
`useEffect(..., [ref])` bound to `null` and never re-attached. **Fix:** `useWheelZoom`
/`useDragPan` now take the **element** (`HTMLElement | null`), not a `RefObject`,
and depend on it; the panel passes a state-backed callback ref (`useState` +
`ref={setSurface}`). Any future native-listener hook should follow this pattern.

---

## Deviations carried into later phases

1. **Overscan rendering deferred.** Tracks compute live-edge/`now` from
   `window.end`; overscanning the window past `now` breaks that and the pulse
   placement (the Phase 1 deviation #3). Properly wiring overscan needs the track
   contract to separate *render extent* from *semantic window*. So Phase 2 pans at
   the visible scale: during an **active drag** a thin sliver of panel background
   shows at the leading edge until release commits. `useTimeScale`/`overscanWindow`
   are ready to wire when that contract split happens (natural fit with Phase 4
   virtualization + the live-edge-at-`now` change).
2. **Pan not clamped at `now`.** Dragging forward extends the window past `now`;
   the post-live region renders as no-data hatch (honest, but a future-clamp may
   read better). Low priority.

---

## NEXT STEP — Phase 3 (remaining tracks + hover model)
`ActivitySparklineTrack`, windowed `ProcessActivityTrack` (lane packing +
bar-anchored tooltip + click→emit), `useTimelineHover`, `useTimelineInteractions`,
dim-on-process-hover, and wake-event mapping + markers. Phase 3's tracks are
largely independent — a good place to flag `react-specialist`/`typescript-pro`
parallel dispatch (the per-track work doesn't collide like Phase 2's single-file
integration did).

## Process notes
- Per repo CLAUDE.md: never commit/push unless asked; subjects ≤ ~60 chars + at
  most one body paragraph; `Co-Authored-By: Claude Opus 4.8` trailer. Fictional
  identifiers only.
- TDD throughout: pure math (`zoomWindow`/`panWindow`/`overscanWindow`) tested
  first, then hooks (rAF stubbed synchronously), then the panel.
