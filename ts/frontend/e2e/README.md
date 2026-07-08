# e2e — browser-driven preview checks

Playwright tests that drive the dev server's `/preview` component gallery in a real
Chromium. They cover what the vitest/happy-dom suite **can't**: real layout
(`offsetTop`/`offsetHeight`), `IntersectionObserver` virtualization, pointer drag
with capture, compositor CSS-var transforms, and pixels (visual baselines). This is
a complement to vitest, not a replacement — keep logic/props/render tests in vitest.

## Run

```bash
bun run test:e2e          # run all checks (auto-starts `bun run dev`)
bun run test:e2e:update   # regenerate visual baselines after an intended UI change
```

`playwright.config.ts` starts the dev server itself (`webServer`) and reuses one if
already running locally.

## How it works

- **No `playwright install`.** `e2e/browser.ts` resolves a baked/cached Chromium
  (cloud `PLAYWRIGHT_BROWSERS_PATH`, or the local `~/.cache/ms-playwright` cache),
  mirroring `scripts/design/screenshots.ts`. Set `SW_CHROMIUM=/path/to/chrome` to
  override. WSL needs the Chromium system libs once:
  `sudo apt-get install -y libnss3 libnspr4 libasound2t64`.
- **Auth/back end.** `/preview` is behind the auth gate; `e2e/fixtures.ts` stubs
  `/api/auth/status` as "auth disabled" and short-circuits `/api/*`, so no backend is
  needed. (See the `wsl-headless-preview` skill for the ad-hoc version of this.)
- **Adding a component.** Add its `/preview` registry card (you already do this for
  the design loop). `preview-smoke.pw.ts` will pick it up automatically — mounts it,
  asserts no app console errors, and snapshots a visual baseline. Add a dedicated
  `*.pw.ts` only when a component has real interaction worth asserting (see
  `timeline-sync.pw.ts`).

## Baselines

Committed under `e2e/__screenshots__/<platform>/`. They're **Linux-generated** (CI +
WSL dev are both linux). On another OS they'll differ — regenerate with
`test:e2e:update` if you develop on macOS/Windows-native. `test-results/` and
`playwright-report/` are gitignored.
