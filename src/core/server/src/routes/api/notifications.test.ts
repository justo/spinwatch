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
	])('refuses %j without repeating it or storing it', async body => {
		const { db, call } = setup();
		const res = await call('PUT', '', body);
		expect(res.status).toBe(400);
		expect(res.text).not.toContain('secret');
		expect(getNotificationTarget(db)).toBeNull();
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
