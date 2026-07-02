// Fetches a Claude Design share link (or a local .tar.gz) and extracts its
// project/ subtree into design/incoming/. Cross-platform: downloads with bun's
// fetch and extracts with the system `tar` (present on Linux/WSL and macOS), so
// it has no shell-pipeline or GNU-only flag dependencies.
//
//   bun run scripts/design/pull.ts '<share-link>'
//   bun run scripts/design/pull.ts ./some-bundle.tar.gz   # local file (offline)
//
// Share links are short-lived; a 404 means the link expired — regenerate it.
import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  cpSync,
  existsSync,
  readdirSync,
  writeFileSync,
  readFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, isAbsolute, resolve } from 'node:path'
import { DESIGN_DIR } from './manifest.ts'

function fail(msg: string): never {
  console.error(`design:pull — ${msg}`)
  process.exit(1)
}

async function obtainTarball(src: string, tmp: string): Promise<string> {
  // Local file?
  const asPath = isAbsolute(src) ? src : resolve(process.cwd(), src)
  if (existsSync(asPath)) {
    console.log(`reading local bundle: ${asPath}`)
    return asPath
  }
  if (!/^https?:\/\//.test(src)) fail(`not a URL or existing file: ${src}`)

  console.log(`downloading: ${src}`)
  const res = await fetch(src).catch((e) => fail(`fetch failed: ${e}`))
  if (res.status === 404)
    fail(
      'HTTP 404 — the share link has expired. Regenerate it in Claude Design and pass the new link.',
    )
  if (!res.ok) fail(`HTTP ${res.status} fetching the share link`)
  const buf = Buffer.from(await res.arrayBuffer())
  const out = join(tmp, 'bundle.tar.gz')
  writeFileSync(out, buf)
  console.log(`  ${(buf.length / 1e6).toFixed(1)} MB`)
  return out
}

/** Find the bundle's project root inside the extracted tree (slug/project, or a
 *  dir directly containing _ds_manifest.json). */
function findProjectRoot(root: string): string | undefined {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
  for (const d of dirs)
    if (existsSync(join(root, d, 'project', '_ds_manifest.json'))) return join(root, d, 'project')
  for (const d of dirs) if (existsSync(join(root, d, '_ds_manifest.json'))) return join(root, d)
  if (existsSync(join(root, '_ds_manifest.json'))) return root
  return undefined
}

async function main() {
  const src = process.argv[2] ?? process.env.URL
  if (!src) fail("usage: pull.ts '<share-link|local.tar.gz>'")

  if (spawnSync('tar', ['--version']).error)
    fail('`tar` not found on PATH (needed to extract the bundle)')

  const tmp = mkdtempSync(join(tmpdir(), 'sw-design-'))
  try {
    const tgz = await obtainTarball(src, tmp)
    const ex = join(tmp, 'extract')
    mkdirSync(ex, { recursive: true })
    const r = spawnSync('tar', ['-xzf', tgz, '-C', ex], { stdio: 'inherit' })
    if (r.status !== 0) fail('tar extraction failed')

    const project = findProjectRoot(ex)
    if (!project) fail('could not find the design bundle (no _ds_manifest.json inside the archive)')

    rmSync(DESIGN_DIR, { recursive: true, force: true })
    mkdirSync(dirname(DESIGN_DIR), { recursive: true })
    cpSync(project, DESIGN_DIR, { recursive: true })
    if (/^https?:\/\//.test(src)) writeFileSync(join(DESIGN_DIR, '.source-url'), src)

    const n =
      JSON.parse(readFileSync(join(DESIGN_DIR, '_ds_manifest.json'), 'utf8')).cards?.length ?? 0
    console.log(`pulled → ${DESIGN_DIR} (${n} cards). Next: bun run scripts/design/candidates.ts`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

main()
