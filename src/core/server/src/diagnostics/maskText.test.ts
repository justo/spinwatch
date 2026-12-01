import { describe, expect, test } from 'bun:test';
import { maskText } from './maskText';

describe('maskText', () => {
	test.each([
		['probe /drives: Authorization: Bearer abc.def', 'probe /drives: Authorization: Bearer [redacted]'],
		['sent basic dXNlcjpwYXNz to host', 'sent basic [redacted] to host'],
		['body {"password":"hunter2","user":"u"}', 'body {"password":"[redacted]","user":"u"}'],
		['{"api_key": "a\\"b", "n": 1}', '{"api_key": "[redacted]", "n": 1}'],
		['login failed: password: hunter2', 'login failed: password: [redacted]'],
		['invalid token=abc123 on retry', 'invalid token=[redacted] on retry'],
		['X-Api-Key: k1', 'X-Api-Key: [redacted]'],
	])('%s', (input, expected) => {
		expect(maskText(input)).toBe(expected);
	});

	test('leaves ordinary error text alone', () => {
		const text = 'probe /drives: status 503 — dial unix /run/probe.sock: connection refused';
		expect(maskText(text)).toBe(text);
	});
});
