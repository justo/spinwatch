## Commands

```bash
bun run vitest run
bun run dev      # proxies /api to localhost:3000
bun run build    # → dist/
```

## Notes

- Shared TypeScript types live in `../shared/src/index.ts` (consumed by both web and frontend)
- Use the `frontend-design` skill (Skill tool) when building new UI — it changes how inline UI work is approached
- Use `ui-ux-designer` as a subagent for a dedicated review/critique pass on existing components
- To align a component with the Claude Design system, use the `/design-sync` skill (or the loop directly): add it to `src/preview/registry.tsx`, then `bun run scripts/design/screenshots.ts <card>` and compare `design/screenshots/<card>/{design,app}.png`. Full guide: `../../docs/DESIGN_WORKFLOW.md`
