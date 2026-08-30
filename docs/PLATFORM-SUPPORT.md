# Supported TrueNAS releases

The policy that scopes every ticket under [#224](https://github.com/justo/spinwatch/issues/224).
Read this before designing anything that talks to `middlewared`, reads a host
binary, or writes a knowledge-base signature.

## The window

**SpinWatch supports the current TrueNAS stable train and the one before it.**

| | Role |
|---|---|
| **25.10** | Target — current stable, what we build and test against |
| **25.04** | N-1 — supported |
| **26.0** | Next stable — designed in from the start |

When 26.0 goes stable it becomes the target, 25.10 becomes N-1, and 25.04 drops
off. SpinWatch is TrueNAS-only: relying on TrueNAS APIs, TrueNAS-shipped host
binaries and TrueNAS layout is in scope and needs no portability hedge.

**Where supporting N-1 causes a real complication, we drop it** rather than
contorting the design — but that is a deliberate, case-by-case decision with the
complication named on the ticket, not a default. If a case is genuinely
load-bearing and cannot be dropped, a separate release train is the escape hatch
of last resort.

**In the catalog, the floor is `annotations.min_scale_version: 25.04`** in the app's
`app.yaml` — decided, and applied when #44 submits one. No `max_scale_version`: it
would lock users out of the next stable on the day it ships. The annotation is
per app version, so the release that drops a train is the release that raises the
floor. It gates install only, not upgrade or version selection, so it complements
first-run legibility rather than replacing it. Nothing to set today — SpinWatch
installs as a Custom App, which carries no catalog metadata.

**26.0 is designed in from the start**, not retrofitted. It is the next stable
and already differs in ways that change designs, so building 25.10-only and
adapting later is the expensive path.

## What differs across the window

| | 25.04 (N-1) | 25.10 (target) | 26.0 (next) |
|---|---|---|---|
| JSON-RPC `/api/current` | ✅ | ✅ | ✅ |
| Unix socket root auth | ✅ | ✅ | ✅ (refactored, same semantics) |
| `zfs.resource.query` | ❌ **new in 25.10** | ✅ | ✅ |
| Loopback TCP site `:6000` | ✅ | ✅ | ❌ **removed** |
| `virt.*` | ✅ | ✅ | ❌ renamed `container.*` |
| `zpool.query` / `zpool.scrub` | ❌ | ❌ | ✅ new |
| `disk.query` events | ❌ | ❌ | ✅ new |
| `smartd` ships | ❌ (dropped in 25.04) | ❌ | ❌ |

Derived from `docs/2026-08-28-truenas-platform-integration-research.md`, which
carries the pinned source citations for each row.

Two consequences worth pulling out:

- **`zfs.resource.query` is 25.10+.** [#234](https://github.com/justo/spinwatch/issues/234)
  replaces `zfs mount -j` with it, so N-1 support means keeping `zfs mount -j` as
  the 25.04 path — or that swap is exactly the kind of real complication that
  justifies dropping 25.04 early. **That decision belongs on #234**, stated
  explicitly there; it is the first place this policy bites.
- **Never build on `127.0.0.1:6000`.** It works on both current trains and is
  gone in 26.0. The Unix socket and the nginx-fronted `wss://` endpoint are the
  only paths that span all three — and of those, only the network path is
  available to a catalog app.

## Implementation rule: probe for what exists

**Never branch on a release string.** The probe does not know the release, and
version sniffing would be the wrong mechanism even if it did — the same rule the
knowledge base already states for signature matching.

Concretely, one of:

- call the method and handle "method not found" as absence, or
- read `core.get_methods` once at connect and record the capability set.

The recorded capability set is what the rest of the code branches on, and it is
**surfaced on the probe's `/info` and `/diagnostics`** so an operator can see
which platform features are live on their system. That contract belongs to
[#230](https://github.com/justo/spinwatch/issues/230), which owns the transport.

The one place a version floor is still legitimate is a *host binary* whose
absence is silent rather than loud: preflight demands OpenZFS ≥ 2.3.0 because
below it `zfs mount -j` returns nothing instead of failing. That floor exists for
the failure mode, not for the release — and it retires with `zfs mount -j`
itself (#234). See *Minimum supported host versions* in `docs/REQUIREMENTS.md`.

## Knowledge base lifecycle

`src/core/server/src/poller/attribution/knowledge/AGENTS.md` §5 says signatures
**accumulate** rather than being replaced, because users sit on more than one
train. Under this policy that stays true but is now **bounded**: two trains, not
all of history.

So the rule gains a retirement step — when a train leaves the window, delete its
signatures. The middlewared 25.x `asyncio_loop` shapes retire when 25.04 does,
and not before. Retirement is a deletion of matching capability, so it is gated
on the train actually being out of support, never on "we think nobody runs it".

Removing a signature moves `signatureFingerprint` and triggers an attribution
backfill on upgrade, exactly as adding one does. That is intended; it means
retirement is a normal release-time change, not something to slip in unnoticed.

## Per-release re-verification

Re-verification is routine, not a one-off. AGENTS.md §5 is the procedure; this is
who runs it and when.

- **Trigger:** a new `TS-` tag for a train in the window appears on
  `truenas/middleware` (`git ls-remote --tags`), or a new stable train ships —
  which additionally moves the window and makes a retirement pass due.
- **Owner:** the maintainer cutting the next SpinWatch release. It is a release
  gate, not background work.
- **Tracked as:** an issue per tag, so the outcome is visible and the pass is
  either done or open. Nothing about the state of re-verification is recorded in
  a document.

A pass covers: re-read every source path cited by an entry whose `verifiedIn`
predates the tag; add signatures where a shape changed; delete signatures for any
train that just left the window; re-check the capability table above; and run
`bun test src/poller/attribution/`.
