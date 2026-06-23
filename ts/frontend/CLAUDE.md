## Commands

```bash
bun run vitest run
bun run dev      # proxies /api to localhost:3000
bun run build    # → dist/
bun run test:e2e         # Playwright preview-gallery checks (real Chromium)
bun run test:e2e:update  # refresh visual baselines after an INTENDED UI change
```

## Testing

Two layers — keep them in their lanes:
- **vitest / happy-dom** — logic, props, state, pure functions, render assertions.
  Fast, runs anywhere; the default workhorse.
- **Playwright e2e (`e2e/`)** — what happy-dom can't: real layout
  (`offsetTop`/`offsetHeight`), `IntersectionObserver` virtualization, pointer
  drag, and pixels (visual baselines). Drives the `/preview` gallery. See
  `e2e/README.md`.

**When to run `test:e2e`:** any change touching the UI surface — components,
`/preview` cards, layout, interaction (drag/hover/scroll), styling. Run it as part
of verifying that work, alongside vitest/tsc/build. Skip it for non-UI work
(store-only logic, pure libs, backend, infra, docs) — vitest covers those.

**Visual baselines:** an intended look change makes `toHaveScreenshot` fail — that's
the regression check. Never silently `test:e2e:update` to make it pass; refresh
baselines as a deliberate, called-out step (so the diff is reviewable). Behavioral
failures (drag/hover/virtualization) are bugs — fix them, don't paper over them.
e2e needs Chromium + its libs (`libnss3 libnspr4 libasound2t64`); if it can't
launch, say so explicitly rather than imply it passed.

## Notes

- Shared TypeScript types live in `../shared/src/index.ts` (consumed by both web and frontend)
- Use the `frontend-design` skill (Skill tool) when building new UI — it changes how inline UI work is approached
- Use `ui-ux-designer` as a subagent for a dedicated review/critique pass on existing components
- To align a component with the Claude Design system, use the `/design-sync` skill (or the loop directly): add it to `src/preview/registry.tsx`, then `bun run scripts/design/screenshots.ts <card>` and compare `design/screenshots/<card>/{design,app}.png`. Full guide: `../../docs/DESIGN_WORKFLOW.md`
