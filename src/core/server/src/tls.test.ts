import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCookieSecure } from './auth';
import { readTlsPair, serveCore, tlsFilesFromEnv } from './tls';

let dir: string;
const file = (name: string) => join(dir, name);

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'spinwatch-tls-'));
	for (const cn of ['one', 'two']) {
		await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=${cn} -keyout ${file(`${cn}.key`)} -out ${file(`${cn}.crt`)}`.quiet();
	}
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function servedCN(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const sock = connect({ host: 'localhost', port, rejectUnauthorized: false }, () => {
			resolve(String(sock.getPeerCertificate().subject.CN));
			sock.end();
		});
		sock.on('error', reject);
	});
}

describe('tlsFilesFromEnv', () => {
	test('neither set is plain HTTP', () => {
		expect(tlsFilesFromEnv({})).toBeNull();
	});
	test('both set', () => {
		expect(tlsFilesFromEnv({ TLS_CERT_FILE: '/c', TLS_KEY_FILE: '/k' })).toEqual({ certFile: '/c', keyFile: '/k' });
	});
	test('one alone fails naming the other', () => {
		expect(() => tlsFilesFromEnv({ TLS_CERT_FILE: '/c' })).toThrow('TLS_KEY_FILE');
		expect(() => tlsFilesFromEnv({ TLS_KEY_FILE: '/k' })).toThrow('TLS_CERT_FILE');
	});
});

describe('readTlsPair', () => {
	test('accepts a matching pair', async () => {
		const pair = await readTlsPair({ certFile: file('one.crt'), keyFile: file('one.key') });
		expect(pair.subject).toBe('CN=one');
	});
	test('refuses a key from another certificate', async () => {
		await expect(readTlsPair({ certFile: file('one.crt'), keyFile: file('two.key') })).rejects.toThrow(
			'not the private key',
		);
	});
});

describe('resolveCookieSecure', () => {
	test('unset follows TLS', () => {
		expect(resolveCookieSecure(undefined, true)).toBe(true);
		expect(resolveCookieSecure('', false)).toBe(false);
	});
	test('explicit value wins', () => {
		expect(resolveCookieSecure('false', true)).toBe(false);
		expect(resolveCookieSecure('TRUE', false)).toBe(true);
	});
});

describe('serveCore', () => {
	test('swaps to a renewed certificate and ignores a half-written one', async () => {
		copyFileSync(file('one.crt'), file('live.crt'));
		copyFileSync(file('one.key'), file('live.key'));
		const port = 20000 + Math.floor(Math.random() * 20000);
		const server = await serveCore({
			port,
			fetch: () => new Response('ok'),
			tls: { certFile: file('live.crt'), keyFile: file('live.key') },
			reloadIntervalMs: 25,
		});
		try {
			expect(server.scheme).toBe('https');
			expect(await servedCN(port)).toBe('one');

			copyFileSync(file('two.crt'), file('live.crt'));
			await Bun.sleep(100);
			expect(await servedCN(port)).toBe('one');

			copyFileSync(file('two.key'), file('live.key'));
			await Bun.sleep(100);
			expect(await servedCN(port)).toBe('two');

			writeFileSync(file('live.crt'), 'not a certificate');
			await Bun.sleep(100);
			expect(await servedCN(port)).toBe('two');
		} finally {
			server.stop();
		}
	});
});
