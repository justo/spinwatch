// Parsing for the `zpool events -v` log the capture follower appends to. An
// unindented, non-header line is exactly one event — detail lines are indented.
// capture.sh counts the same way; the two must agree or the app contradicts it.

export type Zevent = { at: string; class: string };

export type ZeventSummary = {
	/** Total events in the log. */
	count: number;
	/** Event counts by class, most frequent first. */
	classes: { class: string; count: number }[];
	/** The newest events, oldest first within the slice. */
	recent: Zevent[];
	bytes: number;
};

// An event's class is its last field; everything before it is the timestamp,
// which zpool prints with spaces in it. Splitting from the right is what keeps
// "Sep 08 2026 14:21:00.000000000 sysevent.fs.zfs.resilver_start" intact.
//
// Pinned against a captured log (the probe's testdata/zpool/events-v.txt),
// which capture.sh counts the same way from.
export function parseEventLine(line: string): Zevent | null {
	if (!line || /^\s/.test(line)) return null;
	if (line.startsWith('TIME')) return null;
	// zpool's overflow / rate-limit notice, not an event (#335).
	if (line.startsWith('dropped ')) return null;
	const at = line.lastIndexOf(' ');
	if (at < 0) return null;
	const cls = line.slice(at + 1).trim();
	if (!cls) return null;
	return { at: line.slice(0, at).trim(), class: cls };
}

/** Accumulated state of a scan, so a growing log is read once rather than
 *  re-read from byte zero on every poll. */
export type ZeventScan = {
	/** Bytes consumed so far — where the next scan resumes. */
	bytes: number;
	count: number;
	byClass: Map<string, number>;
	/** Bounded ring of recent events, indexed by `count % recentLimit`. */
	ring: Zevent[];
	/** Trailing partial line, completed by the next append. */
	carry: string;
	recentLimit: number;
};

function emptyScan(recentLimit: number): ZeventScan {
	return { bytes: 0, count: 0, byClass: new Map(), ring: [], carry: '', recentLimit };
}

// The follower only ever appends, so bytes already counted never change. Reading
// from `prior.bytes` is what keeps a 10s poll off a log that reaches hundreds of
// MB — a full pass each time would starve the poll loop during the swap.
export async function scanZevents(path: string, prior?: ZeventScan, recentLimit = 50): Promise<ZeventScan> {
	const file = Bun.file(path);
	if (!(await file.exists())) return emptyScan(recentLimit);

	// A shorter file is a different file (truncated, or a fresh run reusing the
	// path), and a changed ring size invalidates the stored indices.
	const resumable = prior && prior.recentLimit === recentLimit && file.size >= prior.bytes;
	const scan: ZeventScan = resumable
		? { ...prior, byClass: new Map(prior.byClass), ring: [...prior.ring] }
		: emptyScan(recentLimit);
	if (file.size === scan.bytes) return scan;

	const consume = (line: string) => {
		const event = parseEventLine(line);
		if (!event) return;
		scan.byClass.set(event.class, (scan.byClass.get(event.class) ?? 0) + 1);
		if (recentLimit > 0) scan.ring[scan.count % recentLimit] = event;
		scan.count++;
	};

	const decoder = new TextDecoder();
	for await (const chunk of file.slice(scan.bytes, file.size).stream()) {
		const text = scan.carry + decoder.decode(chunk, { stream: true });
		const lines = text.split('\n');
		scan.carry = lines.pop() ?? '';
		for (const line of lines) consume(line);
	}
	scan.bytes = file.size;
	return scan;
}

// The trailing partial line is counted for this reading only and never folded
// into the accumulator, which would double-count it once the append completes.
export function summariseScan(scan: ZeventScan): ZeventSummary {
	const { recentLimit } = scan;
	const byClass = new Map(scan.byClass);
	const ring = [...scan.ring];
	let count = scan.count;

	const tail = parseEventLine(scan.carry);
	if (tail) {
		byClass.set(tail.class, (byClass.get(tail.class) ?? 0) + 1);
		if (recentLimit > 0) ring[count % recentLimit] = tail;
		count++;
	}

	const recent: Zevent[] = [];
	if (recentLimit > 0) {
		const held = Math.min(count, recentLimit);
		for (let i = count - held; i < count; i++) {
			const event = ring[i % recentLimit];
			if (event) recent.push(event);
		}
	}

	return {
		count,
		classes: [...byClass.entries()]
			.map(([cls, n]) => ({ class: cls, count: n }))
			.sort((a, b) => b.count - a.count || a.class.localeCompare(b.class)),
		recent,
		bytes: scan.bytes,
	};
}

export async function summariseZevents(path: string, recentLimit = 50): Promise<ZeventSummary> {
	return summariseScan(await scanZevents(path, undefined, recentLimit));
}
