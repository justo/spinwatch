import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { apiErrorHandler } from './errors';
import { API_BODY_LIMIT_BYTES, apiBodyLimit, originGuard, securityHeaders } from './hardening';

function makeApp() {
	const app = new Hono();
	app.onError(apiErrorHandler);
	app.use('*', securityHeaders());
	app.use('/api/*', originGuard());
	app.use('/api/*', apiBodyLimit());
	app.post('/api/keys', async c => {
		const len = (await c.req.text()).length;
		return c.json({ ok: true, len }, 201);
	});
	app.post('/api/control/sleep/1', c => c.json({ ok: true }));
	app.post('/api/maintenance/import', async c => c.json({ len: (await c.req.arrayBuffer()).byteLength }));
	app.get('/api/boom', () => {
		throw new Error('SQLITE_ERROR: no such table /home/someone/secret');
	});
	app.get('/api/stream', c =>
		c.body('data: x\n\n', 200, { 'Cache-Control': 'no-cache', 'Content-Type': 'text/event-stream' }),
	);
	app.get('/', c => c.html('<!doctype html>'));
	return app;
}

const post = (path: string, headers: Record<string, string>, body?: string) =>
	makeApp().fetch(new Request(`http://nas.example:7070${path}`, { method: 'POST', headers, body }));

describe('cross-origin writes are refused (#491)', () => {
	test('a foreign Origin with a text/plain body, as a page on another port sends it', async () => {
		const res = await post('/api/keys', { Origin: 'http://nas.example:8080', 'Content-Type': 'text/plain' }, '{}');
		expect(res.status).toBe(403);
	});

	test('Sec-Fetch-Site same-site is another port on the same host, and is refused', async () => {
		const res = await post('/api/control/sleep/1', { 'Sec-Fetch-Site': 'same-site' });
		expect(res.status).toBe(403);
	});

	test('the opaque origin "null" is refused', async () => {
		expect((await post('/api/control/sleep/1', { Origin: 'null' })).status).toBe(403);
	});

	test('the app itself, by Origin or Sec-Fetch-Site, is let through', async () => {
		expect((await post('/api/control/sleep/1', { Origin: 'http://nas.example:7070' })).status).toBe(200);
		expect((await post('/api/control/sleep/1', { 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
	});

	test('the fallback compares schemes as well as host and port', async () => {
		const app = makeApp();
		for (const origin of ['http://nas.example:7070', 'ftp://nas.example:7070']) {
			const res = await app.request('https://nas.example:7070/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: origin },
			});
			expect(res.status).toBe(403);
		}
		expect(
			(
				await app.request('https://nas.example/api/control/sleep/1', {
					method: 'POST',
					headers: { Origin: 'https://nas.example:443' },
				})
			).status,
		).toBe(200);
	});

	test('the fallback uses the forwarded scheme and host behind a proxy', async () => {
		const app = makeApp();
		for (const [origin, status] of [
			['https://nas.example', 200],
			['http://nas.example:443', 403],
			['http://core:3000', 403],
		] as const) {
			const res = await app.request('http://core:3000/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: origin, 'X-Forwarded-Host': 'nas.example:443', 'X-Forwarded-Proto': 'https' },
			});
			expect(res.status).toBe(status);
		}
	});

	test('a TLS proxy may preserve Host and forward only the scheme', async () => {
		for (const [origin, status] of [
			['https://nas.example', 200],
			['http://nas.example', 403],
			['https://other.example', 403],
		] as const) {
			const res = await makeApp().request('http://nas.example/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: origin, 'X-Forwarded-Proto': 'https' },
			});
			expect(res.status).toBe(status);
		}
	});

	test('chained proxies send lists, and the first entry is the public one', async () => {
		for (const [headers, status] of [
			[{ 'X-Forwarded-Proto': 'https, http', 'X-Forwarded-Host': 'nas.example, core:3000' }, 200],
			[{ 'X-Forwarded-Proto': 'HTTPS', 'X-Forwarded-Host': 'NAS.example' }, 200],
			[{ 'X-Forwarded-Proto': 'http, https', 'X-Forwarded-Host': 'nas.example' }, 403],
		] as const) {
			const res = await makeApp().request('http://core:3000/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: 'https://nas.example', ...headers },
			});
			expect(res.status).toBe(status);
		}
	});

	test('a TLS proxy that keeps Host and sends no forwarded scheme still works', async () => {
		for (const [origin, status] of [
			['https://nas.example', 200],
			['http://nas.example', 200],
			['https://other.example', 403],
		] as const) {
			const res = await makeApp().request('http://nas.example/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: origin },
			});
			expect(res.status).toBe(status);
		}
	});

	test('an empty forwarded header counts as missing', async () => {
		const res = await post('/api/control/sleep/1', {
			Origin: 'http://nas.example:7070',
			'X-Forwarded-Host': '',
			'X-Forwarded-Proto': ' ',
		});
		expect(res.status).toBe(200);
	});

	test('the request host is accepted with the forwarded scheme, never its own', async () => {
		for (const [origin, status] of [
			['https://nas.example', 200],
			['http://nas.example', 403],
		] as const) {
			const res = await makeApp().request('http://nas.example/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: origin, 'X-Forwarded-Host': '_', 'X-Forwarded-Proto': 'https' },
			});
			expect(res.status).toBe(status);
		}
	});

	test('Sec-Fetch-Site same-origin wins over a Host a proxy rewrote', async () => {
		const res = await makeApp().fetch(
			new Request('http://core:3000/api/control/sleep/1', {
				method: 'POST',
				headers: { Origin: 'https://nas.example', 'Sec-Fetch-Site': 'same-origin' },
			}),
		);
		expect(res.status).toBe(200);
	});

	test('a client sending no Origin (a script with a token) is unaffected', async () => {
		expect((await post('/api/control/sleep/1', {})).status).toBe(200);
	});

	test('a body must be JSON, so no write rides a request without a preflight', async () => {
		const res = await post('/api/keys', { 'Content-Type': 'text/plain' }, '{"name":"x"}');
		expect(res.status).toBe(415);
		const ok = await post('/api/keys', { 'Content-Type': 'application/json; charset=utf-8' }, '{"name":"x"}');
		expect(ok.status).toBe(201);
	});

	test('a bodiless write needs no Content-Type', async () => {
		expect((await post('/api/control/sleep/1', {})).status).toBe(200);
	});

	test('the import keeps its multipart body', async () => {
		const res = await post('/api/maintenance/import', { 'Content-Type': 'multipart/form-data; boundary=x' }, 'abc');
		expect(res.status).toBe(200);
	});
});

describe('request bodies are capped (#491)', () => {
	test('a body past the limit is refused', async () => {
		const big = JSON.stringify({ password: 'x'.repeat(API_BODY_LIMIT_BYTES) });
		expect((await post('/api/keys', { 'Content-Type': 'application/json' }, big)).status).toBe(413);
	});

	test('the import is exempt and keeps its own cap', async () => {
		const big = 'x'.repeat(API_BODY_LIMIT_BYTES * 2);
		const res = await post('/api/maintenance/import', { 'Content-Type': 'multipart/form-data; boundary=x' }, big);
		expect(((await res.json()) as { len: number }).len).toBe(big.length);
	});
});

describe('response headers (#491)', () => {
	test('every response carries the policy, and the page cannot be framed', async () => {
		const res = await makeApp().fetch(new Request('http://nas.example:7070/'));
		const csp = res.headers.get('Content-Security-Policy') ?? '';
		expect(csp).toContain("default-src 'self'");
		expect(csp).not.toContain('http');
		expect(csp).toContain("frame-ancestors 'none'");
		expect(res.headers.get('X-Frame-Options')).toBe('DENY');
		expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
		expect(res.headers.get('Cache-Control')).toBeNull();
	});

	test('API answers are not cached, and a route that sets its own Cache-Control keeps it', async () => {
		const app = makeApp();
		const res = await app.fetch(new Request('http://nas.example:7070/api/boom'));
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		const sse = await app.fetch(new Request('http://nas.example:7070/api/stream'));
		expect(sse.headers.get('Cache-Control')).toBe('no-cache');
	});
});

describe('errors (#491)', () => {
	test('an unexpected 500 says nothing about its cause', async () => {
		const res = await makeApp().fetch(new Request('http://nas.example:7070/api/boom'));
		expect(res.status).toBe(500);
		const text = await res.text();
		expect(text).not.toContain('SQLITE');
		expect(text).not.toContain('/home/');
	});
});
