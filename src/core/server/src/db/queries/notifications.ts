import type { Database } from 'bun:sqlite';
import type { AlertSeverity, NotificationSettings } from '@spinwatch/shared';

const SEVERITIES: readonly string[] = ['info', 'warn', 'critical'] satisfies AlertSeverity[];
const DEFAULT_MIN_SEVERITY: AlertSeverity = 'warn';
const MAX_URL_LENGTH = 2048;

export type NotificationTarget = { url: string; minSeverity: AlertSeverity };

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
	const url = URL.parse(input.trim());
	if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
		throw new NotificationSettingsError('The topic URL must start with http:// or https://.');
	}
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
}

export function deleteNotificationTarget(db: Database): void {
	db.query('DELETE FROM notification_target WHERE id = 1').run();
}
