## Commands

```bash
bun run vitest run
bun run dev        # proxies /api to localhost:3000
bun run typecheck  # tsc -b across app, node, tests and e2e
bun run build      # → dist/
bun run test:e2e   # Playwright preview-gallery checks (real Chromium)
```

`tsconfig.json` is solution-style (`files: []`), so **`tsc -p src/core/ui` checks
nothing and exits 0** no matter what is broken. Only `tsc -b` — what `typecheck`
and `build` run — checks the four real projects (`app`·`node`·`test`·`e2e`).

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

`responsive.pw.ts` is the exception to "e2e drives `/preview`": it walks the real
routes at 320/390/768 and asserts nothing scrolls sideways, plus the nav drawer's
`inert`/`aria-expanded`/Escape contract. It measures `.sw-content`, not just the
document — `.sw-main` is `overflow: hidden`, so a too-wide table is cropped rather
than growing the page, and a document-only check would pass over it.

**No visual baselines.** Pixel comparison was removed deliberately — the shot
targets round differently per Chromium build, and the app has moved away from the
design bundle they were captured from. See the note atop `e2e/preview-smoke.pw.ts`
before reinstating it. Behavioral failures (drag/hover/virtualization) are bugs —
fix them, don't paper over them. e2e needs Chromium + its libs (`libnss3 libnspr4
libasound2t64`); if it can't launch, say so explicitly rather than imply it passed.

**To see a UI change,** screenshot the running app with the `screenshot-app` skill
— that is now the only visual check, and the one attached to tickets/PRs.

## Notes

- Shared TypeScript types live in `../shared/src/index.ts` (consumed by both server and ui)
- `/preview` (dev only) shows the components the pages use, on fixtures. `src/preview/registry.tsx` lists the cards, `fixtures.ts`, `power.ts` and `timeline.tsx` hold the data, and `api.ts` installs fixtures before cards render. After sign-in the gallery runs in a separate document with an in-memory router. Keep its actions off the server and out of saved preferences. Give a new component a card, add a fixture for each new `api` call it makes, and delete the card with its component: a card must never be the only thing that uses a component.
- To align a component with the Claude Design system, use the loop in `docs/DESIGN_WORKFLOW.md`: add it to `src/preview/registry.tsx`, then `bun run scripts/design/screenshots.ts <card>` and compare `design/screenshots/<card>/{design,app}.png`. Full guide: `../../../docs/DESIGN_WORKFLOW.md`
- The detail route serves **two templates**. `/processes/:id` with a numeric id is a process — captured facts, KB verdict, its own recorded runs. With `<source>:<name>` it is a cause with no process behind it (ZFS maintenance, a txg flush, a journal daemon): no facts and no verdict to show, so it explains what the source is and lists what was observed. `components/identity/route.ts` owns both keys; the server serves them from `/api/identities/:id` and `/api/causes/:source/:name`. A ZFS label resolves to maintenance spans only when the probe actually watched some — otherwise it falls back to the attributions, so an older install still gets its wakes.
- Power, Processes and Events share one range picker: `hooks/useRangeParams.ts` keeps the range in the URL (`range`, or `from`/`to`), falls back to the preset last picked on that page in this browser, and `components/drives/RangeControls.tsx` draws it under the topbar. Power defaults to the last 24 h, the two lists to all time. View choices with no Settings entry are remembered with `hooks/useBrowserPref.ts`; a URL parameter always wins over them. Filters that hide rows are not remembered. Render the controls first in every branch of a page; moving them in the tree drops focus and closes an open date form.
- Two surfaces, two scales. The slide-in (`components/IdentityPanel.tsx`) shows **one event** — the run behind the bar that was clicked, or one row of a merged bar's tooltip — and the process page (`pages/ProcessDetail.tsx`, route `/processes/:id`) shows **everything collected** about the process behind it: recognition, lifetime totals, the events themselves and the re-attribution trail. Sections they share live in `components/identity/sections.tsx`; the page passes `heading={null}` where its card head already names the section. Everything that used to open the panel for cumulative data (an Events row, a Wake Causes row) now links to the page instead. The page's facts list the datasets the process touched (`IdentityDetail.datasets`, newest first); the panel shows only the clicked event's dataset. A row whose name covers several identities opens the panel's `group` kind, which links to `/processes/name/:name`.
- The panel is history state, not URL state: `src/hooks/useDetailHistory.ts` puts opening and closing it in a history entry via `location.state`, so Back/Forward and a phone's back gesture undo the last panel step, and Back from the process page restores the panel that linked to it. Nothing goes in the URL — a clicked event's figures come off a timeline bar that a fresh page load would not have, so a shareable link could not honour it. The panel's link to the page must **not** close the panel itself: closing rewinds the history the link is pushing onto, and the navigation is lost.
- Timeline power history (#460) is a **tile cache**, not a per-window fetch: `store/stateTiles.ts` holds 6h tiles from `GET /api/timeline/states` (#462) and asks only for missing tiles and live ones gone stale, visible first; `components/timeline/lib/stateSeries.ts` is the column form the asleep share, the pool fold and the bands read. Wake counts are the exception: they count recorded events (`GET /api/timeline/wakes`, `lib/wakes.ts`), as the Power page does, since bands cannot tell which spin-ups the poller recorded, and read “—” when the held events do not cover the window. A tile is final only when the answer that delivered it already counted it settled — one fetched while live keeps refreshing, or late rows would be lost. Never paint a guess: a tile not held, a null `start` and the rest of a truncated tile are unknown. Activity, platter I/O and markers still load per window.
- In Settings (#719), the URL hash selects a section, card or field (`/settings#system-patches`, `/settings#retention_days`). Sections stay mounted to preserve half-typed keys and one-time tokens. Settings edits across sections wait for Save. Enter in a number field focuses Save. The store keeps drafts across navigation. Credentials and one-off actions use their own buttons. `ChangesPanel` shows when the probe confirms tracing and log level changes. Define new numeric fields in `NUMBER_SETTINGS` and check their limits against the server's `OPERATOR_CONFIG_KEYS`.
- Change markers (#428): `pages/ChangeMarkers.tsx` (`/markers`, `/markers/:id`) lists markers, adds operator ones and shows the before/after for the one in the URL. **`components/changes/ChangeComparisonPanel.tsx` is the embeddable unit** — give it a `markerId` and it fetches and renders `ChangeComparisonView` (presentational, used by the preview gallery); #426's remedy card should embed the panel rather than re-derive figures. The timeline draws markers from the store's `changeMarkers` (loaded with the window, as enrichment like platter I/O) as `ChangeMarkerLines` in each pool panel's pan layer, merging markers a few pixels apart, each flag linking to `/markers/:id`. Sleep inspection drives link to their recent markers from `InspectionDisk.changes`
