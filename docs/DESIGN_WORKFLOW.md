# Design → code sync workflow

A repeatable loop for bringing Claude Design output into the app **one component
at a time**, with the design original and the rendered app screenshotted at the
same viewport so drift is visible side-by-side. Works in Claude Code on the web
(no display) and locally.

## TL;DR

Fastest path: invoke **`/design-sync <share-link> [component|page]`** (the
`design-sync` skill) — it runs the pull, lists candidates, and either implements
the component/page you name or proposes a prioritized task list. The raw commands
behind it:

```bash
task design:pull URL='<claude-design-share-link>'   # fetch the bundle
task design:candidates                              # list cards safe to implement
task design:link -- <card|path>                     # print link to echo for sign-off
task front:dev &                                    # serve the app (:5173)
task design:shot -- badges                          # design.png + app.png for one card
task design:tokens                                  # token table vs src/index.css
```
Output lands in `design/shots/<card>/{design,app}.png` (gitignored). Open the two
PNGs side-by-side, edit the component / `src/index.css`, re-run `design:shot`,
repeat until they match.

## How design gets in

Claude Design **share links are a public, short-lived HTTP download** — no login,
no manual "download zip and move it." The link returns a gzipped tarball of the
whole design system, which `design:pull` extracts into `design/incoming/`:

- `_ds_manifest.json` — machine-readable: every preview card with its exact
  `viewport`, plus the full design-token table. The harness reads this directly.
- `preview/*.html` — one preview page per component (the **design** side).
- `colors_and_type.css`, `frontend/css/*.css` — tokens + component CSS.
- `ui_kits/spinwatch/*` — the app UI kit (screens + JSX components).

> **Links expire.** If `design:pull` or `design:link` 404s, regenerate a fresh
> share link in Claude Design and pull again. The extracted bundle in
> `design/incoming/` is the working copy for the session.

## The two sides of a shot

`task design:shot -- <card>` writes `design/shots/<card>/`:

- `design.png` — the bundle's `preview/<card>.html` rendered from `file://` at the
  manifest viewport.
- `app.png` — **component mode (default):** the app component rendered in isolation
  at the dev-only `/preview` route, clipped to the element tagged
  `data-shot="<card>"`. No backend needed.

Page-level modes (secondary, for layout sanity): `--mode fixtures` stubs `/api`
from `scripts/design/fixtures/<card>.json` (cloud-safe); `--mode live` points at a
real dev server via `SW_APP_URL`.

## Adding a component to the loop

The `/preview` gallery is driven by `ts/frontend/src/preview/registry.tsx`. Add an
entry whose `key` matches the design card (e.g. `badges` ↔ `preview/badges.html`):

```tsx
{ key: 'table', label: 'Drive table', node: <DriveTable rows={SAMPLE} /> }
```

Then `task design:shot -- table` captures both sides. The route is lazy +
`import.meta.env.DEV`-guarded, so it never ships in production builds.

## Approval gate

Many bundle files are abandoned; the manifest self-flags them
(`"Archived — do not use"`) and `design:candidates` excludes them. Before writing
code against a design file, run `task design:link -- <card|path>` and confirm the
exact file with whoever owns the design.

## Browser / environment

The loop needs Chromium. We **never** run `playwright install` — its CDN
(`cdn.playwright.dev`) is blocked by the cloud network policy. Instead:

- The cloud environment image **bakes a browser** at `PLAYWRIGHT_BROWSERS_PATH`
  (`/opt/pw-browsers`). `shot.ts` auto-detects it (newest build first) and is
  version-agnostic — whatever Chromium the env ships is used via `executablePath`,
  so the `playwright` npm version need not match the browser build. Override with
  `SW_CHROMIUM=/path/to/chrome`.
- The SessionStart hook only *reports* browser readiness; it installs nothing.
- **Locally:** `task design:browser` (`bunx playwright install chromium`) once, or
  set `SW_CHROMIUM` to your system Chrome.

For correct fonts in `design.png`, the network policy must allow Google Fonts +
Lucide CDNs (the preview pages load them); otherwise the design side renders with
fallback fonts. See `docs/HEADLESS_PREVIEW.md` for the WSL/Windows-Chrome fallback.

## Files

- `ts/frontend/scripts/design/{manifest,shot,tokens,candidates,link}.ts`
- `ts/frontend/Taskfile.design.yml` (root `task design:*`)
- `ts/frontend/src/preview/registry.tsx`, `src/pages/Preview.tsx` (`/preview` route)
- `design/incoming/` (pulled bundle) and `design/shots/` (output) — both gitignored
