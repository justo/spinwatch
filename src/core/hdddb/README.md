# Drive power data

`data/hdddb.upstream.yaml` supplies model patterns from smartmontools.
`data/hdddb.curated.yaml` supplies researched power data, local matching
corrections, and exact model matches for documented local families.
Both published specifications and observations on real drives can establish a
mapping. They use the same data model and are treated equally by SpinWatch.

Research focuses on 3.5-inch HDDs. SpinWatch's compiled HDDDB excludes 2.5-inch
HDDs, including those sold in 3.5-inch mounting frames. They use the generic
profile. Maintain `exclude_2_5_inch` in the curated file after upstream updates
by adding family names for all-2.5-inch families and model patterns for mixed
families. Keep the smartmontools import intact.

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
data model.

Overlays that share a `states` map or `notes` text reference the first copy with a
YAML anchor (`&name` / `*name`) rather than repeating it; edit the anchored copy to
change every overlay that uses it.

`notes` and a state's `note` are the research record and never reach the app. What
the app shows is an overlay's `tip` (one line, only for something a user would
otherwise get wrong) and a state's `label` (a few words, such as `heads parked`).

The build warns when a scoped overlay can never be selected — its `model_match`
misses the family pattern or an earlier rule shadows it.

For an unrecognized model in an existing upstream family, list each exact device
string under `additional_models`, keyed by the upstream family name. These are
case-insensitive literals, including spaces. Extend the applicable overlay and
variant only where the specification supports them. This keeps the family's
position and avoids adding another copy of its watts to the typical drive.
The build rejects duplicates, ambiguous families and strings already matched.
When upstream adds a model, remove the redundant string and check its profile.

When a documented family is missing or a model is captured by an earlier upstream pattern,
add a narrow `matches` entry with a `name` and anchored `match` in the curated
file. These entries precede upstream and receive overlays with the same scope
intersection and first-match rules. An unknown family name fails the build unless
the entry explicitly declares a local family with `local_family: true`. Use this
flag for a documented family absent from upstream. Keep vendor prefixes,
interface/security codes and packaging suffixes explicit, and use the upstream
sync to regenerate the imported file.

The generator and coverage report share this merge logic. Once an upstream sync
recognizes the model with correct precedence, remove the redundant local rule
and rerun the matching tests. Local data does not supply upstream SMART presets
or pretend to be a hardware capture; any upstream submission needs its own review.

After editing data, run `bun scripts/build.ts` and `bun test` here, then format
the generated output with the workspace's pinned Biome.

## Research records and coverage

The [research source record](../../../docs/2026-11-12-hdddb-research.md) preserves
manufacturer document revisions, exact-model boundaries and unresolved source
conflicts. Add evidence and reasoning to the PR for each change; useful findings
can also be retained in a dated research document. Runtime entries need no new
citation fields. Temporary downloads, extracts, logs and session snapshots stay
outside the repository.

Run the tally from this directory:

```sh
bun scripts/coverage.ts
bun scripts/coverage.ts --json > /tmp/hdddb-coverage.json
```

The command reads source YAML directly, needs no build or network, and writes
only to stdout. JSON includes individual model inputs, family totals and
diagnostics. Capture counts in a PR description when useful; do not maintain
another hand-edited progress document.

See the [schema proposal](../../../docs/2026-12-24-hdddb-schema.md) for the
next steps and the limits of the current format.

- An **individual model** is a distinct manufacturer model code with some real
  RPM, watts, command capability or physical-state data. Prefixes, part/firmware
  tails and documented Toshiba packaging aliases are deduplicated; sector-format,
  security and power-interface codes remain distinct.
- A **model group** is a reachable curated variant pattern with real data. Its
  model codes must survive family matching and overlay/variant precedence.
  A notes/source-tag-only variant is excluded unless its overlay establishes
  real capability or physical-state information.
- **Minimum-complete** requires physical RPM, known APM/EPC capability, normal
  IDLE and STANDBY watts, and own ACTIVE/IDLE/STANDBY/SLEEP mappings. Other real
  profiles are **partial**. This does not imply that every optional measurement,
  firmware behavior or current setting is known.
- **Family reach** counts distinct HDD family names with some researched
  models. It does not establish exhaustive model coverage, US availability, age
  or market share. There is no reliable denominator for all individual models.

Enumeration supports finite literals, alternatives, character ranges and optional
groups, plus explicitly recognized part-number tails. A representative tail must
still match the selected family/overlay intersection; it does not prove that every
firmware or part-number variation has been researched. Unsupported expressions
and shadowed profiles are reported and cause a nonzero exit so an incomplete
tally is visible. Unreachable candidates are reported and excluded. Model/group
counts are therefore a reproducible research estimate, not a product inventory.
