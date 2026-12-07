# e2e — browser-driven preview checks

Playwright tests that drive the dev server's `/preview` component gallery in a real
Chromium. They cover what the vitest/happy-dom suite **can't**: real layout
(`offsetTop`/`offsetHeight`), `IntersectionObserver` virtualization, pointer drag
with capture, and compositor CSS-var transforms. This is a complement to vitest,
not a replacement — keep logic/props/render tests in vitest.

## Run

```bash
bun run test:e2e          # run all checks (auto-starts `bun run dev`)
```

`playwright.config.ts` starts the dev server itself (`webServer`) and reuses one if
already running locally. CI runs it as the `core (e2e)` job (`task ui:e2e`), after
`playwright install chromium`; a failing or flaky spec fails the release.

## How it works

- **No `playwright install` locally.** `e2e/browser.ts` resolves a baked/cached Chromium
  (cloud `PLAYWRIGHT_BROWSERS_PATH`, or the `~/.cache/ms-playwright` cache, which is
  where CI's `playwright install chromium` puts it),
  mirroring `scripts/design/screenshots.ts`. Set `SW_CHROMIUM=/path/to/chrome` to
  override. WSL needs the Chromium system libs once:
  `sudo apt-get install -y libnss3 libnspr4 libasound2t64`.
- **Auth/back end.** `/preview` is behind the auth gate; `e2e/fixtures.ts` stubs
  `/api/auth/status` as "auth disabled" and short-circuits `/api/*`, so no backend is
  needed. (See the `wsl-headless-preview` skill for the ad-hoc version of this.)
- **Adding a component.** Add its `/preview` registry card (you already do this for
  the design loop). `preview-smoke.pw.ts` will pick it up automatically — mounts it
  and asserts no app console errors. Add a dedicated `*.pw.ts` only when a component
  has real interaction worth asserting (see `timeline-sync.pw.ts`).

## No visual baselines

There is deliberately **no pixel comparison** here. It was removed rather than
maintained: the shot targets are shrink-to-fit boxes whose fractional widths round
differently per Chromium build (the badges card failed 387-vs-386 with nothing
changed), and the app has moved away from the design bundle the baselines were
captured from — so they asserted fidelity to a look no longer being targeted. The
full reasoning, and what to fix first if pixel comparison is ever reinstated, is at
the top of `preview-smoke.pw.ts`.

To *see* a UI change, screenshot the running app instead — the `screenshot-app`
skill boots web + frontend against a seeded demo DB and shoots real routes.
`test-results/` and `playwright-report/` are gitignored.
