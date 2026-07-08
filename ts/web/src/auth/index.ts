// Access control for the web service.
//
// Two ways in:
//   • Browser session — POST /api/auth/login with username+password sets a
//     signed, HttpOnly cookie. The cookie is a stateless HMAC token, so there
//     is no session store to keep (a restart with a fresh secret logs everyone
//     out, which is fine for a single-user homelab app).
//   • Bearer / API token — passed as `Authorization: Bearer <token>` or
//     `X-API-Key: <token>`. Meant for scripts and programmatic access; bypasses
//     the login flow entirely. Two flavours are accepted: the static API_TOKEN
//     env var, and DB-backed keys minted from the Settings page (looked up via
//     the optional `verifyApiKey` hook wired in by index.ts).
//
// Auth is only ENFORCED when credentials are configured (AUTH_USERNAME +
// AUTH_PASSWORD/AUTH_PASSWORD_HASH). With nothing set the server runs open and
// logs a loud warning, so local dev and the design-sync loop keep working.
// See docs/AUTH.md.

import type { Context, Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

export const SESSION_COOKIE = 'sw_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export type AuthConfig = {
	enabled: boolean;
	username: string;
	passwordHash: string | null; // argon2 hash, resolved at startup
	apiToken: string | null;
	secret: CryptoKey;
	cookieSecure: boolean;
	// Optional DB-backed API-key verifier. Returns a principal string on a match,
	// null otherwise. Wired in by index.ts (which owns the DB); left unset in unit
	// tests and when there is no DB, in which case only API_TOKEN/cookies apply.
	verifyApiKey?: (token: string) => string | null;
};

const enc = new TextEncoder();

function b64urlEncode(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('base64url');
}
function b64urlDecode(s: string): Uint8Array {
	return new Uint8Array(Buffer.from(s, 'base64url'));
}

// Constant-time-ish string compare. The loop runs over the caller-supplied
// value `a`, so its duration tracks the length of the attacker's input, not the
// secret `b`; a length mismatch is folded into `diff` rather than short-circuited,
// so it never leaks the secret's length via an early return.
function timingSafeEqual(a: string, b: string): boolean {
	const ab = enc.encode(a);
	const bb = enc.encode(b);
	let diff = ab.length ^ bb.length;
	for (let i = 0; i < ab.length; i++) diff |= ab[i]! ^ (bb[i] ?? 0);
	return diff === 0;
}

async function importHmacKey(raw: string): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', enc.encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// Builds the auth config from the environment, hashing a plaintext password
// once at startup. Call this before constructing the app.
export async function initAuth(env: NodeJS.ProcessEnv = process.env): Promise<AuthConfig> {
	const username = (env.AUTH_USERNAME ?? '').trim();
	const plaintext = env.AUTH_PASSWORD ?? '';
	const providedHash = (env.AUTH_PASSWORD_HASH ?? '').trim();
	const apiToken = (env.API_TOKEN ?? '').trim() || null;

	let passwordHash: string | null = null;
	if (providedHash) passwordHash = providedHash;
	else if (plaintext) passwordHash = await Bun.password.hash(plaintext);

	// Auth turns on with either a full login (username + password) or an API
	// token — a token alone is enough to lock the port down for scripted access.
	const enabled = Boolean((username && passwordHash) || apiToken);

	// Stable signing secret keeps sessions valid across restarts. If unset we
	// generate a random one (sessions then drop on restart — acceptable default).
	const secretRaw = (env.AUTH_SECRET ?? '').trim() || crypto.randomUUID() + crypto.randomUUID();
	const secret = await importHmacKey(secretRaw);

	const cookieSecure = (env.AUTH_COOKIE_SECURE ?? '').toLowerCase() === 'true';

	if (!enabled) {
		console.warn(
			'⚠  AUTH DISABLED — no AUTH_USERNAME/AUTH_PASSWORD set. The web UI and API ' +
				'are open to anyone who can reach this port. Set credentials before exposing it. (see #31)',
		);
	} else {
		const parts: string[] = [];
		if (username && passwordHash) parts.push(`user "${username}"`);
		if (apiToken) parts.push('API token');
		console.log(`auth enabled (${parts.join(' + ')})`);
	}

	return { enabled, username, passwordHash, apiToken, secret, cookieSecure };
}

// Verifies a login attempt. The argon2 verify always runs when a password is
// configured — regardless of whether the username matched — so response timing
// doesn't reveal whether the username exists.
export async function verifyCredentials(cfg: AuthConfig, username: string, password: string): Promise<boolean> {
	const userOk = timingSafeEqual(username, cfg.username);
	if (!cfg.passwordHash) return false;
	const passOk = await Bun.password.verify(password, cfg.passwordHash);
	return userOk && passOk;
}

type SessionPayload = { sub: string; exp: number };

async function sign(cfg: AuthConfig, data: Uint8Array): Promise<Uint8Array> {
	const sig = await crypto.subtle.sign('HMAC', cfg.secret, data);
	return new Uint8Array(sig);
}

// Mints a signed session token: base64url(payload).base64url(hmac).
export async function signSession(cfg: AuthConfig, username: string): Promise<string> {
	const payload: SessionPayload = {
		sub: username,
		exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
	};
	const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
	const sig = b64urlEncode(await sign(cfg, enc.encode(body)));
	return `${body}.${sig}`;
}

// Verifies a session token and returns the username, or null if invalid/expired.
export async function verifySession(cfg: AuthConfig, token: string): Promise<string | null> {
	const dot = token.indexOf('.');
	if (dot < 0) return null;
	const body = token.slice(0, dot);
	const sig = token.slice(dot + 1);
	let expected: Uint8Array;
	try {
		expected = await sign(cfg, enc.encode(body));
	} catch {
		return null;
	}
	let given: Uint8Array;
	try {
		given = b64urlDecode(sig);
	} catch {
		return null;
	}
	if (!crypto.subtle.verify) return null;
	// crypto.subtle.verify does constant-time comparison internally.
	const ok = await crypto.subtle.verify('HMAC', cfg.secret, given, enc.encode(body));
	if (!ok) return null;
	try {
		const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as SessionPayload;
		if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) return null;
		return typeof payload.sub === 'string' ? payload.sub : null;
	} catch {
		return null;
	}
}

export function setSessionCookie(c: Context, cfg: AuthConfig, token: string): void {
	setCookie(c, SESSION_COOKIE, token, {
		httpOnly: true,
		sameSite: 'Lax',
		secure: cfg.cookieSecure,
		path: '/',
		maxAge: SESSION_TTL_SECONDS,
	});
}

export function clearSessionCookie(c: Context): void {
	deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

function bearerToken(c: Context): string | null {
	const auth = c.req.header('authorization');
	if (auth && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
	const key = c.req.header('x-api-key');
	return key ? key.trim() : null;
}

// Resolves the current principal for a request, or null if unauthenticated.
// A bearer/API-key token wins over the session cookie: the static API_TOKEN
// first, then any DB-backed key.
export async function authenticate(c: Context, cfg: AuthConfig): Promise<string | null> {
	const token = bearerToken(c);
	if (token && cfg.apiToken && timingSafeEqual(token, cfg.apiToken)) return 'api-token';
	if (token && cfg.verifyApiKey) {
		const principal = cfg.verifyApiKey(token);
		if (principal) return principal;
	}
	const cookie = getCookie(c, SESSION_COOKIE);
	if (cookie) return await verifySession(cfg, cookie);
	return null;
}

// Fixed-window brute-force limiter for the login endpoint, keyed by client.
// Failed attempts count toward the limit; a successful login resets the bucket.
// In-memory only — fine for a single-instance homelab service.
export type LoginRateLimiter = {
	check(key: string): { allowed: boolean; retryAfterSeconds: number };
	recordFailure(key: string): void;
	reset(key: string): void;
};

export function createLoginRateLimiter({
	maxAttempts = 5,
	windowMs = 15 * 60 * 1000,
}: {
	maxAttempts?: number;
	windowMs?: number;
} = {}): LoginRateLimiter {
	const buckets = new Map<string, { count: number; resetAt: number }>();
	return {
		check(key) {
			const b = buckets.get(key);
			if (!b || Date.now() >= b.resetAt) {
				buckets.delete(key);
				return { allowed: true, retryAfterSeconds: 0 };
			}
			if (b.count >= maxAttempts) {
				return { allowed: false, retryAfterSeconds: Math.ceil((b.resetAt - Date.now()) / 1000) };
			}
			return { allowed: true, retryAfterSeconds: 0 };
		},
		recordFailure(key) {
			const now = Date.now();
			const b = buckets.get(key);
			if (!b || now >= b.resetAt) buckets.set(key, { count: 1, resetAt: now + windowMs });
			else b.count++;
		},
		reset(key) {
			buckets.delete(key);
		},
	};
}

// Hono middleware guarding everything it's mounted on. No-op when auth is
// disabled. Login/status endpoints must be mounted BEFORE this.
export function authMiddleware(cfg: AuthConfig) {
	return async (c: Context, next: Next) => {
		if (!cfg.enabled) return next();
		const user = await authenticate(c, cfg);
		if (!user) return c.json({ error: 'unauthorized' }, 401);
		return next();
	};
}
