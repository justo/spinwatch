## What & why

<!-- 1-3 sentences. Skip the essay. -->

## Screenshots

<!-- UI changes: drag/drop images here, or paste from clipboard. -->

## Checklist

- [ ] `gofmt -l probe/` is empty (or run `gofmt -w probe/`)
- [ ] `task fmt:check` passes (Biome — use the pinned binary, not `bunx biome`; see CLAUDE.md)
- [ ] `task lint` passes (go vet + frontend eslint)
- [ ] `task build` passes (probe, hdddb, web, frontend)
- [ ] `task test` passes (probe, hdddb, web, frontend)
- [ ] UI changes validated in the running app (not just tests)

## Anything to watch out for?

<!-- Risky bits, follow-ups, things a reviewer should double check. "None" is fine. -->
