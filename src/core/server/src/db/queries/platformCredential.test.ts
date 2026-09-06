import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../index';
import {
	savePlatformCredential,
	getPlatformCredential,
	getPlatformCredentialInfo,
	deletePlatformCredential,
	PlatformCredentialError,
} from './platformCredential';

const VALID = { host: 'host.docker.internal', username: 'spinwatch', apiKey: '1-abcdef' };

describe('platform credential storage', () => {
	test('round-trips every field', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, { ...VALID, tlsSkipVerify: false, mechanism: 'scram' });

		const stored = getPlatformCredential(db);
		expect(stored).toMatchObject({
			host: 'host.docker.internal',
			username: 'spinwatch',
			apiKey: '1-abcdef',
			tlsSkipVerify: false,
			mechanism: 'scram',
		});
		expect(stored?.updatedAt).toBeGreaterThan(0);
	});

	test('defaults tls_skip_verify on and the mechanism to auto', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);

		// TrueNAS ships a self-signed certificate, and `auto` is the only
		// mechanism that connects across the whole support window.
		expect(getPlatformCredential(db)).toMatchObject({ tlsSkipVerify: true, mechanism: 'auto' });
	});

	test('stays a single row across saves, and bumps the revision each time', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		expect(getPlatformCredential(db)?.revision).toBe(1);

		// The revision is a counter rather than updated_at because unixepoch()
		// cannot separate two saves landing in the same second — which is exactly
		// what a corrected paste looks like.
		savePlatformCredential(db, { ...VALID, apiKey: '2-newkey' });
		savePlatformCredential(db, { ...VALID, apiKey: '3-newer' });

		const rows = db.prepare('SELECT COUNT(*) AS n FROM platform_credential').get() as { n: number };
		expect(rows.n).toBe(1);
		expect(getPlatformCredential(db)).toMatchObject({ apiKey: '3-newer', revision: 3 });
	});

	test('trims host and username but never the key', () => {
		const db = openMemoryDb();
		// A key is opaque; silently reshaping a secret turns a paste error into an
		// authentication mystery.
		savePlatformCredential(db, { host: '  mynas  ', username: '  admin  ', apiKey: ' 1-key ' });

		expect(getPlatformCredential(db)).toMatchObject({ host: 'mynas', username: 'admin', apiKey: ' 1-key ' });
	});

	test.each([
		['host', { ...VALID, host: '   ' }, 'host is required'],
		['username', { ...VALID, username: '' }, 'username is required'],
		['api_key', { ...VALID, apiKey: '' }, 'api_key is required'],
	])('rejects a missing %s by its JSON field name', (_field, input, message) => {
		const db = openMemoryDb();
		expect(() => savePlatformCredential(db, input)).toThrow(PlatformCredentialError);
		expect(() => savePlatformCredential(db, input)).toThrow(message);
	});

	test('rejects an unknown auth mechanism', () => {
		const db = openMemoryDb();
		expect(() => savePlatformCredential(db, { ...VALID, mechanism: 'kerberos' })).toThrow(PlatformCredentialError);
		expect(getPlatformCredential(db)).toBeNull();
	});

	test('accepts a mechanism in any case, and an empty one as auto', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, { ...VALID, mechanism: '  PLAIN ' });
		expect(getPlatformCredential(db)?.mechanism).toBe('plain');

		savePlatformCredential(db, { ...VALID, mechanism: '' });
		expect(getPlatformCredential(db)?.mechanism).toBe('auto');
	});

	test('reads a mechanism this build does not know as auto', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		// A downgrade past a mechanism a newer build wrote. Refusing to connect is
		// the worse answer than falling back to negotiation.
		db.prepare("UPDATE platform_credential SET auth_mechanism = 'gssapi'").run();

		expect(getPlatformCredential(db)?.mechanism).toBe('auto');
	});

	test('delete removes it and reports whether there was one', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);

		expect(deletePlatformCredential(db)).toBe(true);
		expect(getPlatformCredential(db)).toBeNull();
		expect(deletePlatformCredential(db)).toBe(false);
	});
});

describe('the key never leaves the server', () => {
	test('getPlatformCredentialInfo omits it', () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);

		const info = getPlatformCredentialInfo(db)!;
		expect(info).toMatchObject({ configured: true, host: 'host.docker.internal', username: 'spinwatch' });
		expect('apiKey' in info).toBe(false);
		expect(JSON.stringify(info)).not.toContain('1-abcdef');
	});

	test('savePlatformCredential returns the same key-free shape', () => {
		const db = openMemoryDb();
		const returned = savePlatformCredential(db, VALID);

		expect('apiKey' in returned).toBe(false);
		expect(JSON.stringify(returned)).not.toContain('1-abcdef');
	});

	test('info is null before anything is saved', () => {
		expect(getPlatformCredentialInfo(openMemoryDb())).toBeNull();
	});
});
