import { expect, test } from 'bun:test';
import { parseUpstreamDb } from './parse-upstream';

test('comment syntax inside C strings preserves the entry and following families', () => {
	const entries = parseUpstreamDb(String.raw`
/* "ignored", { "not an entry" } */
{ "Example SMR", // comment containing "quotes" and braces {}
  "EXAMPLE[12]-.*", "",
  "Read https://example.invalid/spec?value={1} and "
  "keep \"quoted // text\" and /* literal text */", ""
},
{ "Example NAS", "NAS-.*", /* between fields */ "", "", "" },
`);
	expect(entries.map(e => e.modelfamily)).toEqual(['Example SMR', 'Example NAS']);
	expect(entries[0]?.warningmsg).toBe(
		'Read https://example.invalid/spec?value={1} and keep "quoted // text" and /* literal text */',
	);
	expect(entries[1]?.modelregexp).toBe('NAS-.*');
});
