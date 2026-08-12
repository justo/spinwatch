## Commands

```bash
bun run vitest run
bun run dev      # proxies /api to localhost:3000
bun run build    # → dist/
bun run test:e2e         # Playwright preview-gallery checks (real Chromium)
```

## Testing

Two layers — keep them in their lanes:
- **vitest / happy-dom** — logic, props, state, pure functions, render assertions.
  Fast, runs anywhere; the default workhorse.
- **Playwright e2e (`e2e/`)** — what happy-dom can't: real layout
  (`offsetTop`/`offsetHeight`), `IntersectionObserver` virtualization and pointer
  drag. Drives the `/preview` gallery. See `e2e/README.md`.

**When to run `test:e2e`:** any change touching the UI surface — components,
`/preview` cards, layout, interaction (drag/hover/scroll), styling. Run it as part
of verifying that work, alongside vitest/tsc/build. Skip it for non-UI work
(store-only logic, pure libs, backend, infra, docs) — vitest covers those.

**No visual baselines.** Pixel comparison was removed deliberately — the shot
targets round differently per Chromium build, and the app has moved away from the
design bundle they were captured from. See the note atop `e2e/preview-smoke.pw.ts`
before reinstating it. Behavioral failures (drag/hover/virtualization) are bugs —
fix them, don't paper over them. e2e needs Chromium + its libs (`libnss3 libnspr4
libasound2t64`); if it can't launch, say so explicitly rather than imply it passed.

**To see a UI change,** screenshot the running app with the `screenshot-app` skill
— that is now the only visual check, and the one attached to tickets/PRs.

## Notes

- Shared TypeScript types live in `../shared/src/index.ts` (consumed by both web and frontend)
- Use the `frontend-design` skill (Skill tool) when building new UI — it changes how inline UI work is approached
- Use `ui-ux-designer` as a subagent for a dedicated review/critique pass on existing components
- To align a component with the Claude Design system, use the `/design-sync` skill (or the loop directly): add it to `src/preview/registry.tsx`, then `bun run scripts/design/screenshots.ts <card>` and compare `design/screenshots/<card>/{design,app}.png`. Full guide: `../../docs/DESIGN_WORKFLOW.md`
