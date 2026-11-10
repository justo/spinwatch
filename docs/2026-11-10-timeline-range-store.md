# Timeline range store: tiled, incremental, streamed history

Design for #460 (timeline data epic). The epic holds phase order and
progress; this page holds the reasoning.

## Problem

`loadTimelineWindow` (`src/core/ui/src/store/timelineSlice.ts`) refetches the
whole visible window — coverage, every pool's activity, every drive's states —
on every pan, zoom step and 30s tick, and replaces what the store holds. Two
consequences:

- **Correctness.** `GET /disks/:id/states` capped a window at its newest 200
  rows and still appended the carry-in anchor (#61). A window with more than 200
  transitions lost its older rows, and the anchor's state painted across them:
  the whole band flipped Standby↔Idle, and asleep % 100↔0, as the window was
  dragged. #459 removes the cap as a stopgap, which makes the payload unbounded
  and refetched every tick.
- **Cost.** Data that cannot change is downloaded again every 30s.

## What can change after it is written

Checked against every write to the tables involved:

| Data | Mutability | Consequence |
|---|---|---|
| `disk_states` | Append-only, rows stamped at the tick that saw them; pausing a pool appends an `UNMONITORED` row at now. Retention deletes from the old end. No `UPDATE` at runtime (only a boot migration). | Settled history is immutable. Only new rows past the last one held need fetching. |
| `daemon_sessions` / coverage | The open session's end advances with each heartbeat. | Re-read the live tail each tick. |
| `/activity` bars | Open IO sessions and maintenance spans extend; closed ones are fixed. | Re-read the live tail each tick. |
| Change markers | Operator markers can be added and deleted at any time; few rows. | Not tiled: fetched whole per load, as now. |
| Platter I/O | Bucketed server-side at a step chosen from the visible span; recent buckets pending. | Out of scope for the first pass (see below). |
| Anything | Import and reset replace the database wholesale. | A data epoch: a change discards everything held. |

## Model

**Series.** One per drive for states, one per pool for activity, one global for
coverage. Each declares how to fetch a range and how its live tail is refreshed.

**Tiles.** Time is cut into fixed tiles (6h, a constant, part of the cache key —
it never changes at runtime or with zoom). A tile is **settled** once it lies
entirely before the server's `settled_to` for that series, and **live** while it
touches the tail. Tiles give arbitrary coverage with trivial range arithmetic:
missing work is a set difference, in-flight dedupe is a key lookup, eviction is
per tile.

**What a tile holds** (per drive, for states):

- `start`: the state in force at the tile's first instant — the last row before
  it, however long ago. A tile in the middle of a long sleep has no rows and
  `start: STANDBY`, and draws as Standby throughout.
- `t` / `s`: the transitions inside the tile, oldest first.
- `known_to`: how far through the tile the rows are complete. The tile end for a
  settled tile; the server's newest data for the live tile; the last row returned
  for a capped read.

**Every tile carries its own `start`.** The alternative — one per contiguous run,
later tiles inheriting the previous tile's last state — breaks three things:
streaming sends in-view tiles newest first, so a tile would arrive before the one
it inherits from and could not paint; evicting a middle tile would orphan the
next; and "inherit from the left" is the bug that started this. The cost is one
time and one code per drive per tile (~25 KB for 30 days at 20 drives), and the
server gets it free while streaming consecutive tiles — only a request's first
tile needs the indexed lookup.

**Drawing rules** — these are what keep the flip from recurring:

1. A tile's `start` covers only that tile, up to its first row.
2. A state is drawn up to the next row or `known_to`, never past it. Beyond
   `known_to` is "not known yet", drawn as pending.
3. A capped read cuts the newest rows (oldest-first order), so what is held is
   complete from the tile start; `known_to` stops at the last row and the rest is
   fetched, never painted.
4. A missing tile draws as loading, never as its neighbour's state continued.
5. Neighbouring tiles cross-check: a tile's `start` must equal the previous
   tile's last state. A mismatch (an import mid-session, say) discards and
   refetches both rather than drawing either.

**`ensure(series, range)`** computes the missing tiles for the visible window
plus overscan, coalesces adjacent missing tiles into one request, and batches
all drives into it. A tile already in flight is not requested twice.

**`useSeries(keys, window)`** is how any component reads: it calls `ensure` and
returns the window's rows merged across tiles. Derived views (`buildSegments`,
the pool fold) run over that and are memoised per window.

**Live tail.** Each tick fetches only states newer than the newest row held
(`after=`), and re-reads the live tile of coverage and activity. SSE state
changes keep folding into the tail as they do now (`appendLiveSegment`).

**Invalidation.** Every timeline response carries `epoch` (bumped by import and
reset; a change discards the store), `retained_from` (tiles older than it are
dropped) and `settled_to`.

**Eviction.** LRU by tile under a budget; tiles intersecting the visible window
plus overscan are never evicted.

## Compact storage

A state row is kept as two columns, not an object: a `Float64Array` of times and
a `Uint8Array` of state codes. About 9 bytes per row against roughly 250 for an
object plus its built segment. Segments are derived per visible tile at draw time.

Estimates for 30 days at 20 drives. These are working figures, not
measurements, and no capture is planned: the design targets the busy rate and
must stay usable at the worst case.

| Rate | Rows | As objects | As columns |
|---|---|---|---|
| ~50 transitions/drive/day | 30k | ~8 MB | <0.5 MB |
| ~200/day (idle-mode flapping) | 120k | ~30 MB | ~1 MB |
| Every 30s poll (worst case) | 1.7M | ~400 MB | ~15 MB |

At these sizes raw rows at every zoom are affordable, so **no summary levels for
now**. If profiling on a real system shows otherwise, a coarse level
(time-in-state per bucket) slots in as another series without changing the store.

**Working numbers** for caps, budgets and tests:

| Quantity | Figure | Why |
|---|---|---|
| Design rate (states) | 200 transitions/drive/day | Busy, idle-mode flapping |
| Worst case (states) | 2,880/drive/day | A change on every 30s poll |
| Rows per drive per tile | ~50 typical, 720 worst | 6h tiles |
| Per-tile row cap | 5,000 | Never hit at 30s polls; still bounds a 5s poll interval |
| Activity bars | 2,000/pool/day | Busy pool with continuous attribution |
| Drives / pools | 20 / 4 | |
| Tile memory budget | 2M state rows (~18 MB) | Holds a worst-case 30-day view at 20 drives |
| Benchmark | 30 days, 20 drives, design rate: segments for the view in <16 ms | One frame |

## Transport: streamed NDJSON over `fetch`

One request per `ensure` batch, answered as newline-delimited JSON, one line per
tile carrying every drive's columns:

```
{"tile":1762732800,"series":{"states:12":{"start":[1762700000,3],"t":[…],"s":[…],"known_to":1762754400},"states:13":{…}}}
```

- Server streams from SQLite with `.iterate()` and writes each tile when it is
  complete; tiles in view first, newest first, then the overscan.
- Client reads `response.body` line by line, parses each line on its own, and
  commits to the store once per animation frame. A tile counts as held only when
  its line arrived whole, so an aborted stream leaves whole tiles and the next
  `ensure` fetches the rest.
- `fetch` over WebSockets/SSE: this is range request → progressive response.
  `fetch` keeps `AbortController` cancellation (the loader already aborts
  superseded loads), the session cookie, gzip and HTTP semantics, with no
  request IDs, reconnect or socket auth to build. SSE stays for live push.
- Binary frames (header + raw column bytes) would skip parsing entirely; the
  stream and per-tile handling are identical, so that is a parser swap later if
  profiling asks for it.

## Constraints carried from closed issues

- **#61** — a window must know the state in force at its start. Every tile
  carries its own `start` (see Model), never a row mixed into a possibly
  truncated list.
- **#139** — one request per batch, not per drive; a failing series costs only
  its own slice.
- **#186** — no drive-by-drive pop-in, superseded requests are aborted, and
  `dataAsOf` moves only in the commit that moves the data. Under tiles it is the
  oldest "fetched to" across the visible series' live tiles; streaming fills
  across time with all drives in each tile, never one drive at a time.

## Out of scope for the first pass

- Platter I/O keeps its current loader; its step follows the visible span, so it
  needs fixed step levels before it can be tiled.
- Server-side summary levels for states and activity (see Compact storage).
