## What & why

<!-- 1-3 sentences. Skip the essay. -->

## Screenshots

<!-- UI changes: drag/drop or paste images here — GitHub hosts them. Never commit
     a screenshot to the repo; say in words what the shot shows, so the PR still
     reads correctly once the design has moved on. -->

## Checklist

- [ ] `gofmt -l src/probe/` is empty (or run `gofmt -w src/probe/`)
- [ ] `task fmt:check` passes (Biome — use the pinned binary, not `bunx biome`; see CLAUDE.md)
- [ ] `task lint` passes (go vet + ui eslint)
- [ ] `task build` passes (probe, hdddb, server, ui)
- [ ] `task test` passes (probe, hdddb, server, ui)
- [ ] UI changes validated in the running app (not just tests)

## Anything to watch out for?

<!-- Risky bits, follow-ups, things a reviewer should double check. "None" is fine. -->
