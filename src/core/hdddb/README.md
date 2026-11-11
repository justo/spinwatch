# Drive power data

`data/hdddb.upstream.yaml` supplies model patterns from smartmontools.
`data/hdddb.curated.yaml` supplies power data researched for those families.
Both published specifications and observations on real drives can establish a
mapping. They use the same data model and are treated equally by SpinWatch.

Document the supporting specification or capture, its scope, and the reasoning
in the pull request. Corrections follow the same process; git history preserves
the evidence without citation or confirmation fields in each database entry.
Do not generalise a single model's observation to a family without evidence.

Keep wattage and RPM scoped to the model numbers covered by the source, using
anchored variant patterns. Preserve the source's distinction between idle,
read/write workload, and EPC sub-states. An omitted feature is unknown, not
unsupported; a published timer value does not establish that its timer is enabled.
Document conflicts or missing specifications rather than borrowing values from
a similar capacity, branding, or enclosure label.

A state omitted from an entry inherits the generic ATA defaults. These are
estimates, unverified for that model, and the drive details panel labels them
accordingly. Unknown power bytes never receive a power level.

For a specification covering only part of an upstream family, use `model_match`
to scope the overlay. The build intersects that scope with the upstream pattern
and retains a family stub for other models. Put narrower overlays first; the
first matching overlay wins for a model. This does not add fields to the runtime
data model or replace upstream family matching.

After editing data, run `bun scripts/build.ts` and `bun test` here, then format
the generated output with the workspace's pinned Biome.
