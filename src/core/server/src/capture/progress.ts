// The `scan:` paragraph of `zpool status`, sampled on a timer by capture.sh.
// Every field is optional and matched independently: the line's wording differs
// across OpenZFS versions and between a healing resilver and a sequential one,
// and a format we do not recognise should cost one number, not the record.

export type ProgressSample = {
	at: number;
	kind: string | null;
	/** 0–100, as zpool reports it. */
	percent: number | null;
	/** Throughput as printed, e.g. "177M". Never normalised — the unit is the point. */
	rate: string | null;
	eta: string | null;
	/** The raw paragraph, so an unparsed format is still readable. */
	text: string;
};

const KINDS = ['resilver', 'rebuild', 'scrub', 'trim', 'initialize', 'expand'] as const;

export function parseProgressRecord(at: number, text: string): ProgressSample {
	const flat = text.replace(/\s+/g, ' ').trim();
	const percent = /([0-9]+(?:\.[0-9]+)?)% done/.exec(flat);
	// "issued" is the rate that tracks real progress; plain "at N/s" is the
	// scan rate, which runs ahead of it. Prefer the former where both appear.
	const rate = /issued at ([0-9.]+[KMGTP]?)\/s/.exec(flat) ?? /at ([0-9.]+[KMGTP]?)\/s/.exec(flat);
	const eta = /([0-9]+(?::[0-9]{2}){1,2}|(?:[0-9]+[dhms])+) to go/.exec(flat);

	let kind: string | null = null;
	for (const candidate of KINDS) {
		if (flat.includes(`${candidate} in progress`) || flat.includes(`${candidate}ing`)) {
			kind = candidate;
			break;
		}
	}

	return {
		at,
		kind,
		percent: percent ? Number(percent[1]) : null,
		rate: rate ? rate[1]! : null,
		eta: eta ? eta[1]! : null,
		text: flat,
	};
}

// Records are separated by a `@@ <unix seconds>` line; everything up to the next
// one is that sample's paragraph.
export function parseProgressLog(raw: string, limit = 200): ProgressSample[] {
	const samples: ProgressSample[] = [];
	let at: number | null = null;
	let body: string[] = [];

	const flush = () => {
		if (at !== null && body.length > 0) samples.push(parseProgressRecord(at, body.join(' ')));
		body = [];
	};

	for (const line of raw.split('\n')) {
		const header = /^@@ (\d+)\s*$/.exec(line);
		if (header) {
			flush();
			at = Number(header[1]);
			continue;
		}
		if (line.trim()) body.push(line.trim());
	}
	flush();

	// Newest last, bounded — a three-day resilver at one sample per five minutes
	// is ~860 records, and the page only ever draws the tail.
	return samples.slice(-limit);
}
