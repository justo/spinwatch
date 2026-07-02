// Shared helpers for the design-sync scripts. Reads the design bundle that
// pull.ts extracts into design/incoming/, including the canvas's own
// machine-readable manifest (_ds_manifest.json) which carries every preview
// card's path + viewport, and the full design-token table.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// Scripts run with cwd = ts/frontend (Taskfile `dir:`). The extracted bundle
// lives at <repo>/design/incoming. Override with SW_DESIGN_DIR if needed.
export const DESIGN_DIR =
  process.env.SW_DESIGN_DIR ?? resolve(process.cwd(), '../../design/incoming')

export const SCREENSHOTS_DIR =
  process.env.SW_SCREENSHOTS_DIR ?? resolve(process.cwd(), '../../design/screenshots')

export interface Card {
  /** stable lookup key, e.g. "badges", "card", "colors-state" */
  key: string
  /** path within the bundle, e.g. "preview/badges.html" */
  path: string
  name: string
  group: string
  subtitle: string
  archived: boolean
  viewport: { width: number; height: number } | null
}

export interface Token {
  name: string
  value: string
  kind: string
  definedIn: string
}

interface RawCard {
  path: string
  name: string
  group?: string
  subtitle?: string
  viewport?: string
}

/** preview/badges.html -> "badges"; "SpinWatch Home.html" -> "spinwatch-home" */
export function cardKey(path: string): string {
  const base = path.split('/').pop() ?? path
  return base
    .replace(/\.[^.]+$/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function parseViewport(v?: string): Card['viewport'] {
  if (!v) return null
  const m = /^(\d+)\s*x\s*(\d+)$/i.exec(v.trim())
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null
}

function isArchived(subtitle: string): boolean {
  return /archived|do not use/i.test(subtitle)
}

export function readManifest(): { namespace: string; cards: Card[]; tokens: Token[] } {
  const raw = JSON.parse(readFileSync(resolve(DESIGN_DIR, '_ds_manifest.json'), 'utf8'))
  const cards: Card[] = (raw.cards as RawCard[]).map((c) => ({
    key: cardKey(c.path),
    path: c.path,
    name: c.name,
    group: c.group ?? '',
    subtitle: c.subtitle ?? '',
    archived: isArchived(c.subtitle ?? ''),
    viewport: parseViewport(c.viewport),
  }))
  return { namespace: raw.namespace ?? '', cards, tokens: (raw.tokens as Token[]) ?? [] }
}

/** Active (non-archived) cards only. */
export function activeCards(): Card[] {
  return readManifest().cards.filter((c) => !c.archived)
}

export function findCard(key: string): Card | undefined {
  const cards = readManifest().cards
  return cards.find((c) => c.key === key) ?? cards.find((c) => c.key === cardKey(key))
}
