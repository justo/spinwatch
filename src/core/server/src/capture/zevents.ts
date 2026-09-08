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
export function parseEventLine(line: string): Zevent | null {
	if (!line || /^\s/.test(line)) return null;
	if (line.startsWith('TIME')) return null;
	const at = line.lastIndexOf(' ');
	if (at < 0) return null;
	const cls = line.slice(at + 1).trim();
	if (!cls) return null;
	return { at: line.slice(0, at).trim(), class: cls };
}

// One streaming pass: the histogram needs every line, and a resilver's log can
// run to tens of MB, so the file is never held in memory whole. `recent` is a
// bounded ring for the same reason.
export async function summariseZevents(path: string, recentLimit = 50): Promise<ZeventSummary> {
	const file = Bun.file(path);
	if (!(await file.exists())) return { count: 0, classes: [], recent: [], bytes: 0 };

	const byClass = new Map<string, number>();
	const ring: Zevent[] = new Array(recentLimit);
	let count = 0;
	let carry = '';

	const consume = (line: string) => {
		const event = parseEventLine(line);
		if (!event) return;
		byClass.set(event.class, (byClass.get(event.class) ?? 0) + 1);
		if (recentLimit > 0) ring[count % recentLimit] = event;
		count++;
	};

	const decoder = new TextDecoder();
	for await (const chunk of file.stream()) {
		const text = carry + decoder.decode(chunk, { stream: true });
		const lines = text.split('\n');
		carry = lines.pop() ?? '';
		for (const line of lines) consume(line);
	}
	if (carry) consume(carry);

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
		bytes: file.size,
	};
}
