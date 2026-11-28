const SECRET_NAME = String.raw`[\w.-]*(?:pass(?:word|wd)?|secret|token|api[-_]?key|apikey|auth|credential|cookie|private[-_]?key)[\w.-]*`;
const RULES: [RegExp, string][] = [
	[/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@'],
	[/\b(bearer|basic)\s+[\w.~+/=-]+/gi, '$1 [redacted]'],
	[new RegExp(String.raw`(--?${SECRET_NAME})(=|\s+)("[^"]*"|'[^']*'|\S+)`, 'gi'), '$1$2[redacted]'],
	[new RegExp(String.raw`\b(${SECRET_NAME})(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)`, 'gi'), '$1$2[redacted]'],
	[/\b[A-Za-z0-9+/_]{40,}={0,2}/g, '[redacted]'],
];

// Applied to every free-text value a report with real names carries.
export function redactSecrets(text: string, max = 2048): string {
	let out = text.slice(0, max);
	for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
	return out;
}
