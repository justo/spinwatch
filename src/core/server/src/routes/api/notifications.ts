import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import {
	deleteNotificationTarget,
	getNotificationSettings,
	getNotificationTarget,
	NotificationSettingsError,
	saveNotificationTarget,
} from '../../db/queries/notifications';
import { NotificationError, postNotification, type PostNotification } from '../../notifications';

// Alert notifications (#38). No route returns the topic URL, and every write needs a
// signed-in browser (tokenRefusal in auth/index.ts).
export function notificationsRoutes(db: Database, post: PostNotification = postNotification) {
	const app = new Hono();

	app.get('/notifications', c => c.json(getNotificationSettings(db)));

	app.put('/notifications', async c => {
		const body = await c.req.json<unknown>().catch(() => null);
		if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'invalid request body' }, 400);
		try {
			saveNotificationTarget(db, body);
		} catch (e) {
			if (e instanceof NotificationSettingsError) return c.json({ error: e.message }, 400);
			throw e;
		}
		return c.json(getNotificationSettings(db));
	});

	app.delete('/notifications', c => {
		deleteNotificationTarget(db);
		return c.json(getNotificationSettings(db));
	});

	app.post('/notifications/test', async c => {
		const target = getNotificationTarget(db);
		if (!target) return c.json({ error: 'Save a topic URL first.' }, 400);
		try {
			await post(target.url, {
				title: 'SpinWatch test',
				body: 'SpinWatch can send alerts to this topic.',
				severity: 'warn',
			});
		} catch (e) {
			if (e instanceof NotificationError) return c.json({ error: e.message }, 400);
			throw e;
		}
		return c.json({ ok: true });
	});

	return app;
}
