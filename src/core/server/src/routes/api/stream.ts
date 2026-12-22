import { STREAM_PING_MS } from '@spinwatch/shared';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { type AuthConfig, resolvePrincipal } from '../../auth';
import type { EventStream } from '../../stream';

const PING_MS = STREAM_PING_MS;
// A client with writes outstanding and none completed for this many pings has stopped reading.
const STALL_PINGS = 2;
// A hard bound on what one client may hold, whatever the clock says.
export const MAX_PENDING_WRITES = 10_000;

// Auth is checked at connect by the middleware, then again on every ping, so a
// stream ends within one ping of logout, a password change, expiry or key revocation.
export function streamRoutes(stream: EventStream, auth?: AuthConfig, pingMs = PING_MS) {
	const app = new Hono();

	app.get('/stream', c =>
		sseResponse(
			c,
			send => {
				const unsub = stream.subscribe(send);
				// Bun holds the headers until the first byte, so a quiet stream would not open until the periodic ping.
				send('ping', pingData());
				return unsub;
			},
			auth,
			pingMs,
		),
	);

	return app;
}

const pingData = () => ({ ts: Math.floor(Date.now() / 1000) });

type Subscribe = (send: (event: string, data: unknown) => void) => () => void;

export function sseResponse(c: Context, subscribe: Subscribe, auth?: AuthConfig, pingMs = PING_MS): Response {
	const enc = new TextEncoder();
	const signal = c.req.raw.signal;
	let closed = false;
	let waiting = false;
	let queue: Uint8Array[] = [];
	let head = 0;
	let lastProgress = Date.now();
	let controller: ReadableStreamDefaultController<Uint8Array>;
	const cleanup = () => {
		if (closed) return;
		closed = true;
		unsub();
		clearInterval(ping);
		signal.removeEventListener('abort', close);
		queue = [];
	};
	const close = () => {
		if (closed) return;
		cleanup();
		controller.close();
	};
	// A stalled client gets an abort: a graceful close waits on a socket it never drains.
	const drop = () => {
		if (closed) return;
		cleanup();
		controller.error(new Error('event stream client stopped reading'));
	};
	const readable = new ReadableStream<Uint8Array>(
		{
			start(c) {
				controller = c;
			},
			pull(c) {
				if (head === queue.length) {
					waiting = true;
					return;
				}
				c.enqueue(queue[head++]!);
				lastProgress = Date.now();
				if (head === queue.length || head >= 1024) {
					queue = queue.slice(head);
					head = 0;
				}
			},
			cancel: cleanup,
		},
		{ highWaterMark: 0 },
	);
	const send = (event: string, data: unknown) => {
		if (closed) return;
		if (queue.length - head >= MAX_PENDING_WRITES) return drop();
		const chunk = enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		if (waiting) {
			waiting = false;
			controller.enqueue(chunk);
			lastProgress = Date.now();
		} else {
			if (head === queue.length) lastProgress = Date.now();
			queue.push(chunk);
		}
	};
	const unsub = subscribe(send);
	const ping = setInterval(async () => {
		if (head < queue.length && Date.now() - lastProgress > pingMs * STALL_PINGS) return drop();
		if (auth && !(await stillAuthorised(c, auth))) return close();
		send('ping', pingData());
	}, pingMs);
	if (signal.aborted) close();
	else signal.addEventListener('abort', close, { once: true });
	return new Response(readable, {
		headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
	});
}

async function stillAuthorised(c: Context, auth: AuthConfig): Promise<boolean> {
	try {
		return (await resolvePrincipal(c, auth)) !== null;
	} catch {
		return false;
	}
}
