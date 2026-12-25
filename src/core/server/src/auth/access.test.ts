import { describe, expect, test } from 'bun:test';
import { type Principal, tokenRefusal } from './index';

const session: Principal = { name: 'admin', kind: 'session', access: 'write' };
const reader: Principal = { name: 'key:dash', kind: 'token', access: 'read' };
const writer: Principal = { name: 'key:ops', kind: 'token', access: 'write' };

// (method, path) → [session, read token, write token]
const CASES: [string, string, [boolean, boolean, boolean]][] = [
	['GET', '/api/disks', [true, true, true]],
	['GET', '/api/stream', [true, true, true]],
	['GET', '/api/remedies', [true, true, true]],
	['GET', '/api/platform', [true, true, true]],
	['POST', '/api/control/sleep/3', [true, false, true]],
	['POST', '/api/change-markers', [true, false, true]],
	['PATCH', '/api/config', [true, false, true]],
	['GET', '/api/keys', [true, false, false]],
	['POST', '/api/keys', [true, false, false]],
	['DELETE', '/api/keys/1', [true, false, false]],
	['POST', '/api/maintenance/export', [true, false, false]],
	['POST', '/api/maintenance/import', [true, false, false]],
	['POST', '/api/maintenance/reset', [true, false, false]],
	['PUT', '/api/platform/credential', [true, false, false]],
	['DELETE', '/api/platform/credential', [true, false, false]],
	['PUT', '/api/remedies/write-key', [true, false, false]],
	['DELETE', '/api/remedies/write-key', [true, false, false]],
	['POST', '/api/remedies/truenas-spindown/apply', [true, false, false]],
	['POST', '/api/remedies/truenas-spindown/undo', [true, false, false]],
	['GET', '/api/remedies/truenas-spindown/preview', [true, true, true]],
	['GET', '/api/enhanced-tracing', [true, true, true]],
	['PUT', '/api/enhanced-tracing', [true, false, false]],
	['DELETE', '/api/enhanced-tracing', [true, false, false]],
	['GET', '/api/notifications', [true, true, true]],
	['PUT', '/api/notifications', [true, false, false]],
	['DELETE', '/api/notifications', [true, false, false]],
	['POST', '/api/notifications/test', [true, false, false]],
	['GET', '/api/keysmith', [true, true, true]],
];

describe('what each principal may do (#496)', () => {
	test.each(CASES)('%s %s', (method, path, [s, r, w]) => {
		expect(tokenRefusal(session, method, path) === null).toBe(s);
		expect(tokenRefusal(reader, method, path) === null).toBe(r);
		expect(tokenRefusal(writer, method, path) === null).toBe(w);
	});
});
