# Moving the timeline tracks from DOM to canvas

**Status:** analysis only — nothing here is implemented. Written alongside the
interaction/density work in `useTimelineGestures` + `lib/processLayout`, because
that work is what makes the migration cheap, and because the question "when do we
actually need canvas?" now has a concrete answer.

## Where we are

After the density work, painted element counts are bounded by **paint width**, not
by data volume:

| Track | Bound | Nodes at 900px |
|---|---|---|
| `PowerStateTrack` bands | run-length-encoded **device**-pixel columns (`quantizeBands`) | ≤ ~80 typical, `width × dpr` worst case |
| `ActivitySparklineTrack` | one per 3px bucket (`sparkBars`) | ≤ 300 |
| `ProcessActivityTrack` | lane budget × width / (min bar + gap) (`layoutProcessBars`) | ≤ ~300 |
| `TimeAxisTrack` | `width / 110` ticks | ≤ 9 |

So one panel is a low-hundreds-of-nodes budget regardless of whether the pool ran 5
sessions or 50,000. The panel stack is virtualized (`usePanelVisible`), so only
on-screen panels pay anything at all.

**This means canvas is not currently needed for correctness or for the common
case.** The honest trigger conditions are below.

## When canvas actually becomes necessary

1. **Continuous zoom/pan feedback instead of transform-and-commit.** Today a drag
   slides a pre-rendered layer via `--dtp-pan` (compositor only) and commits one
   window on release; pinch and wheel commit one window per rAF, and each commit
   re-renders the React tree for every visible panel. That is fine for ~10 panels
   and starts to bite at 30+ on a slow client — it is the one thing in the current
   design that scales with *panel count × commit rate*. Canvas would make a pinch
   redraw cost a few hundred `fillRect` calls per panel instead of a React
   reconciliation pass.
2. **Per-sample detail at high zoom.** If we ever want to draw raw per-poll samples
   rather than quantized bands (e.g. a 5-minute window showing every second), the
   pixel-quantization bound stops applying and node counts follow the data.
3. **Overlay work DOM is bad at** — density heatmaps, gradient-shaded intensity,
   sub-pixel antialiased marks, thousands of independent glyphs.

Until one of those lands, migrating buys performance we do not need and costs
accessibility, testability, and hit-testing that we currently get for free.

## What the migration would look like

The architecture is already shaped for it, because every track's geometry is a pure
function of `(data, window, scale, now)` living in `lib/`, and the components are
thin maps over that output. That separation is the migration.

### 1. The track contract barely changes

`TrackDefinition` (`tracks/TrackDefinition.ts`) says a track is "given my data + a
time→pixel scale, paint myself". Add a second, optional way to paint:

```ts
export interface TrackDefinition<TData = unknown> {
  // …existing fields…
  Component?: FC<TrackRenderProps<TData>>;   // DOM path (today)
  draw?(ctx: CanvasRenderingContext2D, props: TrackRenderProps<TData>): void; // canvas path
  /** Which mark, if any, sits at this point — replaces DOM hit-testing. */
  hitTest?(props: TrackRenderProps<TData>, x: number, y: number): unknown | null;
}
```

Tracks migrate one at a time; the panel renders `draw` into a shared canvas when
present and falls back to `Component`. No big-bang cutover, and the registry stays
the single place a track is declared.

### 2. One canvas per panel, not per track

Draw the whole track stack into a single `<canvas>` sized to the surface, with each
track translated to its lane band. One context, one clear, one paint per frame.
Keep the existing `data-track-id` row divs as **zero-height layout metadata**, or
better, move the y-band math into a pure `trackBands(defs, data)` helper so
`pickTrackByOffset` no longer needs real DOM `offsetTop` (it is already pure over a
minimal box shape, so this is a small change and would let it be tested without
Playwright).

### 3. HiDPI and resize

```ts
const dpr = window.devicePixelRatio || 1;
canvas.width = cssW * dpr; canvas.height = cssH * dpr;
canvas.style.width = `${cssW}px`; canvas.style.height = `${cssH}px`;
ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
```

Driven off the existing `useResizeWidth` observer. Re-paint on `[data, window,
width, now, dpr]` — the same dependency list the components already memoize on.

### 4. The pan fast path

This is the part that gets *better*. Today `--dtp-pan` slides a DOM layer. With
canvas, keep exactly the same trick — the canvas element itself is what gets
`translateX(var(--dtp-pan))`, so `TimelineGroupProvider`'s controller is unchanged
and a drag still costs zero paints. On commit, redraw instead of reconcile. The
panels already draw into the overscanned window (`useTimeScale`), so the slide
never exposes blank edges; that carries over unchanged.

### 5. Hit-testing is the real cost

Today the browser does it: each process bar is an element with its own
`pointerenter`/`click`. On canvas that becomes explicit. Two options:

- **Analytic hit-test.** `layoutProcessBars` already returns `{x, w, lane, items}`
  per bar — a hover is a binary search over the lane's bars by x. Cheap, exact, and
  the layout function needs no changes. This is the recommended path.
- **Hit-map canvas.** Draw each mark in a unique colour to an offscreen canvas and
  read the pixel under the cursor. Robust for irregular shapes; overkill for
  rectangles.

Either way the panel gains one `pointermove` → `hitTest` → `setHovered` path, and
the tooltip stays a portalled DOM node (it is already portalled to `<body>`, so it
does not care what is underneath).

### 6. What we would lose, and how to pay it back

| Lost | Mitigation |
|---|---|
| `data-testid="process-bar"` / `power-band` assertions | Test `lib/processLayout` + `lib/bands` directly (already fully unit-tested) and keep Playwright visual baselines for pixels. The vitest suite mostly asserts geometry, not DOM, so most tests survive. |
| Per-mark `title` tooltips | Already superseded by the custom tooltip for process bars. |
| Screen-reader access to individual marks | Keep the panel's `role="group"` + `aria-label`, and add an off-screen text summary (e.g. "6 sessions, 91% asleep, 3 wakes") — arguably better than today, where the marks are unlabelled divs. |
| Browser-native focus/hover states | Explicit draw states; a small amount of code, no behavioural loss. |
| CSS tokens (`var(--accent-dim)`, `color-mix`) | Resolve once per theme change via `getComputedStyle(el).getPropertyValue('--accent-dim')` into a palette object; `tracks/powerStatePalette.ts` is already the single place colours are chosen, so this is one function. |

## Recommended sequence, if we do it

1. Make `pickTrackByOffset` consume a pure `trackBands()` result rather than DOM
   offsets. (Useful on its own — removes the last layout read from the hover path.)
2. Add the `draw`/`hitTest` fields to `TrackDefinition` and a `<TimelineCanvas>`
   that renders any track exposing `draw`, falling back to `Component`.
3. Extract a `themePalette()` that snapshots the CSS custom properties.
4. Migrate `PowerStateTrack` first — the most marks, the simplest geometry, and it
   is already `memo`ized, pure, and rasterized on the device grid (canvas wants
   exactly that grid, so the geometry transfers as-is). Compare against its
   visual baseline.
5. Migrate the sparkline (trivial), then the process track (needs `hitTest`).
6. Leave `TimeAxisTrack` in DOM. It is ≤ 9 ticks of real text; canvas text costs
   more than it saves and loses font tokens and selection.

## Recommendation

**Don't migrate yet.** The density work removed the failure mode that would have
forced it, and the current DOM path keeps hit-testing, accessibility, and test
surface for free. Revisit when either (a) we want continuous per-frame redraw
during pinch across 30+ panels, or (b) a track needs to draw per-sample detail that
cannot be pixel-quantized. Step 1 above is worth doing regardless.
