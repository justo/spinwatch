import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '.';
import { backupDatabase, exportTo, snapshotTo } from './maintenance';
import { deletePlatformCredential, getPlatformCredential, savePlatformCredential } from './queries/platformCredential';
import { saveRemedyWriteKey } from './queries/remedyWriteKey';
import { sessionStore } from './queries/sessions';
import { insertAdminAccount } from './queries/adminAccount';
import { createApiKey } from './queries/apiKeys';

let dir: string;
const handles: Database[] = [];
const mode = (path: string) => statSync(path).mode & 0o777;
const open = () => {
	const db = openDb(join(dir, 'spinwatch.db'));
	handles.push(db);
	return db;
};
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'spinwatch-files-'));
});
afterEach(() => {
	for (const db of handles.splice(0)) db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('database, sidecars and snapshots are private without changing the process umask', () => {
	const mask = process.umask();
	const db = open();
	const path = join(dir, 'spinwatch.db');
	for (const file of [path, `${path}-wal`, `${path}-shm`]) expect(mode(file)).toBe(0o600);
	const snapshot = join(dir, 'snapshot.db');
	snapshotTo(db, snapshot);
	expect(mode(snapshot)).toBe(0o600);
	const exported = join(dir, 'export.db');
	exportTo(db, exported);
	expect(mode(exported)).toBe(0o600);
	const backup = backupDatabase(db, 'pre-reset')!;
	expect(mode(backup.path)).toBe(0o600);
	expect(mode(join(dir, 'backups'))).toBe(0o700);
	expect(process.umask()).toBe(mask);
});

test('an existing database is tightened without touching logs or unrelated files', () => {
	open();
	const path = join(dir, 'spinwatch.db');
	const backups = join(dir, 'backups');
	mkdirSync(backups);
	chmodSync(backups, 0o755);
	for (const file of [path, `${path}-wal`, `${path}-shm`]) chmodSync(file, 0o644);
	const log = join(dir, 'core.log');
	writeFileSync(log, 'demo log');
	chmodSync(log, 0o644);
	open();
	for (const file of [path, `${path}-wal`, `${path}-shm`]) expect(mode(file)).toBe(0o600);
	expect(mode(backups)).toBe(0o700);
	expect(mode(log)).toBe(0o644);
});

test('internal backups retain credentials, sessions and managed-fix records after a live key is deleted', () => {
	const db = open();
	savePlatformCredential(db, { host: 'mynas', username: 'reader', apiKey: 'demo-read-key' });
	saveRemedyWriteKey(db, { hostId: 'aaa', address: 'mynas', username: 'writer', apiKey: 'demo-write-key' }, 1);
	insertAdminAccount(db, 'admin', 'demo-hash');
	createApiKey(db, 'demo-integration');
	db.query("INSERT INTO auth_state (key, value) VALUES ('session_secret', 'demo-signing-secret')").run();
	db.query("INSERT INTO remedy_managed VALUES ('truenas-spindown', 'aaa', '[1]', '[3]', '{}', 'demo-fp', 1)").run();
	const session = sessionStore(db).create(Math.floor(Date.now() / 1000) + 3600);
	const backup = backupDatabase(db, 'pre-reset')!;
	deletePlatformCredential(db);
	expect(getPlatformCredential(db)).toBeNull();
	const copy = new Database(backup.path, { readonly: true });
	try {
		expect(getPlatformCredential(copy)?.apiKey).toBe('demo-read-key');
		for (const table of ['admin_account', 'auth_state', 'api_keys', 'remedy_write_credential', 'remedy_managed']) {
			expect((copy.query(`SELECT count(*) as n FROM ${table}`).get() as { n: number }).n).toBe(1);
		}
		expect(sessionStore(copy).exists(session)).toBe(true);
	} finally {
		copy.close();
	}
});

test('a corrupt old backup is left alone and cannot block opening the live database or changing keys', () => {
	const backups = join(dir, 'backups');
	mkdirSync(backups);
	const broken = join(backups, 'spinwatch-broken-pre-reset.db');
	writeFileSync(broken, 'not sqlite');
	const db = open();
	savePlatformCredential(db, { host: 'mynas', username: 'reader', apiKey: 'demo-read-key' });
	expect(deletePlatformCredential(db)).toBe(true);
	expect(readFileSync(broken, 'utf8')).toBe('not sqlite');
	expect(existsSync(broken)).toBe(true);
});
