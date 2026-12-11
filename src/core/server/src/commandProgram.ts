// What a command line says about which program ran. Shared by the generic-name
// enricher, which names a process from it, and the identity hash, which keys on it.

const INTERPRETERS = new Set(['python', 'python3', 'sh', 'bash', 'node', 'perl', 'ruby', 'sudo', 'env']);

// The kernel caps comm at 15 characters (TASK_COMM_LEN - 1).
const COMM_MAX = 15;

export function isInterpreter(name: string): boolean {
	return name === '' || INTERPRETERS.has(name);
}

export function isTruncated(name: string): boolean {
	return name.length >= COMM_MAX;
}

export function basename(p: string): string {
	const slash = p.lastIndexOf('/');
	return slash >= 0 ? p.slice(slash + 1) : p;
}

// The first argument that looks like a script or module rather than a flag.
export function scriptName(commandLine: string): string | null {
	const parts = commandLine.split(/\s+/).filter(Boolean);
	for (let i = 1; i < parts.length; i++) {
		const p = parts[i]!;
		if (p.startsWith('-')) {
			if (p === '-m' && parts[i + 1]) return basename(parts[i + 1]!);
			continue;
		}
		return basename(p);
	}
	return null;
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

// The full name of a program whose comm the kernel clipped, read from argv[0]. argv[0]'s end is
// unknowable once argv is space-joined, so take the shortest token prefix whose basename still
// starts with comm: the longest would swallow trailing flags, which also start with comm.
export function truncatedFromCommandLine(comm: string, commandLine: string): string | null {
	for (const end of tokenEnds(commandLine)) {
		const name = basename(commandLine.slice(0, end));
		if (name.startsWith(comm)) return name;
	}
	return null;
}

// The part of a command line that decides which program an identity is, named as the enricher
// names it: the script an interpreter was handed, or the full name behind a clipped comm.
// Arguments never split an identity.
export function commandProgram(comm: string, commandLine: string): string {
	const argv0 = basename(commandLine.split(/\s+/, 1)[0] ?? '');
	if (isInterpreter(comm) || INTERPRETERS.has(argv0)) {
		const script = scriptName(commandLine) ?? '';
		// A #! script's comm is already its own name, so a sighting before its argv is read hashes
		// the same as one after.
		if (!isInterpreter(comm) && (script === comm || (isTruncated(comm) && script.startsWith(comm)))) return '';
		return script;
	}
	if (isTruncated(comm)) return truncatedFromCommandLine(comm, commandLine) ?? '';
	return '';
}
