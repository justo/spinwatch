import type { Database } from 'bun:sqlite';
import type { Alert, AlertSeverity } from '@spinwatch/shared';
import { getAlertByKey } from './db/queries/alerts';
import { getNotificationTarget, notificationDestination } from './db/queries/notifications';
import { errString, failureLatch, log as defaultLogger, type FailureLatch, type Logger } from './log';

// See the `src/notifications.ts` row in src/core/server/AGENTS.md.

export const NOTIFICATION_TIMEOUT_MS = 10_000;
export const MAX_WAITING = 20;
// ntfy turns a body over 4,096 bytes into an attachment and refuses a title over 1 KB.
const MAX_BODY_BYTES = 4_000;
const MAX_TITLE_BYTES = 600;

const RANK: Record<AlertSeverity, number> = { info: 0, warn: 1, critical: 2 };
const PRIORITY: Record<AlertSeverity, number> = { info: 2, warn: 3, critical: 5 };

export type NotificationMessage = { title: string; body: string; severity: AlertSeverity };
export type PostNotification = (url: string, message: NotificationMessage, signal?: AbortSignal) => Promise<void>;

// Its message is always our own text, so it is safe to log and to show in Settings.
export class NotificationError extends Error {}

function truncate(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= maxBytes) return text;
	let end = maxBytes - 3;
	while ((bytes[end]! & 0xc0) === 0x80) end--;
	return `${bytes.subarray(0, end).toString()}…`;
}

// fetch refuses a header with a line break or non-Latin-1 text; ntfy decodes RFC 2047.
function headerText(text: string): string {
	const line = truncate(text.replace(/\p{Cc}+/gu, ' ').trim(), MAX_TITLE_BYTES);
	return /^[\x20-\x7e]*$/.test(line) ? line : `=?UTF-8?B?${Buffer.from(line).toString('base64')}?=`;
}

function describeStatus(status: number): string {
	if (status >= 300 && status < 400)
		return `The server redirected the request (${status}). Enter the address it redirects to.`;
	if (status === 401 || status === 403)
		return `The server refused access (${status}). Check the topic's permissions or the login in the URL.`;
	if (status === 404) return 'The server found nothing at this URL (404). Check the topic URL.';
	if (status === 429) return 'The server is limiting how often it accepts messages (429). Try again later.';
	return `The server answered with an error (${status}).`;
}

// Bun puts the full URL in some fetch errors, so only the code is ever used.
function describeFailure(e: unknown): string {
	if (e instanceof Error && e.name === 'TimeoutError') {
		return `The server did not answer within ${NOTIFICATION_TIMEOUT_MS / 1000} seconds.`;
	}
	const raw = (e as { code?: unknown } | null)?.code;
	const code = typeof raw === 'string' && /^\w{1,60}$/.test(raw) ? raw : '';
	if (code === 'ECONNREFUSED') return 'The server refused the connection. Check the address and port.';
	if (code === 'ENOTFOUND') return 'The server name could not be found.';
	if (/CERT|SIGNATURE/.test(code)) return `The server's HTTPS certificate is not trusted (${code}).`;
	if (code === 'EPROTO') return 'HTTPS failed. Check whether the server expects http://.';
	return `The server could not be reached${code ? ` (${code})` : ''}.`;
}

export const postNotification: PostNotification = async (url, message, signal) => {
	const timeout = AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS);
	let res: Response;
	try {
		res = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'text/plain; charset=utf-8',
				Title: headerText(message.title),
				Priority: String(PRIORITY[message.severity]),
			},
			body: truncate(message.body, MAX_BODY_BYTES),
			// Following one would hand the alert, and any login, to another address.
			redirect: 'manual',
			// A reused connection that has gone stale is retried, which could send twice.
			keepalive: false,
			signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
		});
	} catch (e) {
		throw new NotificationError(describeFailure(e));
	}
	// Never read: it is unbounded, and an error page can repeat the URL.
	void res.body?.cancel().catch(() => {});
	if (!res.ok) throw new NotificationError(describeStatus(res.status));
};

type Pending = Pick<Alert, 'key' | 'raised_at' | 'rule'> & { destination: symbol | undefined };

// `raised` returns at once and never throws. Alerts go out one at a time, each tried once.
export class AlertNotifier {
	private waiting: Pending[] = [];
	private sending?: Pending;
	private ac = new AbortController();
	private delivery: FailureLatch;

	constructor(
		private db: Database,
		private log: Logger = defaultLogger,
		private post: PostNotification = postNotification,
	) {
		this.delivery = failureLatch(log, {
			failing: 'alert notification failed',
			recovered: 'alert notifications are being delivered again',
		});
	}

	raised = (alert: Alert): void => {
		try {
			if (['pool_health', 'drive_vanished', 'topology_change'].includes(alert.rule)) return;
			// A re-raise soon after a clear keeps its acknowledgement (#125).
			if (this.ac.signal.aborted || alert.acked_at !== null) return;
			const target = getNotificationTarget(this.db);
			if (!target || RANK[alert.severity] < RANK[target.minSeverity]) return;
			const destination = notificationDestination(this.db);
			if (this.waiting[0]?.destination !== destination) this.waiting = [];
			// A flapping rule can re-activate the same occurrence before delivery finishes.
			const duplicate = (item: Pending) =>
				item.destination === destination && item.key === alert.key && item.raised_at === alert.raised_at;
			if ((this.sending && duplicate(this.sending)) || this.waiting.some(duplicate)) return;
			if (this.waiting.length >= MAX_WAITING) {
				this.log.warn('alert notification dropped; too many are waiting', { rule: alert.rule });
				return;
			}
			this.waiting.push({ key: alert.key, raised_at: alert.raised_at, rule: alert.rule, destination });
			if (!this.sending) void this.drain();
		} catch (e) {
			this.log.warn('alert notification could not be queued', { rule: alert.rule, err: errString(e) });
		}
	};

	stop(): void {
		this.waiting = [];
		this.ac.abort();
	}

	private async drain(): Promise<void> {
		for (let item = this.waiting.shift(); item; item = this.waiting.shift()) {
			this.sending = item;
			try {
				// Never forward queued alerts to a replacement topic. Respect a stricter minimum too.
				const target = getNotificationTarget(this.db);
				if (!target || notificationDestination(this.db) !== item.destination) continue;
				// A restore can replace an alert while it waits. Send only the same, still-active occurrence.
				const current = getAlertByKey(this.db, item.key);
				if (
					!current ||
					current.raised_at !== item.raised_at ||
					current.acked_at !== null ||
					current.cleared_at !== null
				)
					continue;
				const { title, detail, severity } = current;
				if (RANK[severity] < RANK[target.minSeverity]) continue;
				await this.post(target.url, { title, body: detail || title, severity }, this.ac.signal);
				this.delivery.ok();
			} catch (e) {
				if (!this.ac.signal.aborted) this.delivery.fail(e, { rule: item.rule });
			}
		}
		this.sending = undefined;
	}
}
