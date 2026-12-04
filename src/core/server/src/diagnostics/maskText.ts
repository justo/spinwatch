import { maskCommand, SECRET_MASK } from '../secretMask';

// Best effort for the obvious shapes in log and error text; the user checks the export (#154).
const KEY =
	'[\\w.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|authorization)[\\w.-]*';
const AUTH_TOKEN = /\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]+/gi;
const JSON_PAIR = new RegExp(`("${KEY}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi');
// A quoted value runs to its closing quote, escapes included. Unquoted, it stops at whitespace, so
// `token=abc on retry` keeps its context; after a colon, prose such as `password: a b c` runs to the end of the line.
const QUOTED = `"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'`;
const NAMED = new RegExp(`\\b(${KEY})([ \\t]*[:=][ \\t]*)(${QUOTED}|\\S[^\\n]*)`, 'gi');

function maskNamed(whole: string, key: string, sep: string, value: string): string {
	if (/^(?:bearer|basic)\s/i.test(value)) return whole;
	const quoted = new RegExp(`^(?:${QUOTED})`).exec(value);
	if (quoted) return `${key}${sep}${SECRET_MASK}${value.slice(quoted[0].length)}`;
	if (sep.includes(':')) return `${key}${sep}${SECRET_MASK}`;
	const word = /^[^\s,;]*/.exec(value)?.[0] ?? '';
	return `${key}${sep}${SECRET_MASK}${value.slice(word.length)}`;
}

// Free-text pairs run first: maskCommand splits on whitespace and would mask only the first word of a multi-word value.
export function maskText(text: string): string {
	return maskCommand(
		text.replace(AUTH_TOKEN, `$1$2${SECRET_MASK}`).replace(JSON_PAIR, `$1"${SECRET_MASK}"`).replace(NAMED, maskNamed),
	);
}
