import type { Database } from 'bun:sqlite';
import type { AlertSeverity, NotificationSettings } from '@spinwatch/shared';

const SEVERITIES: readonly string[] = ['info', 'warn', 'critical'] satisfies AlertSeverity[];
const DEFAULT_MIN_SEVERITY: AlertSeverity = 'warn';
const MAX_URL_LENGTH = 2048;

export type NotificationTarget = { url: string; minSeverity: AlertSeverity };

// The queue lives only in this process. A newly saved destination must not
// inherit messages from an earlier subscription, even at the same URL.
const destinations = new WeakMap<Database, symbol>();
export const notificationDestination = (db: Database) => destinations.get(db);

// Shown in Settings, so no message may repeat the rejected URL.
export class NotificationSettingsError extends Error {}

// Includes the secret URL. Anything a browser sees goes through getNotificationSettings.
export function getNotificationTarget(db: Database): NotificationTarget | null {
	return db
		.query('SELECT url, min_severity AS minSeverity FROM notification_target WHERE id = 1')
		.get() as NotificationTarget | null;
}

export function getNotificationSettings(db: Database): NotificationSettings {
	const target = getNotificationTarget(db);
	return { configured: target !== null, min_severity: target?.minSeverity ?? DEFAULT_MIN_SEVERITY };
}

function parseTopicUrl(input: unknown): string {
	if (typeof input !== 'string' || !input.trim()) throw new NotificationSettingsError('Enter a topic URL.');
	if (input.length > MAX_URL_LENGTH) throw new NotificationSettingsError('The topic URL is too long.');
	const text = input.trim();
	const authority = /^https?:\/\/[^/\\?#]+/i.exec(text);
	if (!authority) throw new NotificationSettingsError('The topic URL must start with http:// or https://.');
	// In reader:12/3@ntfy.example/topic the browser treats reader as the host. Check the raw
	// text before URL parsing normalizes backslashes and removes path segments like "..".
	if (text.slice(authority[0].length).includes('@')) {
		throw new NotificationSettingsError(
			'Check the server address. Encode special characters in the login and use %40 for @ after the server address.',
		);
	}
	// Bun can silently omit the login if a percent escape is malformed.
	if (/%(?![0-9a-f]{2})/i.test(text)) {
		throw new NotificationSettingsError('Invalid URL escape. Write a literal % as %25.');
	}
	const url = URL.parse(text);
	if (!url) throw new NotificationSettingsError('Check the topic URL and encode special characters in the login.');
	if (url.pathname === '/') {
		throw new NotificationSettingsError('The topic URL needs a topic after the server address.');
	}
	return url.href;
}

// An absent url keeps the stored one, which the browser cannot send back.
export function saveNotificationTarget(db: Database, input: { url?: unknown; min_severity?: unknown }): void {
	const stored = getNotificationTarget(db);
	const url = input.url === undefined && stored ? stored.url : parseTopicUrl(input.url);
	const severity = input.min_severity ?? stored?.minSeverity ?? DEFAULT_MIN_SEVERITY;
	if (typeof severity !== 'string' || !SEVERITIES.includes(severity)) {
		throw new NotificationSettingsError(`min_severity must be one of ${SEVERITIES.join(', ')}`);
	}
	db.query(
		`INSERT INTO notification_target (id, url, min_severity) VALUES (1, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET url = excluded.url, min_severity = excluded.min_severity`,
	).run(url, severity);
	if (stored?.url !== url) destinations.set(db, Symbol());
}

export function deleteNotificationTarget(db: Database): void {
	db.query('DELETE FROM notification_target WHERE id = 1').run();
	destinations.set(db, Symbol());
}
