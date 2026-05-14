# Build-Time Drive Spec Database

## Goal

Replace the hand-maintained `web/src/specs.ts` spec list with an **owned copy of the smartctl drive database**, seeded from a specific version of `drivedb.h` and extended with SpinWatch's power management (PM) annotations.

The key constraints:
- This is **our database** — checked in, owned, and extended by us. The smartctl DB is the upstream seed, not a runtime dependency.
- A sync script can be run occasionally to diff the upstream against whatever version we last seeded from and surface new/changed entries for integration.

---

## Background: what `specs.ts` does today

`web/src/specs.ts` is a hand-written TypeScript file that:

1. Defines `DriveSpec` — a drive family record containing:
   - `id` / `name` — stable identifier and display name
   - `modelPattern` — regex matched against the `model_name` field from `smartctl -j -i`
   - `powerManagement` — `'apm' | 'epc' | 'both' | 'unknown'`
   - `stateMap` — maps raw smartctl `power_mode.name` strings → `Tier` (`'spinning' | 'low_power' | 'sleep'`)
   - `warnings[]` — human-readable caveats shown in the UI
2. Exports `matchSpec(model)` — first-match lookup, falls back to `generic`
3. Exports `resolveTier(rawState, spec)` — maps raw state → display tier

The `spec_id` is written to the `disks` table at registration time (`loop.ts` → `registerDisk`). This is the join key between a physical drive row and its spec metadata.

Current hand-maintained entries: `seagate-exos`, `seagate-ironwolf`, `hgst-deskstar-nas`, `wd-red-pro`, `wd-gold`, `generic`.

---

## The problem with the current approach

- Model patterns are written by hand and will drift as new drives ship.
- The smartctl project already maintains a comprehensive, versioned drive database (`drivedb.h`) covering thousands of models with manufacturer-provided data.
- PM type (APM vs EPC) and firmware quirks are buried in that database — we're duplicating a subset of it manually with no upstream sync path.

---

## Proposed approach

### Mental model: vendor + extend

```
smartctl drivedb.h  ──(seed / sync)──►  our db  ──(extend)──►  SpinWatch specs
     upstream                          owned copy              with PM annotations
```

The smartctl DB is used **once to seed** our database, and then **periodically to surface upstream changes**. Our copy is the authoritative source; we decide what to adopt from upstream and add our own annotations on top.

### Our database format

A structured data file checked into the repo — likely `web/src/drivedb.yaml` (or JSON). Each entry carries:

- `id` — stable SpinWatch identifier (never changes, even if upstream renames the entry)
- `name` — display name
- `modelPattern` — regex from `drivedb.h`, possibly overridden by us
- `firmwarePattern` — optional, from `drivedb.h`
- `powerManagement` — `'apm' | 'epc' | 'both' | 'unknown'` (SpinWatch annotation, not in upstream)
- `stateMap` — tier mapping overrides where the drive needs non-default behavior (SpinWatch annotation)
- `warnings[]` — human-readable caveats (SpinWatch annotation)
- `upstreamRef` — the drivedb.h entry name/comment we seeded from, for sync tracking

`web/src/specs.ts` is either generated from this file at build time (one `bun run gen:specs` step) or replaced with a loader that reads it directly. Either way, the exported API (`matchSpec`, `resolveTier`, `DriveSpec`) stays the same so no callers change.

### Seeding (one-time)

A script (`scripts/seed-drivedb.ts`) that:

1. Fetches `drivedb.h` from a pinned smartctl release (e.g. `RELEASE_7_5`), saves it to `scripts/drivedb-upstream.h`.
2. Parses it into structured records (model regex, firmware regex, comment).
3. For each entry not already in our DB: adds it with `powerManagement: 'unknown'` and empty annotations, flagged as needing review.
4. Records the upstream version in `scripts/drivedb.lock` (commit SHA + tag).

### Syncing (periodic)

A script (`scripts/sync-drivedb.ts`) that:

1. Fetches a newer `drivedb.h` version.
2. Diffs it against the version recorded in `drivedb.lock`.
3. Outputs a report of:
   - **New entries** in upstream not present in our DB (candidates to add)
   - **Changed entries** in upstream where we have an existing record (review for model pattern drift)
   - **Removed entries** in upstream (informational — we keep ours unless we decide to drop)
4. Does **not** auto-apply changes — the diff is a human review surface. After review, you update our DB manually and bump `drivedb.lock`.

### Open questions

- **DB format**: YAML is human-friendly for editing annotations; JSON is easier to parse in scripts. A YAML source compiled to JSON at build time is a reasonable middle ground.
- **Parser**: `drivedb.h` uses a macro-based C format with non-trivial string quoting. The smartmontools repo has a Perl update script and there are third-party parsers — worth evaluating before writing one from scratch.
- **Auto-classification**: the drivedb comment field often contains "EPC" or "APM" in plain text. The seeder could heuristically pre-fill `powerManagement` for obvious cases, reducing manual annotation work.
- **`spec_id` stability**: IDs must never change once written to `disks` rows. The `id` field in our DB owns this — upstream renames or splits don't affect it.

---

## Files affected / to be created

| File | Change |
|---|---|
| `web/src/specs.ts` | Replace hand-written entries with loader/re-export from our DB |
| `web/src/drivedb.yaml` | New — our owned drive database (seeded from smartctl, extended by us) |
| `scripts/seed-drivedb.ts` | New — one-time seed from a `drivedb.h` version |
| `scripts/sync-drivedb.ts` | New — periodic diff/report against a newer upstream version |
| `scripts/drivedb-upstream.h` | New — local copy of the upstream version we last seeded/synced from |
| `scripts/drivedb.lock` | New — pinned upstream commit SHA + tag |
| `package.json` | Add `db:seed` and `db:sync` script targets |
