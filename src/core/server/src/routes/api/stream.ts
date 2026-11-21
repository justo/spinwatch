import { Hono } from 'hono';
import type { Context } from 'hono';
import { type AuthConfig, resolvePrincipal } from '../../auth';
import type { EventStream } from '../../stream';

const PING_MS = 30_000;
// A client with writes outstanding and none completed for this many pings has stopped reading.
const STALL_PINGS = 2;
// A hard bound on what one client may hold, whatever the clock says.
export const MAX_PENDING_WRITES = 10_000;

// Auth is checked at connect by the middleware, then again on every ping, so a
// stream ends within one ping of logout, a password change, expiry or key revocation.
export function streamRoutes(stream: EventStream, auth?: AuthConfig, pingMs = PING_MS) {
	const app = new Hono();

	app.get('/stream', c => {
		const { readable, writable } = new TransformStream();
		const writer = writable.getWriter();
		const enc = new TextEncoder();
		let closed = false;
		let pending = 0;
		let lastProgress = Date.now();
		// abort, not close: close queues behind the backlog a stalled client never drains.
		const close = () => {
			if (closed) return;
			closed = true;
			unsub();
			clearInterval(ping);
			writer.abort().catch(() => {});
		};
		const send = (event: string, data: unknown) => {
			if (closed) return;
			if (pending >= MAX_PENDING_WRITES) return close();
			const chunk = enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
			if (pending === 0) lastProgress = Date.now();
			pending++;
			writer.write(chunk).then(() => {
				pending--;
				lastProgress = Date.now();
			}, close);
		};
		const unsub = stream.subscribe(send);
		const ping = setInterval(async () => {
			if (pending > 0 && Date.now() - lastProgress > pingMs * STALL_PINGS) return close();
			if (auth && !(await stillAuthorised(c, auth))) return close();
			send('ping', { ts: Math.floor(Date.now() / 1000) });
		}, pingMs);
		c.req.raw.signal.addEventListener('abort', close);
		return new Response(readable, {
			headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
		});
	});

	return app;
}

async function stillAuthorised(c: Context, auth: AuthConfig): Promise<boolean> {
	try {
		return (await resolvePrincipal(c, auth)) !== null;
	} catch {
		return false;
	}
}
