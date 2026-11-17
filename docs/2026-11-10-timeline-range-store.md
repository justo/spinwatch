# Timeline range store: tiled, incremental drive-state history

Design for #460. The epic holds phase order and progress; this page holds the
reasoning. Revised after a read of the code it replaces. "Rejected" at the end
records what was planned and dropped, and why.

## Problem

`loadTimelineWindow` (`src/core/ui/src/store/timelineSlice.ts`) refetches the
whole visible window — coverage, every pool's activity, every drive's states —
on every pan, zoom step and 30s tick, and replaces what the store holds.

- **Correctness.** `GET /disks/:id/states` capped a window at its newest 200
  rows and still appended the carry-in anchor (#61). A window with more than 200
  transitions lost its older rows, and the anchor's state painted across them:
  the whole band flipped Standby↔Idle, and asleep % 100↔0, as the window was
  dragged. #459 removes the cap as a stopgap, which makes the payload unbounded
  and refetched every tick.
- **Cost.** History that cannot change is downloaded again every 30s.
- **Hot paths.** `quantizeBands` samples every pixel column with a linear scan
  of the segments (O(width·n)), and `aggregatePoolSegments` resolves every
  boundary with a linear `stateAt` per member (O(bounds·members·n)), recomputed
  whenever `now` moves. Both are fine at today's 200-row cap and quadratic past it.
- **The 24h header stats** (`Timeline.tsx`, `Dashboard.tsx`) read whatever window
  is loaded, so panning a week back computes "asleep · 24h" from rows that are
  not the last 24h.

## What can change after it is written

| Data | Mutability | Consequence |
|---|---|---|
| `disk_states` | Append-only. A tick stamps rows with its start time and writes them after the probe answers, so a row can land up to one poll interval plus the probe's latency in the past. Pausing a pool appends `UNMONITORED` at now. Retention deletes from the old end. No runtime `UPDATE`. | Rows older than `now − (poll interval + margin)` never change: **settled**. |
| `daemon_sessions` (coverage) | Only the open session's `last_seen_at` advances. | Same rule: coverage in a settled tile is final. |
| `/activity` bars | Open sessions and spans extend; `scheduled` is matched at read time against a registry that usually arrives after the activity; a KB re-match relabels identities. | **Not tiled.** Stays on the window loader. |
| Platter I/O | Bucketed at a step chosen from the visible span. | Not tiled (needs fixed step levels first). |
| Change markers | Few rows; operator markers come and go. | Fetched whole, as now. |
| Anything | Import and reset replace the database. | A data epoch: a change discards everything held. |

## Server: collapse to drawn states

The UI maps raw power modes to drawn states (`RAW_MAP` in `lib/segments.ts`):
`IDLE_A` and `IDLE_B` are both `idle`, the three `STANDBY*` modes are `standby`.
A drive flapping `IDLE_A↔IDLE_B` writes a row every poll and draws one unbroken
band. The map moves to `@spinwatch/shared` and the server applies it, dropping
any row whose drawn state equals the one before it. The busiest realistic case —
idle-mode flapping — then costs nothing on the wire.

## Model

**Tiles.** Time is cut into fixed 6h tiles. The size is a client constant sent
with each request; it never changes at runtime or with zoom. One request returns
any run of consecutive tiles for any set of drives.

**What a tile holds**, per drive:

- `start`: the drawn state in force at the tile's first instant — the last row
  before it, however long ago — or `null` when the drive has no earlier row. A
  tile in the middle of a long sleep has no rows and `start: standby`.
- `t` / `s`: the changes inside the tile, oldest first. `t` is seconds from the
  tile start; `s` indexes the response's state table.
- `truncated`: the per-tile cap (5,000 changes per drive) was hit. The tile is
  complete up to its last row and **unknown after it**; nothing is inferred and
  nothing is continued. At a 30s poll a tile holds at most 720 rows, so this is a
  bound, not a code path anyone expects to see.

And once per tile, for all drives: `coverage`, the daemon-session intervals
clipped to the tile.

**Every tile carries its own `start`.** The alternative — one per contiguous run,
later tiles inheriting the previous tile's last state — would make a tile
unpaintable until its left neighbour arrives (requests go in view-first order),
would orphan the next tile when one is evicted, and "inherit from the left" is
the bug that started this. The server gets every `start` but a request's first
free, from the previous tile's last row; the first costs one indexed lookup.

**Settled and live.** Each response carries `settled_to` (server time minus the
poll interval and a 5 min margin). A tile ending at or before it is settled and
never fetched again. A live tile is refetched whole on each tick — at most two
of them, a few hundred rows — and its last state is open-ended: drawn to `now`
and clipped by coverage, exactly as today, so the now-marker and the bars never
disagree between ticks (#186).

**Epoch.** Each response carries `epoch` (a per-boot id plus a counter bumped by
import and reset). A changed epoch discards everything held.

## Drawing rules

These are what keep the flip from recurring:

1. A tile's `start` covers only that tile, up to its first row.
2. A settled tile's last state runs to the tile end; a live tile's runs to `now`;
   a truncated tile's stops at its last row.
3. A missing tile is unknown (the no-data hatch), never its neighbour continued.
4. A drive with `start: null` and no rows is unknown in that tile.
5. Neighbouring tiles cross-check: a tile's `start` must equal the previous held
   tile's last state. A mismatch (retention deleting a carry-in row between the
   two fetches, say) drops both so they are fetched again. A pair that mismatches
   twice is drawn as fetched and logged, rather than refetched forever.

## Client: series as columns

A drive's history for a window is a `StateSeries`: a `Float64Array` of change
times (ms), a `Uint8Array` of state codes, and the state in force before the
first. Coverage clipping, the absent-drive cap (#286), `stateAt` (binary search),
`windowStats`, `fleetAsleepPct`, the pool fold (a merge walk over the members)
and `quantizeBands` (one pass over columns and changes) all run on columns in
linear or `n log n` time. About 9 bytes per change against ~100 for a segment
object. `TimelineSegment` remains only as a test and fixture convenience.

## Client: the store

- **`ensure(drives, range)`** marks the tiles a consumer needs. Requests are
  planned once per frame across every consumer: missing tiles grouped by the set
  of drives that need them, split into runs of at most 8 tiles, visible tiles
  first and nearest to `now` first, at most 2 requests in flight. A tile already
  held or in flight is never requested again.
- **Commits** are batched per frame, so drives never pop in one at a time (#186);
  each response carries every drive for its tiles, so the timeline fills across
  time.
- **`useSeries(drives, window)`** is how a component reads: it registers its
  range, calls `ensure`, and returns each drive's `StateSeries` for the window.
- **Live updates** — SSE state changes fold into the live tile as today; each
  tick refetches live tiles in the visible ranges.
- **Eviction**: least recently used tiles go first once the store holds more
  than 2M changes; tiles inside a registered range are never evicted.

Progressive loading comes from this request plan, not from a streaming format:
each request is small (8 tiles × 20 drives × ≤720 changes at worst), so no single
parse stalls, and the band fills as requests land.

## Working numbers

Figures, not measurements; no capture is planned. The design targets the busy
rate and must stay usable at the worst case.

| Quantity | Figure | Why |
|---|---|---|
| Design rate | 200 drawn changes/drive/day | Busy; raw idle-mode flapping collapses before this |
| Worst case | 2,880/drive/day | A drawn change on every 30s poll |
| Changes per drive per tile | ~50 typical, 720 worst | 6h tiles |
| Per-tile cap | 5,000 | Never hit at polls of 5s or slower |
| Drives / pools | 20 / 4 | |
| Store budget | 2M changes (~18 MB as columns) | Holds a worst-case 30-day view at 20 drives |
| Benchmark | 30 days, 20 drives, design rate: stats, fold and bands for the view in <16 ms | One frame |

| 30 days, 20 drives | Changes | As segment objects | As columns |
|---|---|---|---|
| Design rate | 120k | ~12 MB | ~1 MB |
| Worst case | 1.7M | ~170 MB | ~15 MB |

## Constraints carried from closed issues

- **#61** — a window must know the state in force at its start: every tile
  carries its own `start`.
- **#139** — one request per batch, not per drive; a failing request costs only
  its own tiles.
- **#186** — no drive-by-drive pop-in, and `dataAsOf` moves only in the commit
  that moves the data. Live tails stay open-ended to `now`, so no hatch widens
  between ticks.

## Rejected

- **NDJSON streaming** (was #465). Its purpose — fill in as data arrives, no
  single large parse — is met by the request plan above with plain JSON, without
  a streaming server path or a line parser. Revisit only if a single tile run
  ever parses slowly.
- **`after=` incremental reads.** Re-reading the live tiles costs a few hundred
  rows a tick and has no same-second ordering edge cases.
- **`retained_from`.** Held tiles older than retention are still accurate
  history; the cross-check catches the one inconsistency retention can cause.
- **Tiling activity and coverage separately** (was #466). Activity is mutable at
  read time (above). Coverage is tiny and must match the states it clips, so it
  rides in the same response.
- **Continuing a truncated tile.** The cap is never hit at sane poll intervals;
  drawing the remainder as unknown is honest and bounded.
- **Summary levels.** Collapse plus columns put the worst case at ~15 MB.
