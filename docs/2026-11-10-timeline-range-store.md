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

Estimates for 30 days at 20 drives (assumed rates, not measured — see the
#461):

| Rate | Rows | As objects | As columns |
|---|---|---|---|
| ~50 transitions/drive/day | 30k | ~8 MB | <0.5 MB |
| ~200/day (idle-mode flapping) | 120k | ~30 MB | ~1 MB |
| Every 30s poll (worst case) | 1.7M | ~400 MB | ~15 MB |

At these sizes raw rows at every zoom are affordable, so **no summary levels for
now**. If measured rates make the worst case real, a coarse level (time-in-state
per bucket) slots in as another series without changing the store.

## Transport: streamed NDJSON over `fetch`

One request per `ensure` batch, answered as newline-delimited JSON, one line per
tile carrying every drive's columns:

```
{"tile":1762732800,"series":{"states:12":{"t":[…],"s":[…]},"states:13":{…}}}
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

- **#61** — a window must know the state in force at its start. The carry-in
  becomes an explicit field per request (`state_at_from`), never a row mixed into
  a possibly truncated list.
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
