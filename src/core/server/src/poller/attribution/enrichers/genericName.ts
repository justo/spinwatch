// Generic-name enricher (#68, #207).
//
// A bare comm like `python`, `sh`, or a kernel-truncated 15-char name tells the
// user nothing. When we have a richer signal we prefer that as the identity.
// Specific names (`smbd`, `jellyfin`) pass through untouched.
//
// The two uninformative cases are *not* the same and must not share a recovery
// path:
//
//   interpreter — `python`, `sh`, `node`. argv[0] is the interpreter and the
//     real identity is the script or module it was handed, so we scan argv[1+].
//
//   truncated   — a comm sitting at the kernel's 15-char limit. The real name is
//     the executable's own, just clipped; argv[1+] holds arguments, not an
//     identity. Scanning it is how `Nimbus Vault Daemon` used to surface as
//     `Vault`. Instead we recover from argv[0] and *verify* the result: comm is
//     a prefix of the true name by construction, so a candidate that does not
//     start with it is rejected rather than guessed at.

import type { Enricher } from './index';
import type { Identity, EnrichedEvent } from '../pipeline';

// Process names that are too generic to attribute a wake to on their own.
const GENERIC = new Set(['python', 'python3', 'sh', 'bash', 'node', 'perl', 'ruby', 'sudo', 'env']);

// comm is truncated by the kernel to 15 chars (TASK_COMM_LEN-1); a name at that
// exact length probably lost information.
const COMM_MAX = 15;

function isInterpreter(name: string): boolean {
	return name === '' || GENERIC.has(name);
}

function isTruncated(name: string): boolean {
	return name.length >= COMM_MAX;
}

// scriptName pulls a meaningful token out of a command line: the first argument
// that looks like a script/module rather than the interpreter or a flag.
function scriptName(commandLine: string): string | null {
	const parts = commandLine.split(/\s+/).filter(Boolean);
	for (let i = 1; i < parts.length; i++) {
		const p = parts[i]!;
		if (p.startsWith('-')) {
			// `-m module` → take the module name.
			if (p === '-m' && parts[i + 1]) return basename(parts[i + 1]!);
			continue;
		}
		return basename(p);
	}
	return null;
}

function basename(p: string): string {
	const slash = p.lastIndexOf('/');
	return slash >= 0 ? p.slice(slash + 1) : p;
}

// End offsets of each whitespace-delimited token, i.e. every position at which
// argv[0] could plausibly have ended once the probe joined argv with spaces.
function tokenEnds(s: string): number[] {
	const ends: number[] = [];
	for (let i = 0; i < s.length; i++) {
		if (/\s/.test(s[i]!) && i > 0 && !/\s/.test(s[i - 1]!)) ends.push(i);
	}
	if (s.length > 0 && !/\s/.test(s[s.length - 1]!)) ends.push(s.length);
	return ends;
}

// recoverTruncated rebuilds a full process name from a comm the kernel clipped.
// Returns null when nothing verifiable is available — keeping the honest
// truncation beats inventing a name.
function recoverTruncated(comm: string, executable: string, commandLine: string): string | null {
	// Probes since #207 send argv[0] verbatim, so there is no ambiguity at all.
	if (executable) {
		const name = basename(executable);
		if (name.startsWith(comm)) return name;
	}
	// Older probes only send the space-joined command line. argv[0]'s end is
	// unknowable, so try each token boundary and take the shortest prefix whose
	// basename still starts with comm — the longest would happily swallow
	// trailing flags, which also start with comm by construction.
	for (const end of tokenEnds(commandLine)) {
		const name = basename(commandLine.slice(0, end));
		if (name.startsWith(comm)) return name;
	}
	return null;
}

export const genericNameEnricher: Enricher = {
	name: 'generic_name',
	apply(event: EnrichedEvent): Identity | null {
		const comm = event.process;

		if (isInterpreter(comm)) {
			const fromScript = scriptName(event.commandLine);
			if (fromScript) {
				return { ...event.identity, process: fromScript };
			}
			if (event.parentProcess && !isInterpreter(event.parentProcess) && !isTruncated(event.parentProcess)) {
				return { ...event.identity, process: event.parentProcess };
			}
			return null;
		}

		if (isTruncated(comm)) {
			const full = recoverTruncated(comm, event.executable, event.commandLine);
			// A recovered name that merely echoes the comm is not an enrichment.
			if (full && full !== comm) {
				return { ...event.identity, process: full };
			}
			return null;
		}

		return null;
	},
};
