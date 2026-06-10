// Generic-name enricher (#68).
//
// A bare comm like `python`, `sh`, or a kernel-truncated 15-char name tells the
// user nothing. When we have a richer signal — the command line (script/module)
// or the parent process — prefer that as the identity. Specific names
// (`smbd`, `jellyfin`) pass through untouched.

import type { Enricher } from './index'
import type { Identity, EnrichedEvent } from '../pipeline'

// Process names that are too generic to attribute a wake to on their own.
const GENERIC = new Set([
  'python', 'python3', 'sh', 'bash', 'node', 'perl', 'ruby', 'sudo', 'env',
])

// comm is truncated by the kernel to 15 chars (TASK_COMM_LEN-1); a name at that
// exact length probably lost information.
const COMM_MAX = 15

function isGeneric(name: string): boolean {
  return name === '' || GENERIC.has(name) || name.length >= COMM_MAX
}

// scriptName pulls a meaningful token out of a command line: the first argument
// that looks like a script/module rather than the interpreter or a flag.
function scriptName(commandLine: string): string | null {
  const parts = commandLine.split(/\s+/).filter(Boolean)
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]!
    if (p.startsWith('-')) {
      // `-m module` → take the module name.
      if (p === '-m' && parts[i + 1]) return basename(parts[i + 1]!)
      continue
    }
    return basename(p)
  }
  return null
}

function basename(p: string): string {
  const slash = p.lastIndexOf('/')
  return slash >= 0 ? p.slice(slash + 1) : p
}

export const genericNameEnricher: Enricher = {
  name: 'generic_name',
  apply(event: EnrichedEvent): Identity | null {
    if (!isGeneric(event.process)) return null

    const fromScript = scriptName(event.commandLine)
    if (fromScript) {
      return { ...event.identity, process: fromScript }
    }
    if (event.parentProcess && !isGeneric(event.parentProcess)) {
      return { ...event.identity, process: event.parentProcess }
    }
    return null
  },
}
