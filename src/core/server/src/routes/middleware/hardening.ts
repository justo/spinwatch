import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

// Web-surface hardening for #491; the reasoning per rule is in docs/AUTH.md,
// "Browser protections".

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Routes that take a non-JSON or large body and enforce their own cap.
const UPLOAD_PATHS = new Set(['/api/maintenance/import']);

export const API_BODY_LIMIT_BYTES = 64 * 1024;

function sameOrigin(c: Context): boolean {
	// Computed by the browser from the URL it fetched, so it holds behind a proxy
	// that rewrites Host. 'none' is a user-initiated navigation.
	const site = c.req.header('sec-fetch-site');
	if (site) return site === 'same-origin' || site === 'none';

	// No Origin is a non-browser client (curl, a script with a token).
	const origin = c.req.header('origin');
	if (origin === undefined) return true;
	let source: URL;
	try {
		source = new URL(origin);
	} catch {
		return false; // includes the opaque origin "null"
	}
	if (source.protocol !== 'http:' && source.protocol !== 'https:') return false;
	const target = new URL(c.req.url);
	// Forwarded headers cannot be attached cross-origin without a preflight.
	const hosts = [forwarded(c, 'x-forwarded-host'), target.host].filter(h => h !== undefined);
	const proto = forwarded(c, 'x-forwarded-proto');
	// The request host pairs only with the forwarded scheme: target.origin would skip the scheme check.
	// With no X-Forwarded-Proto, a TLS proxy that keeps Host looks like plain http.
	const schemes = proto ? [proto] : target.protocol === 'http:' ? ['http', 'https'] : ['https'];
	return schemes.some(s => (s === 'http' || s === 'https') && hosts.some(h => originIs(source, `${s}://${h}`)));
}

// A chain of proxies sends a comma-separated list; the first entry is the client-facing one.
function forwarded(c: Context, name: string): string | undefined {
	return c.req.header(name)?.split(',')[0]?.trim().toLowerCase() || undefined;
}

function originIs(source: URL, candidate: string): boolean {
	try {
		return source.origin === new URL(candidate).origin;
	} catch {
		return false;
	}
}

function hasBody(c: Context): boolean {
	const len = c.req.header('content-length');
	if (len !== undefined) return Number(len) > 0;
	return c.req.raw.body !== null;
}

// Refuses a cross-origin write, and a body that could ride a request without a
// CORS preflight (text/plain, form-encoded).
export function originGuard(): MiddlewareHandler {
	return async (c, next) => {
		if (SAFE_METHODS.has(c.req.method)) return next();
		if (!sameOrigin(c)) return c.json({ error: 'cross-origin request refused' }, 403);
		if (hasBody(c) && !UPLOAD_PATHS.has(c.req.path)) {
			const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
			if (type !== 'application/json') return c.json({ error: 'expected Content-Type: application/json' }, 415);
		}
		return next();
	};
}

export function apiBodyLimit(): MiddlewareHandler {
	const limit = bodyLimit({
		maxSize: API_BODY_LIMIT_BYTES,
		onError: c => c.json({ error: 'request body too large' }, 413),
	});
	return async (c, next) => (UPLOAD_PATHS.has(c.req.path) ? next() : limit(c, next));
}

// Google Fonts is the only third-party origin the UI loads (index.html).
// react-tooltip injects its stylesheet as a <style> element, hence inline styles;
// scripts stay 'self' only, which is what stops an injection running.
export const CONTENT_SECURITY_POLICY = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
	"font-src 'self' https://fonts.gstatic.com",
	"img-src 'self' data:",
	"connect-src 'self'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join('; ');

export function securityHeaders(): MiddlewareHandler {
	return async (c, next) => {
		await next();
		const h = c.res.headers;
		h.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
		h.set('X-Frame-Options', 'DENY');
		h.set('X-Content-Type-Options', 'nosniff');
		h.set('Referrer-Policy', 'no-referrer');
		if (c.req.path.startsWith('/api/') && !h.has('Cache-Control')) h.set('Cache-Control', 'no-store');
	};
}
