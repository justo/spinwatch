# Samplers — live validation against a real NAS

A **sampler** is a small read-only script that answers one question of the form
"we assumed X about a real system; is X true?" It runs on the NAS, prints raw
output, and that output is read by a person and turned into a test fixture.

This exists because the probe's contract with the host was, until #271, tested
entirely against output we invented. `test/hostsim` stubs every host binary with
text written by whoever wrote the parser, so an integration test could only ever
prove that a parser agrees with its own author.

## The loop

1. A change lands a claim about the real world it cannot check. The code carries
   `// UNVALIDATED(#N): …` and issue **#N** gets the `needs:live-validation`
   label. `.github/workflows/ci.yml` fails if either half is missing.
2. A sampler for #N goes in `pending/`. It ships in the probe image.
3. On the NAS, with `SPINWATCH_SAMPLERS=1` set on the probe, the **Samplers**
   page lists it. Run it, read the output, download it.
4. Hand the raw file to whoever is fixing the parser. It is **not** committed —
   see "Raw, not scrubbed" below.
5. The fixture derived from it goes in `src/probe/test/hostsim/testdata/`, the
   marker comes out, the issue closes, and the sampler is either **deleted** or
   moved to `kept/` with a one-line reason.

Nothing here runs on a schedule. A sampler is owed when a marker lands, or when
the box changes materially — a new drive, a TrueNAS upgrade.

## Writing one

```bash
#!/usr/bin/env bash
# SAMPLER: what this reads, in a few words
# ISSUE: 270
# WAKES-DRIVES: no
# WHY: one line — the assumption being tested
```

All four headers are required and parsing is strict: a typo fails discovery
loudly rather than dropping the sampler off the page, because a sampler that
silently vanishes is indistinguishable from one nobody wrote.

- **`WAKES-DRIVES` has no default.** `smartctl -x` and anything else that forces
  a full read spins an idle disk up, which on a disk-sleep monitor manufactures
  the very event the app exists to explain. `yes` makes the page confirm first.
- **Read-only, always.** A sampler that would change a setting is not a sampler;
  it is a manual procedure documented on its issue. This is what makes shipping
  them in the published image defensible rather than merely gated.
- **POSIX-ish bash.** `bash` is in the probe image; `nsenter --target 1 --mount`
  is how you reach host binaries, exactly as `tools/replace-capture/capture.sh`
  does it.
- **Print raw.** Do not reformat, sort or filter the output. Column layout is
  frequently the thing under test.

## Raw, not scrubbed

Sampler output contains real serials, pool names and hostnames, and that is
deliberate. A scrubber would rewrite `Serial Number: WD-…` into a placeholder of
a different width — and fixed-width column layout is exactly what these parsers
key on, so sanitising here could destroy the thing being tested and hand the
reader mangled evidence to validate against.

The consequence is that **raw sampler output is never committed.** It is
downloaded, read, and discarded. Sanitisation happens one step later, when a
fixture is derived from it, where a human can see which string is a serial and a
regex cannot. `.gitignore` covers the download path as a backstop.

This is the opposite of the user-facing diagnostic bundle (#154), which goes to
strangers in public issues and therefore *must* be tokenised. Same plumbing,
opposite requirement.

## Enabling

Off by default, everywhere. Set on the **probe** service:

```yaml
environment:
  SPINWATCH_SAMPLERS: "1"
```

Exactly `1`. With it unset the probe never registers `/samplers`, so there is no
route to reach, core's proxy 404s, and the UI omits both the page and its nav
entry. Turning it on is an app-config edit plus a restart — deliberately not a
toggle in Settings.
