import { maskCommandWithQuotedArgs, SECRET_MASK } from '../secretMask';

// Best effort for the obvious shapes in log and error text; the user checks the export (#154).
const KEY =
	'[\\w.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|authorization)[\\w.-]*';
const AUTH_TOKEN = /\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]+/gi;
const JSON_PAIR = new RegExp(`("${KEY}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi');
// Free-text logs have no reliable delimiter after an unquoted credential.
const QUOTED = `"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'`;
const NAMED = new RegExp(`\\b(${KEY}[ \\t]*[:=][ \\t]*)(?:(${QUOTED})|(\\S[^\\r\\n]*))`, 'gi');

function maskNamed(_whole: string, prefix: string, _quoted: string | undefined, unquoted: string | undefined) {
	const scheme = /^(?:bearer|basic)\s+/i.exec(unquoted ?? '')?.[0] ?? '';
	return prefix + scheme + SECRET_MASK;
}

export function maskText(text: string): string {
	return maskCommandWithQuotedArgs(
		text.replace(JSON_PAIR, `$1"${SECRET_MASK}"`).replace(NAMED, maskNamed).replace(AUTH_TOKEN, `$1$2${SECRET_MASK}`),
	);
}
