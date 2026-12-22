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
import { basename, isInterpreter, isTruncated, scriptName, truncatedFromCommandLine } from '../../../commandProgram';

// recoverTruncated rebuilds a full process name from a comm the kernel clipped.
// Returns null when nothing verifiable is available — keeping the honest
// truncation beats inventing a name.
function recoverTruncated(comm: string, executable: string, commandLine: string): string | null {
	// Probes since #207 send argv[0] verbatim, so there is no ambiguity at all.
	if (executable) {
		const name = basename(executable);
		if (name.startsWith(comm)) return name;
	}
	return truncatedFromCommandLine(comm, commandLine);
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
