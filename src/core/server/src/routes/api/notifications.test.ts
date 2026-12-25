import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../../db';
import { getNotificationTarget } from '../../db/queries/notifications';
import { NotificationError, type NotificationMessage } from '../../notifications';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';
import { notificationsRoutes } from './notifications';

const URL_ = 'http://192.0.2.10:8080/secret-topic?auth=demo';

function setup(post = async () => {}) {
	const db = openMemoryDb();
	const sent: { url: string; message: NotificationMessage }[] = [];
	const app = notificationsRoutes(db, async (url, message) => {
		sent.push({ url, message });
		await post();
	});
	const call = async (method: string, path = '', body?: unknown) => {
		const res = await app.request(`/notifications${path}`, {
			method,
			body: body && JSON.stringify(body),
		} as RequestInit);
		return { status: res.status, text: await res.text() };
	};
	return { db, sent, call };
}

describe('notification settings (#38)', () => {
	test('start off, keep a LAN topic, and never return it', async () => {
		const { db, call } = setup();
		expect(JSON.parse((await call('GET')).text)).toEqual({ configured: false, min_severity: 'warn' });
		const saved = await call('PUT', '', { url: URL_, min_severity: 'critical' });
		expect(saved.status).toBe(200);
		expect(getNotificationTarget(db)).toEqual({ url: URL_, minSeverity: 'critical' });

		const api = apiRoutes(db, new EventStream());
		const served = await Promise.all(
			['/notifications', '/config', '/alerts'].map(async path => (await api.request(path)).text()),
		);
		expect(JSON.parse(served[0]!)).toEqual({ configured: true, min_severity: 'critical' });
		for (const text of [saved.text, ...served]) expect(text).not.toContain('secret-topic');
	});

	test('the severity changes without sending the URL again', async () => {
		const { db, call } = setup();
		expect((await call('PUT', '', { min_severity: 'info' })).status).toBe(400);
		await call('PUT', '', { url: URL_ });
		await call('PUT', '', { min_severity: 'info' });
		expect(getNotificationTarget(db)).toEqual({ url: URL_, minSeverity: 'info' });
	});

	test.each([
		{ url: '' },
		{ url: 7 },
		{ url: 'secret-topic' },
		{ url: 'file:///secret-topic' },
		{ url: 'https://ntfy.example/' },
		{ url: `https://ntfy.example/${'secret'.repeat(500)}` },
		{ url: URL_, min_severity: 'loud' },
		[],
		// Unescaped logins. A slash can turn the username into the destination host.
		{ url: 'https://reader:12/secret@ntfy.example/topic', min_severity: 'info' },
		{ url: 'https://reader:12\\secret@ntfy.example/topic' },
		{ url: 'https://reader:12/secret@ntfy.example/../../topic' },
		{ url: 'https://reader:12/secret?3@ntfy.example/topic' },
		{ url: 'https://reader:12/secret#3@[2001:db8::10]:8080/topic' },
		{ url: 'https://reader/secret@ntfy.example' },
		{ url: 'https://reader:12/secret?x@ntfy.example' },
		{ url: 'https://reader:12/secret?x=y@ntfy.example' },
		{ url: 'https://reader:12/secret#x@ntfy.example' },
		{ url: 'https://reader:secret/3@ntfy.example/topic' },
		{ url: 'https://reader:secret%@ntfy.example/topic' },
		{ url: 'https://reader:secret%zz@ntfy.example/topic' },
	])('refuses %j without repeating it or changing what is stored', async body => {
		const { db, call } = setup();
		const refused = async () => {
			const res = await call('PUT', '', body);
			expect(res.status).toBe(400);
			expect(res.text).not.toContain('secret');
		};
		await refused();
		expect(getNotificationTarget(db)).toBeNull();
		await call('PUT', '', { url: URL_, min_severity: 'critical' });
		await refused();
		expect(getNotificationTarget(db)).toEqual({ url: URL_, minSeverity: 'critical' });
	});

	test.each([
		'http://ntfy/topic',
		'http://ntfy.lan:8080/topic',
		'http://192.0.2.10/topic',
		'http://[2001:db8::10]:8080/topic',
		'http://reader:demo@[2001:db8::10]:8080/topic',
		'https://home.example/apps/ntfy/topic',
		'https://home.example/%40me/topic',
		'https://me%40home.example:p%40s%2Fs%5C%3A%23%3F100%25@ntfy.example/topic',
		'https://:tk_demo@ntfy.example/topic',
		'https://ntfy.example/topic?auth=demo&title=100%25',
		'https://ntfy.example/topic?email=me%40home.example&click=https://nas.example/ui',
	])('keeps %s as typed', async url => {
		const { db, call } = setup();
		expect((await call('PUT', '', { url })).status).toBe(200);
		expect(getNotificationTarget(db)!.url).toBe(url);
	});

	test('turning it off forgets the URL', async () => {
		const { db, call } = setup();
		await call('PUT', '', { url: URL_ });
		expect(JSON.parse((await call('DELETE')).text).configured).toBe(false);
		expect(getNotificationTarget(db)).toBeNull();
	});
});

describe('Send test', () => {
	test('needs a saved topic, then posts to it', async () => {
		const { sent, call } = setup();
		expect((await call('POST', '/test')).status).toBe(400);
		expect(sent).toHaveLength(0);
		await call('PUT', '', { url: URL_ });
		expect(await call('POST', '/test')).toEqual({ status: 200, text: '{"ok":true}' });
		expect(sent).toEqual([{ url: URL_, message: expect.objectContaining({ title: 'SpinWatch test' }) }]);
	});

	test('reports why it failed', async () => {
		const { call } = setup(async () => {
			throw new NotificationError('The server name could not be found.');
		});
		await call('PUT', '', { url: URL_ });
		expect(await call('POST', '/test')).toEqual({
			status: 400,
			text: '{"error":"The server name could not be found."}',
		});
	});
});
