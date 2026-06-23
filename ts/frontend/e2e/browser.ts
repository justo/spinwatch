import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

// Resolve a Chromium binary WITHOUT relying on `playwright install` — the download
// CDN is blocked in our cloud image, which bakes a browser at
// PLAYWRIGHT_BROWSERS_PATH. Mirrors scripts/design/screenshots.ts, extended for the
// local ms-playwright cache (~/.cache/ms-playwright, `chrome-linux64` layout) used
// in WSL dev. Returns undefined to fall back to Playwright's own resolution.
export function resolveChromium(): string | undefined {
  if (process.env.SW_CHROMIUM && existsSync(process.env.SW_CHROMIUM)) return process.env.SW_CHROMIUM

  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers',
    join(homedir(), '.cache', 'ms-playwright'),
  ]
  for (const root of roots) {
    if (!existsSync(root)) continue
    const platformLink = join(root, 'chromium') // cloud platform symlink
    if (existsSync(platformLink)) return platformLink
    const builds = readdirSync(root)
      .filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    for (const d of builds) {
      for (const bin of [
        `${d}/chrome-linux64/chrome`, // ms-playwright cache (WSL/local)
        `${d}/chrome-linux/chrome`,
        `${d}/chrome-linux/headless_shell`,
      ]) {
        if (existsSync(join(root, bin))) return join(root, bin)
      }
    }
  }
  for (const sys of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (existsSync(sys)) return sys
  }
  return undefined
}
