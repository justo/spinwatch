// Shared parser for smartmontools drivedb.h upstream database.
// Used by analyze-upstream.ts and sync-upstream.ts.

export interface UpstreamEntry {
	modelfamily: string;
	modelregexp: string;
	firmwareregexp: string;
	warningmsg: string;
	presets: string;
}

export type EntryClass = 'hdd' | 'usb' | 'ssd-flash-nvme' | 'empty-family' | 'special' | 'other-excluded';

export interface ClassifiedEntry {
	entry: UpstreamEntry;
	class: EntryClass;
	excludeReason?: string;
}

// Keywords that indicate an entry is not an HDD (case-insensitive match on modelfamily).
const NON_HDD_KEYWORDS = [
	'SSD',
	'Flash',
	'NVMe',
	'nvme',
	'Solid State',
	'CompactFlash',
	'eMMC',
	'NAND',
	'SD Card',
	'SD/MMC',
	'Optane',
	'Memory',
	'ROM',
	'DRAM',
	'optical',
	'DVD',
	'CD-ROM',
	'Blu-ray',
	'Controller',
	'Enclosure',
	'Bridge',
	// Flash form factors that don't carry a family-level SSD/Flash keyword.
	'Card', // e.g. "InnoDisk iCF 9000 / 1SE2 Cards" (industrial CompactFlash)
	'SATA DOM', // disk-on-module (flash)
	'SATADOM',
	'SuperDOM',
	'Nytro', // Seagate Nytro — SSD / flash accelerator line
	'WarpDrive',
];

export function classifyEntry(entry: UpstreamEntry): ClassifiedEntry {
	const fam = entry.modelfamily;

	if (fam === 'VERSION: 7.5' || fam === 'DEFAULT' || fam.startsWith('VERSION:')) {
		return { entry, class: 'special', excludeReason: `special entry: ${fam}` };
	}

	if (fam.startsWith('$')) {
		return {
			entry,
			class: 'special',
			excludeReason: `dollar-prefixed (ignored by smartmontools): ${fam}`,
		};
	}

	if (fam.startsWith('USB:')) {
		return { entry, class: 'usb', excludeReason: `USB bridge entry` };
	}

	if (fam === '') {
		return { entry, class: 'empty-family', excludeReason: `empty modelfamily` };
	}

	const famLower = fam.toLowerCase();
	for (const kw of NON_HDD_KEYWORDS) {
		if (famLower.includes(kw.toLowerCase())) {
			return { entry, class: 'ssd-flash-nvme', excludeReason: `contains keyword: ${kw}` };
		}
	}

	return { entry, class: 'hdd' };
}

export function isHdd(entry: UpstreamEntry): boolean {
	return classifyEntry(entry).class === 'hdd';
}

// Strip C-style // line comments and /* */ block comments from source.
function stripComments(src: string): string {
	// Block comments first (non-greedy, don't span too aggressively).
	// Then line comments.
	return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
}

// Parse a sequence of adjacent C string literals into a single string.
// e.g. "foo" "bar" → "foobar"
// Handles escape sequences: \n, \t, \\, \", \', \r.
function parseCString(raw: string): string {
	// Extract all quoted string pieces
	const pieces: string[] = [];
	// Match individual double-quoted strings (possibly multi-line content inside)
	const re = /"((?:[^"\\]|\\[\s\S])*)"/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(raw)) !== null) {
		pieces.push(unescapeCString(m[1] ?? ''));
	}
	return pieces.join('');
}

function unescapeCString(s: string): string {
	return s
		.replace(/\\n/g, '\n')
		.replace(/\\t/g, '\t')
		.replace(/\\r/g, '\r')
		.replace(/\\"/g, '"')
		.replace(/\\'/g, "'")
		.replace(/\\\\/g, '\\')
		.replace(/\\([0-9]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

export function parseUpstreamDb(content: string): UpstreamEntry[] {
	// Strip comments first
	const src = stripComments(content);

	const entries: UpstreamEntry[] = [];

	// Each entry is:  { "...", "...", "...", "...", "..." },
	// Fields may contain adjacent string literals spanning multiple lines.
	// Strategy: find each top-level { ... }, block and parse 5 comma-separated
	// C string fields from it.

	// We scan for opening braces at the top level (not inside strings).
	let i = 0;
	const len = src.length;

	while (i < len) {
		// Find next '{'
		const braceStart = src.indexOf('{', i);
		if (braceStart === -1) break;

		// Find matching '}'
		// Walk forward, tracking string boundaries so we don't mistake a } inside a string.
		let depth = 1;
		let j = braceStart + 1;
		let inStr = false;
		let escaped = false;
		while (j < len && depth > 0) {
			const ch = src[j];
			if (inStr) {
				if (escaped) {
					escaped = false;
				} else if (ch === '\\') {
					escaped = true;
				} else if (ch === '"') {
					inStr = false;
				}
			} else {
				if (ch === '"') {
					inStr = true;
				} else if (ch === '{') {
					depth++;
				} else if (ch === '}') {
					depth--;
				}
			}
			j++;
		}

		if (depth !== 0) {
			// Unmatched brace — likely end of file content
			break;
		}

		const block = src.slice(braceStart + 1, j - 1);
		const entry = parseEntryBlock(block);
		if (entry) entries.push(entry);

		i = j;
	}

	return entries;
}

// Split block into 5 C string fields separated by commas (at the top level,
// not inside strings).
function parseEntryBlock(block: string): UpstreamEntry | null {
	// Collect the 5 fields by splitting on commas that are outside string literals.
	const fields: string[] = [];
	let i = 0;
	const len = block.length;
	let fieldStart = 0;
	let inStr = false;
	let escaped = false;
	let fieldCount = 0;

	while (i < len) {
		const ch = block[i];
		if (inStr) {
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inStr = false;
			}
		} else {
			if (ch === '"') {
				inStr = true;
			} else if (ch === ',') {
				fieldCount++;
				if (fieldCount <= 4) {
					fields.push(block.slice(fieldStart, i).trim());
					fieldStart = i + 1;
				}
				// After 4 commas, the rest is field 5 (presets)
			}
		}
		i++;
	}
	// Push final field (presets — everything after 4th comma)
	fields.push(block.slice(fieldStart).trim());

	if (fields.length !== 5) return null;

	// Each field is one or more adjacent C string literals; parse them.
	const parsed = fields.map(f => {
		// Must contain at least one quoted string
		if (!f.includes('"')) return null;
		return parseCString(f);
	});

	if (parsed.some(p => p === null)) return null;

	return {
		modelfamily: parsed[0]!,
		modelregexp: parsed[1]!,
		firmwareregexp: parsed[2]!,
		warningmsg: parsed[3]!,
		presets: parsed[4]!,
	};
}
