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
3. On the NAS, with the devtools service deployed, the **Samplers** page lists
   it. Run it, read the output, download it.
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
- **Bash is fine.** It is in the image, and `nsenter --target 1 --mount` is how
  you reach host binaries, exactly as `tools/replace-capture/capture.sh` does.
  Full shell: parse one command's output and feed the next if you need to.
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

Off by default, everywhere, and there is **no feature flag**. These scripts are
run by `spinwatch-devtools`, a separate binary in the probe image that the
probe's entrypoint never starts. It runs only as its own compose service:

```bash
docker compose -f docker-compose.yml -f docker-compose.devtools.yml up -d
```

With that service absent there is no socket, so core's `/api/samplers` 404s and
the UI omits the page and its nav entry. The gate is the service's existence —
not a variable, which is why nothing can turn this on by accident and why there
is no second gate to disagree with the first.

**Adding it puts a root-capable command runner on the box.** It is as privileged
as the probe while running. Deploy it while you are validating something and
take it away afterwards.

Why it is not simply part of the probe: the probe's `hostcmd/commands.go` is the
complete list of what that privileged container can execute, enforced by an
import boundary test. A script runner there would have kept the letter of the
rule and destroyed the property. See `src/devtools/CLAUDE.md`.
