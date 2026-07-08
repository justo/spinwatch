# DriveTimelinePanel — design spec

Status: **in progress** (brainstorming). Tracks GitHub issue #13. Depends on #12 (store) and #84 (continuous IO attribution, the process/sparkline data source).

The component is a vertically-stacked, **pluggable** set of timeline tracks visualizing one drive's history over a shared time window. Multiple panels on a page share zoom / scroll / hover via a named **group**, so interacting with any one panel updates all others in the group.

Rendering substrate: **DOM/SVG** (not canvas). The `timeline_explore/` design exploration is the visual source of truth; it is already DOM/SVG. Canvas is held in reserve as a per-track internal swap (see Perf §6).

---

## 1. Performance architecture (LOCKED)

The driving worst case: a NAS with ~30 disks, each a busy timeline, all in one group, all mirroring hover/zoom/pan. Naive DOM re-rendering of every panel on every mousemove would not survive this. The following five levers make DOM/SVG viable; **all are required**, not optional.

### 1.1 Split the static layer from the dynamic layer
Band geometry (power segments, process bars, sparkline, axis) depends **only** on `[data, visibleStart, visibleEnd]`. It does **not** depend on `hoverTime`. The crosshair is therefore a separate component (`CrosshairOverlay`) subscribing to `hoverTime` alone, while band tracks subscribe only to `{start, end}` (distinct Zustand selectors + shallow equality). A mousemove re-renders **only each panel's crosshair layer (~2 DOM nodes: a 1px line + a label)**. The band trees never touch on hover.

### 1.2 rAF-coalesce pointer writes
Pointer handlers never write the store directly. They stash the latest value in a ref and flush once per `requestAnimationFrame`, so there is ≤1 store update per frame regardless of event rate → ≤1 render pass per frame.

### 1.3 Pixel-quantize the bands
A busy disk at 30d zoom can have hundreds of sub-pixel segments. Adjacent same-state segments are coalesced at pixel resolution, so a track never emits more rects than it has pixels of paint width. **Node count is bounded by width, not data density** — "busy" costs the same as "quiet." Pure function (`lib/bands.ts`), unit-tested.

### 1.4 Virtualize the panel list
30 stacked panels do not fit on screen; ~4–6 are visible. An `IntersectionObserver` (`usePanelVisible`) mounts tracks only for on-screen panels; the rest render a fixed-height placeholder. **Cost scales with visible panels (~5), not total (30).** Largest single lever.

### 1.5 Memoize band geometry
`useMemo` keyed on `[data, start, end]`. Only zoom/pan changes start/end, and only for the ~5 mounted panels.

### 1.6 Pan = transform during drag, commit on release
Panning continuously shifts `[start, end]`, which would otherwise recompute/re-render every mounted band tree per drag frame. Instead, **`start/end` does not change during the drag**:

- The committed bands are already painted. During a drag the panel slides the already-rendered **scroll layer** with `transform: translateX(dragPx)` — GPU-composited, no React render, no geometry recompute, no reflow.
- Time→pixel is linear, so `translateX(dx)` is an exact proxy for shifting the window by `dx/width × span`. Commit on pointer-up writes the final window to the store **once**; the re-render lands pixel-perfect where the transform left it (no snap).
- Driven imperatively by a single rAF loop reading one shared `dragOffsetPx`. **Group-scoped**: every mounted panel in the group registers its scroll-layer node with a per-group controller, so a drag on any panel slides all grouped panels in lockstep — with zero React renders mid-drag.
- **Overscan**: each band layer paints ~1 viewport-width of margin on each side and clips to the viewport, giving slack to translate into before hitting unpainted data. A long drag approaching the overscan edge triggers an interim committed re-render. Pixel-quantization keeps the wider paint bounded.
- The crosshair/tooltips hide during drag (cursor → `grabbing`), so there is no per-frame label work.

### 1.7 Zoom = throttled commit (no transform trick initially)
Wheel-zoom changes scale, not just offset, so it cannot be a pure translate. Wheel events are discrete notches and far less frequent than mousemove, so cursor-centered zoom writes the new window via rAF-throttled store commits with memoized recompute. (Optional future polish: `scaleX` preview during a wheel burst with an ~80ms debounced commit. Not needed for initial smoothness.)

### 1.8 Two-tier state model (consequence of the above)
- **Store (Zustand)** = source of truth for the *committed* window + `hoverTime`. Drives React renders on discrete commits.
- **Per-group imperative controller** = the fast path for *in-flight* gestures (drag offset). Bypasses React; commits to the store on release.

This separation is the backbone: React renders from discrete store commits; continuous gestures are handled imperatively and committed once.

---

## 2. Pluggable track architecture

Pluggability comes from a hard split of responsibility:

- **The panel** owns everything that makes tracks synced/controllable: the shared window, the gesture surface (pan/zoom and the cross-stack crosshair), virtualization, the rAF drag controller, the crosshair overlay, and the single translateable **scroll layer** all tracks paint into.
- **A track** is *"given my data + a time→pixel scale, paint myself,"* plus its **own basic element interactions only — hover (tooltips) and click (highlight / filter elsewhere). Never scroll/zoom/pan** (those are the panel's). A track cannot break sync because it never touches it.

### 2.1 The track contract (base render — perf-critical, memoized)

```ts
// lib/timeWindow.ts
interface TimeWindow { start: number; end: number }       // epoch ms
interface TimeScale {
  width: number          // paint width (includes overscan)
  span: number           // end - start
  xOf(t: number): number // time → px, clamped to [0,width]
  timeAt(px: number): number
}

// tracks/TrackDefinition.ts
interface TrackDefinition<TData = unknown> {
  id: string                              // 'power' | 'process' | 'sparkline' | 'io-rec'
  label: string
  alwaysVisible?: boolean                 // power + axis can't be toggled off
  toggleKey?: keyof TrackConfig
  height: number | ((data: TData) => number)
  select(state: RootState, ctx: { serial: string; pool: string }): TData
  Component: React.FC<TrackRenderProps<TData>>
}

interface TrackRenderProps<TData> {
  data: TData
  scale: TimeScale
  window: TimeWindow
  now: number
  panelId: string        // = serial; identifies this panel instance
  trackId: string
}
```

The base `Component` re-renders **only** on `[data, window, now]` (memoized). It deliberately does **not** receive `hoverTime` — that changes every frame and would defeat perf §1.1.

Adding a track = implement `{ id, label, toggleKey, height, select, Component }`, append to `tracks/registry.ts`, add a key to `TrackConfig`. Nothing in the panel/store/other tracks changes. The **IO recording bar** is the canonical "add a track" exercise and the proof of pluggability.

### 2.2 Hover / cursor awareness (the primary-vs-secondary distinction)

Tracks frequently want to highlight/dim their elements based on where the cursor is, AND to know whether the cursor is *physically over them* or whether they're a secondary track merely receiving the synced crosshair. The store view state carries both the time and its origin:

```ts
interface ViewState {
  start: number; end: number; preset: string | null
  hoverTime: number | null
  hoverOrigin: { panel: string; track: string } | null   // where the cursor physically is
}
```

The panel derives `hoverOrigin` on mousemove: cursor-X → time, cursor-Y → which stacked track (the panel knows each track's y-range). Writes are rAF-coalesced (§1.2).

A hover-reactive track renders a **thin leaf sublayer** (never the base layer) that calls:

```ts
// hooks/useTimelineHover.ts — subscribes narrowly to hoverTime/hoverOrigin
function useTimelineHover(group: string, panelId: string, trackId: string): {
  time: number | null       // synced crosshair time (null when nobody hovers the group)
  isCursorHere: boolean     // cursor physically over THIS track  → primary, full effect
  isCursorInPanel: boolean  // cursor over this panel (maybe a sibling track) → medium effect
  //  both false           → secondary panel receiving the synced crosshair → suppress heavy effects
}
```

**Perf contract:** `useTimelineHover` is only ever called inside a leaf sublayer so the memoized base geometry stays off the per-frame hover render path. A track keeps its base bars/bands memoized on `[data, window]` and reacts to the crosshair in a separate small component — same static/dynamic split the panel uses for its own crosshair (§1.1). Continuous crosshair highlight must be cheap (e.g. brighten the single element under the cursor); heavy multi-element effects (the design's "dim all power segments not attributed to the hovered process") are driven by **discrete element hover**, not the per-frame crosshair, and are owned locally by the track — and a secondary track (`!isCursorHere`) may skip them entirely.

### 2.3 Element interactions (track-owned)

Tracks attach their own `onMouseEnter/Leave` (tooltips) and `onClick` to their rendered elements. Click emits an app-level event the consuming page handles (filter/highlight elsewhere):

```ts
function useTimelineInteractions(): { emit(ev: { trackId: string; panelId: string; datum: unknown; kind: 'click' }): void }
```

Panel gestures (pan/zoom/crosshair) live on the **container**, not an opaque overlay, so track-element events coexist via bubbling; the crosshair overlay is `pointer-events: none`. Click-vs-drag is disambiguated by a movement threshold in the gesture handler.

### 2.4 File structure (new `components/timeline/`; old `drivestate/` is deleted in the migration phase)

```
components/timeline/
  DriveTimelinePanel.tsx       # container: header, toolbar, range strip, scroll layer, overlays, gestures, virtualization
  TimelinePanelHeader.tsx      # status dot, dev, pool chip, model·size, asleep%/wakes, StatePill
  TimelineToolbar.tsx          # track toggles + zoom presets
  TimelineRangeStrip.tsx       # range / history / live + "now ⇥"
  CrosshairOverlay.tsx         # subscribes hoverTime ONLY
  EmptyState.tsx               # treatment A · hatched NO-DATA band (chosen)
  TimelineGroupProvider.tsx    # per-group imperative drag controller + scroll-layer registry
  tracks/
    TrackDefinition.ts         # contract + TrackRenderProps
    registry.ts                # ordered TIMELINE_TRACKS: TrackDefinition[]
    PowerStateTrack.tsx        # always visible
    ActivitySparklineTrack.tsx # toggleable
    ProcessActivityTrack.tsx   # toggleable — NEW windowed/pluggable (replaces drivestate's static one)
    TimeAxisTrack.tsx          # always visible
  hooks/
    useTimeScale.ts  useDragPan.ts  useWheelZoom.ts  usePanelVisible.ts
    useResizeWidth.ts  useTimelineHover.ts  useTimelineInteractions.ts
  lib/
    timeWindow.ts              # TimeWindow/TimeScale, presetWindow, axisTicks, MIN/HOUR/DAY
    bands.ts                   # pixel-quantize/coalesce segments → bounded rects (pure, tested)
    lanes.ts                   # lane packing for process bars (pure, tested)
```

## 3. Store shape — the #12 gap

`timelineSlice.ts` today has `tracks` + flat `processEvents` + a global `loadHistory`, but no group-shared view state. Extend it:

```ts
type TimelineSlice = {
  views: Record<string, ViewState>                 // keyed by group ("dashboard", "compare")
  setView(group: string, patch: Partial<ViewState>): void
  history: Record<string, { segments: TimelineSegment[]; wakeEvents: WakeEvent[] }>  // per serial
  activityByPool: Record<string, ProcessEvent[]>   // per pool (#84)
  tracks: TrackConfig                              // existing; gains a key per new track
  loadHistory(serial: string): Promise<void>
  // extension point (deferred): loadOlder(serial, before) + loadedRange for fetch-on-pan
}
```

Selectors `selectView(group)`, `selectHistory(serial)`, `selectActivity(pool)` hand tracks/overlays their narrow slices. Shared timeline types (`TimelineSegment`, `WakeEvent`, `ProcessEvent`, `PowerState`) consolidate into `ts/shared/src/index.ts` per the issue. Initial loading eager-loads a generous window (fit-to-history / 30d) and shows the skeleton/hatch left of `loadedStart`; fetch-on-pan is deferred.

## 4. Replacement scope (the old `drivestate/` is temporary and gets trashed)

`drivestate/` is consumed only by `pages/Dashboard.tsx` (`DriveStatePanel`) and `pages/Timeline.tsx` (`DriveTimelineCard`), both via `useDriveSeries`. The migration phase ports both pages to `DriveTimelinePanel`, reconciles `useDriveSeries` into the store's history loading, then deletes `components/drivestate/` wholesale. Standalone legacy `components/StateTimeline.tsx` / `components/DriveCard.tsx` are checked for remaining consumers and removed if dead.

## 5. Phasing & checkpoints

The system is too large for one pass; each phase ends at a reviewable checkpoint with passing tests.

- **Phase 0 — foundations (no UI).** Shared types; store `views/setView/history/activityByPool` + selectors; `lib/timeWindow.ts` (scale, presets, axis ticks); pure `lib/bands.ts` (pixel-quantize) and `lib/lanes.ts` with unit tests. *Checkpoint: store + libs tested.*
- **Phase 1 — static panel.** Header, toolbar, range strip, scroll-layer stack, `PowerStateTrack` + `TimeAxisTrack`, `EmptyState` (A). Fixed preset window, no interaction. *Checkpoint: renders a drive at a preset, matches the design via the screenshot-compare loop.*
- **Phase 2 — single-panel interaction.** `useResizeWidth`, `useWheelZoom`, `useDragPan` (transform + commit + overscan), crosshair hover via store, presets, now-jump. *Checkpoint: smooth zoom/pan/hover on one panel.*
- **Phase 3 — remaining tracks + hover model.** `ActivitySparklineTrack`; the new windowed `ProcessActivityTrack` with element-hover tooltip and discrete dim-on-process-hover; `useTimelineHover` primary/secondary; pixel-quantization wired in. *Checkpoint: all tracks render + interact on one panel.*
- **Phase 4 — group sync + scale.** `TimelineGroupProvider` (shared view + imperative drag controller across panels), `hoverOrigin` primary/secondary across panels, `usePanelVisible` virtualization. *Checkpoint: 2+ panels mirror; 30-panel perf profiled against the §1 targets.*
- **Phase 5 — migrate & trash.** Port Dashboard + Timeline pages to `DriveTimelinePanel`, reconcile `useDriveSeries`, delete `drivestate/` (+ dead legacy). *Checkpoint: pages work, old code gone, suite green.*
- **Phase 6 — deferred / proof.** Build the **IO recording bar** as the first net-new pluggable track (validates the contract end-to-end); fetch-on-pan; touch layout. *Optional, post-core.*
