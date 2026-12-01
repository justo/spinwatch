import { maskCommand, SECRET_MASK } from '../secretMask';

// Best effort for the obvious shapes in log and error text; the user checks the export (#154).
const KEY =
	'[\\w.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|authorization)[\\w.-]*';
const AUTH_TOKEN = /\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]+/gi;
const JSON_PAIR = new RegExp(`("${KEY}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi');
const NAMED = new RegExp(
	`\\b(${KEY})(\\s*[:=]\\s*)(?!bearer\\b|basic\\b|\\[redacted\\]|")("[^"]*"|'[^']*'|[^\\s,;'"]+)`,
	'gi',
);

export function maskText(text: string): string {
	return maskCommand(text)
		.replace(AUTH_TOKEN, `$1$2${SECRET_MASK}`)
		.replace(JSON_PAIR, `$1"${SECRET_MASK}"`)
		.replace(NAMED, `$1$2${SECRET_MASK}`);
}
