import { describe, expect, test } from 'bun:test';
import { maskText } from './maskText';

describe('maskText', () => {
	test.each([
		['probe /drives: Authorization: Bearer abc.def', 'probe /drives: Authorization: Bearer [redacted]'],
		['sent basic dXNlcjpwYXNz to host', 'sent basic [redacted] to host'],
		['body {"password":"hunter2","user":"u"}', 'body {"password":"[redacted]","user":"u"}'],
		['{"api_key": "a\\"b", "n": 1}', '{"api_key": "[redacted]", "n": 1}'],
		['login failed: password: hunter2', 'login failed: password: [redacted]'],
		['invalid token=abc123 on retry', 'invalid token=[redacted]'],
		['auth failed password=fictional multi word value', 'auth failed password=[redacted]'],
		['password=fictional multi word\nsecond line', 'password=[redacted]\nsecond line'],
		['X-Api-Key: k1', 'X-Api-Key: [redacted]'],
		['login password="hunter two three" user=bob', 'login password=[redacted] user=bob'],
		["cfg password='a b c' ok", 'cfg password=[redacted] ok'],
		['cfg password="a \\"b c\\" d" ok', 'cfg password=[redacted] ok'],
		['login failed: password: hunter two three', 'login failed: password: [redacted]'],
		['already password=[redacted] here', 'already password=[redacted]'],
		['Authorization: Bearer abc.def trailing text', 'Authorization: Bearer [redacted]'],
		['Authorization: Bearer abc.def', 'Authorization: Bearer [redacted]'],
		["sshpass -p 'phrase: fictional two words' ssh host", "sshpass -p [redacted]' ssh host"],
	])('%s', (input, expected) => {
		expect(maskText(input)).toBe(expected);
	});

	test('masks every word of a quoted secret argument', () => {
		const masked = maskText('sshpass -p "a \\"b\t c\\" d" ssh host');
		expect(masked).toContain('-p [redacted]');
		expect(masked).not.toContain('b c');
		expect(masked).toMatch(/\[redacted\]"? ssh host$/);
	});

	test('leaves ordinary error text alone', () => {
		const text = 'probe /drives: status 503 — dial unix /run/probe.sock: connection refused';
		expect(maskText(text)).toBe(text);
	});
});
