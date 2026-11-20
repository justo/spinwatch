import { Hono } from 'hono';
import type { Context } from 'hono';
import { type AuthConfig, resolvePrincipal } from '../../auth';
import type { EventStream } from '../../stream';

const PING_MS = 30_000;
// A client this many events behind has stalled; dropping it bounds the buffer, and EventSource reconnects.
export const MAX_QUEUED_EVENTS = 512;

// Auth is checked at connect by the middleware, then again on every ping, so a
// stream ends within one ping of logout, a password change, expiry or key revocation.
export function streamRoutes(stream: EventStream, auth?: AuthConfig, pingMs = PING_MS) {
	const app = new Hono();

	app.get('/stream', c => {
		const { readable, writable } = new TransformStream();
		const writer = writable.getWriter();
		const enc = new TextEncoder();
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			unsub();
			clearInterval(ping);
			writer.close().catch(() => {});
		};
		const send = (event: string, data: unknown) => {
			if (closed) return;
			if ((writer.desiredSize ?? 0) < -MAX_QUEUED_EVENTS) return close();
			writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)).catch(close);
		};
		const unsub = stream.subscribe(send);
		const ping = setInterval(async () => {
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
