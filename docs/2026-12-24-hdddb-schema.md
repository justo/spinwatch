# Changing drive profiles safely

Design for [#745](https://github.com/justo/spinwatch/issues/745). The pilot
moves 20 models in three families to `data/hdddb.v2.yaml`. The running app
still reads the same generated `DriveSpec` objects. The build keeps the global
estimator's samples separate from the rules that match device names.

## What went wrong

Each local family match can compile another copy of every wattage table for
that family. The global power estimate counts those copies. In a replay with
1,250 model strings, adding two matches to reach seven new parts shifted the
median idle draw from 4.83 to 4.87 W. Estimates changed for 953 unrelated
strings. Extending the two existing family expressions in place reached the
same parts with no change to the sample.

Another failure is harder to see. A narrow overlay can win the first match
and hide a broader overlay's state map and watts. A maintainer adding APM
timing should be able to change that fact alone.

## Authoring format

Keep the upstream import intact. Resolve an exact device string to one model.
Let each model reference independent records by stable IDs. Models can share
a state map while using different power tables. A second spelling of a model
only adds a route to the same record.

This example shows one HC310 model. The table covers both 2 TB and 4 TB
512n drives. The other models would reference the same table.

```yaml
schema_version: 2
models:
  hus726t2tala6l4:
    names: ["HGST HUS726T2TALA6L4"]
    family: "HGST Ultrastar HC310/320"
    rpm: 7200
    power_mgmt: both
    states: ultrastar-reduced-y
    watts: hc310-512n
    apm: hc310-sata
state_maps:
  ultrastar-reduced-y:
    IDLE_A: spinning
    IDLE_B: spinning
    IDLE_C: low_power
    STANDBY_Y: low_power
    STANDBY: sleep
    STANDBY_Z: sleep
    SLEEP: sleep
power_tables:
  hc310-512n:
    source: datasheet
    watts: {ACTIVE: 6.6, IDLE: 5.2, IDLE_A: 5.2, IDLE_B: 4.2,
            IDLE_C: 3.2, STANDBY_Y: 3.2, STANDBY: 0.6, STANDBY_Z: 0.6, SLEEP: 0.6}
apm_policies:
  hc310-sata:
    exclusive_with_epc: true
    bands:
      - {min: 1, max: 63, deepest: reduced_rpm, delay: {at_min_s: 600}}
      - {min: 64, max: 127, deepest: reduced_rpm, delay: {at_min_s: 600, step_s: 60}}
      - {min: 128, max: 191, deepest: heads_unloaded_full_rpm, delay: {at_min_s: 120, step_s: 5}}
      - {min: 192, max: 254, deepest: normal_idle}
```

Use literal names for exact parts. Preserve supported part-number tails as
explicit anchored patterns when migrating existing data. Keep upstream
family matching as the fallback for an unlisted model. Resolve existing
precedence exceptions explicitly and test the competing names. A family
label alone grants no model-specific facts. A missing reference leaves that
category unknown. Reject dangling references, multiple owners of a name,
unknown keys or versions, invalid states and non-finite or negative watts.
Preserve optional state notes and model notes through compilation. Keep
evidence and document revisions in the research record and PR per #410.

New tables contribute once to the global estimate. Migrated tables keep their
previous weight through `samples`. The family and RPM estimates still use
distinct wattage profiles. A future change could count each referenced power
table once per applicable estimation group.
Two distinct measurements can agree numerically. Comparing watts alone
cannot establish that two samples are the same. Keep the existing five-sample
threshold and report when a newly added table changes the estimate basis.
If only one model needs revised watts, give it a separate table. Editing a
shared record explicitly changes every model that references it.

APM ranges are inclusive, integral, disjoint and within 1–254. Disabled,
unreported and uncovered values stay distinct. A delay measures seconds from
the start of idle time, using `at_min_s + (level - min) × step_s` with a
default step of zero. Validate both endpoints. A missing delay means unknown
for a deeper state. Normal idle has no deeper transition.

For the [documented HC310, HC320 and HC530 parts](2026-12-25-ata-apm-research.md),
levels 1–127 allow an earlier head unload. Its delay defaults to 120 seconds
but can carry over from a previous level in the 128–191 range. Record only
the delay to reduced RPM. The manuals describe both delays as idle times,
so the schema treats them as starting together. No drive measurement has
verified that interpretation. Keep EPC timers and configured standby outside
this policy. Timing cannot turn an ordinary standby reading into Standby Y.

## Test the effect of each edit

| Edit | Expected change | Must stay stable |
| --- | --- | --- |
| Add a spelling | New name resolves to the intended profile | Existing names, sample counts and estimates |
| Correct a state map | Listed models and raw states can change tier | Other mappings, watts and previously logged wakes |
| Correct or add watts | Direct power figures and possibly peer estimates | Tier fingerprint, sleep and wake classification |
| Edit notes or APM policy | Display or diagnostic context | All tiers, power inputs and historical readings |

## Migration

1. Compile a candidate alongside the existing generator. Compare both on
   every enumerated input, including aliases before deduplication, unsupported
   neighbors, excluded 2.5-inch models and the generic fallback. Compare
   selected profiles, source labels, raw-state tiers, watts and estimate bases.
2. Convert one family at a time. Give each model one authoritative definition.
   Fail the build on unexpected differences or unreachable records. Keep the
   current ordered match and tier representation for the #512 fingerprint
   during format-only conversions. Reordering equivalent regexes can trigger a
   history scan even when the sampled results agree.
3. Review changes to estimator weighting separately. Show before and after
   counts, medians and affected models before switching the estimator to table
   IDs. An alias-only edit must leave those results unchanged.
4. Keep the generated API and SQLite schema stable. A genuine mapping change
   uses the existing boot/import tier rebuild. It leaves prior wake events
   intact. Reverting the source and regenerating restores the previous rules.
   No RPM inference or automatic drive configuration belongs in the migration.
