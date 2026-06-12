# Design → code sync workflow

A repeatable loop for bringing Claude Design output into the app **one component
at a time**, with the design original and the rendered app screenshotted at the
same viewport so drift is visible side-by-side. Works in Claude Code on the web
(no display) and in local sessions (WSL / macOS).

## TL;DR

Drive it through the **`design-sync` skill** — invoke
**`/design-sync <share-link> [component|page]`** and it runs the pull, lists the
implementable cards, and either implements the component/page you name or proposes
a prioritized task list.

Under the hood it's a handful of scripts in `ts/frontend/scripts/design/`, run
from `ts/frontend`:

```bash
bun run scripts/design/pull.ts '<share-link>'    # fetch + extract the bundle
bun run scripts/design/candidates.ts             # list cards safe to implement
bun run scripts/design/link.ts <card|path>       # print link to echo for sign-off
task front:dev &                                 # serve the app (:5173)
bun run scripts/design/screenshots.ts <card>            # design.png + app.png for one card
bun run scripts/design/tokens.ts                 # token table vs src/index.css
```

Output lands in `design/screenshots/<card>/{design,app}.png` (gitignored). Open the two
PNGs side-by-side, edit the component / `src/index.css`, re-run the shot, repeat
until they match.

> There are deliberately **no `task design:*` commands** — the workflow is owned
> by the skill and its scripts, so there's a single source of truth.

## How design gets in

Claude Design **share links are a public, short-lived HTTP download** — no login,
no manual "download zip and move it." The link returns a gzipped tarball of the
whole design system, which `pull.ts` fetches (bun `fetch`) and extracts (system
`tar`) into `design/incoming/`:

- `_ds_manifest.json` — machine-readable: every preview card with its exact
  `viewport`, plus the full design-token table. The harness reads this directly.
- `preview/*.html` — one preview page per component (the **design** side).
- `colors_and_type.css`, `frontend/css/*.css` — tokens + component CSS.
- `ui_kits/spinwatch/*` — the app UI kit (screens + JSX components).

`pull.ts` also accepts a local `.tar.gz` path instead of a URL (useful offline).

> **Links expire.** If `pull.ts` (or `link.ts`) reports HTTP 404, regenerate a
> fresh share link in Claude Design and pull again. The extracted bundle in
> `design/incoming/` is the working copy for the session.

## The two sides of a shot

`screenshots.ts <card>` writes `design/screenshots/<card>/`:

- `design.png` — the bundle's `preview/<card>.html` rendered from `file://` at the
  manifest viewport.
- `app.png` — **component mode (default):** the app component rendered in isolation
  at the dev-only `/preview` route, clipped to the element tagged
  `data-shot="<card>"`. No backend needed.

Page-level modes (secondary, for layout sanity): `--mode fixtures` stubs `/api`
from `scripts/design/fixtures/<card>.json` (no backend); `--mode live` points at a
real dev server via `SW_APP_URL`.

## Adding a component to the loop

The `/preview` gallery is driven by `ts/frontend/src/preview/registry.tsx`. Add an
entry whose `key` matches the design card (e.g. `badges` ↔ `preview/badges.html`):

```tsx
{ key: 'table', label: 'Drive table', node: <DriveTable rows={SAMPLE} /> }
```

Then `bun run scripts/design/screenshots.ts table` captures both sides. The route is lazy
+ `import.meta.env.DEV`-guarded, so it never ships in production builds.

## Approval gate

Many bundle files are abandoned; the manifest self-flags them
(`"Archived — do not use"`) and `candidates.ts` excludes them. Before writing code
against a design file, run `bun run scripts/design/link.ts <card|path>` and confirm
the exact file with whoever owns the design.

## Browser / environment

The loop needs Chromium and renders the design previews from `file://`.

- **Cloud (Claude Code on the web):** the image bakes a browser at
  `PLAYWRIGHT_BROWSERS_PATH` (`/opt/pw-browsers`). `screenshots.ts` auto-detects it (newest
  build first) and is version-agnostic — whatever Chromium the env ships is used
  via `executablePath`, so the `playwright` npm version need not match the browser
  build. We **never** run `playwright install` here — its CDN
  (`cdn.playwright.dev`) is blocked by the network policy. The SessionStart hook
  only *reports* browser readiness; it installs nothing.
- **Local — WSL or macOS:** no baked browser, so install one once:
  ```bash
  cd ts/frontend
  bunx playwright install chromium                # macOS
  bunx playwright install --with-deps chromium    # WSL/Linux (system libs via apt; sudo)
  ```
  `screenshots.ts` then falls back to Playwright's installed Chromium automatically.
  Override the binary with `SW_CHROMIUM=/path/to/chrome`.
- Run Claude Code and these scripts **inside WSL**, not native Windows — they
  assume a Unix shell with `tar`. Dev server + screenshot browser both live in WSL
  and talk over `localhost`.
- **Fonts:** locally the preview pages load Google Fonts + Lucide from CDN fine. In
  cloud, if the design side shows fallback fonts the network policy is blocking
  those CDNs — note it; the loop still works. See `docs/HEADLESS_PREVIEW.md` for
  the older WSL/Windows-Chrome fallback.

## Files

- `ts/frontend/scripts/design/{manifest,pull,screenshots,tokens,candidates,link}.ts`
- `.claude/skills/design-sync/SKILL.md` (the `/design-sync` entry point)
- `ts/frontend/src/preview/registry.tsx`, `src/pages/Preview.tsx` (`/preview` route)
- `design/incoming/` (pulled bundle) and `design/screenshots/` (output) — both gitignored
