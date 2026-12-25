// Access control for the web service — see docs/AUTH.md for the full model.
//
// Two ways in: a browser session (an HMAC-signed cookie naming a row in the
// `sessions` table, so signing out ends only that browser) and a bearer token,
// either the static API_TOKEN or a DB-backed key minted from Settings.
//
// Auth is mandatory (#243). The admin account lives in the database, so until
// one exists every route but setup is closed — a bearer token cannot reach the
// app ahead of the operator who is meant to claim it.
// Sessions are long-lived by design on a homelab box, and survive a redeploy
// because the signing secret is persisted.

import type { Context, Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AdminAccount } from '../db/queries/adminAccount';
import type { TokenAccess } from '../db/queries/apiKeys';
import type { SessionStore } from '../db/queries/sessions';
import { log } from '../log';

export const SESSION_COOKIE = 'sw_session';
const DEFAULT_SESSION_TTL_DAYS = 30;
const MAX_SESSION_TTL_DAYS = 365;

export type AuthConfig = {
	// Read on every request, not captured at startup: setup creates the account
	// while the server is already running, and AUTH_RESET deletes it.
	account: () => AdminAccount | null;
	apiToken: string | null;
	// API_TOKEN_ACCESS=write grants the static token writes; read-only otherwise (#496).
	apiTokenAccess: TokenAccess;
	secret: CryptoKey;
	sessionTtlSeconds: number;
	cookieSecure: boolean;
	// Optional DB-backed API-key verifier. Returns a principal string on a match,
	// null otherwise. Wired in by index.ts (which owns the DB); left unset in unit
	// tests and when there is no DB, in which case only API_TOKEN/cookies apply.
	verifyApiKey?: (token: string) => { principal: string; access: TokenAccess } | null;
	// Unset only without a DB (most unit tests), where a cookie cannot be revoked.
	sessions?: SessionStore;
};

export type Principal = { name: string; kind: 'session' | 'token'; access: TokenAccess };

const enc = new TextEncoder();

function b64urlEncode(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('base64url');
}
function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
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

// Clamped to [1, 365] days so a typo cannot mint a session that never expires,
// or one that expires instantly.
export function resolveSessionTtlSeconds(raw: string | undefined): number {
	const days = parseFloat((raw ?? '').trim());
	if (!Number.isFinite(days) || days <= 0) {
		if ((raw ?? '').trim())
			log.warn('ignoring invalid AUTH_SESSION_TTL_DAYS', { value: raw, using_days: DEFAULT_SESSION_TTL_DAYS });
		return DEFAULT_SESSION_TTL_DAYS * 24 * 60 * 60;
	}
	return Math.round(Math.min(days, MAX_SESSION_TTL_DAYS) * 24 * 60 * 60);
}

export type InitAuthOptions = {
	// Supplies a signing secret that outlives the process — the DB-backed one
	// wired in by index.ts. Only consulted when AUTH_SECRET is unset. Left
	// unset in unit tests and when there is no DB.
	loadPersistedSecret?: () => string;
	// Defaults to "none", which puts a DB-less server (and most unit tests) in
	// the pre-setup state.
	loadAccount?: () => AdminAccount | null;
	sessions?: SessionStore;
	// Core is serving HTTPS itself, which makes Secure the default cookie.
	tls?: boolean;
};

// Explicit true/false wins; unset follows whether core terminates TLS.
export function resolveCookieSecure(raw: string | undefined, tls: boolean): boolean {
	const v = (raw ?? '').trim().toLowerCase();
	if (v === 'true') return true;
	if (v === 'false') return false;
	return tls;
}

export async function initAuth(
	env: NodeJS.ProcessEnv = process.env,
	{ loadPersistedSecret, loadAccount, sessions, tls = false }: InitAuthOptions = {},
): Promise<AuthConfig> {
	const apiToken = (env.API_TOKEN ?? '').trim() || null;
	const apiTokenAccess: TokenAccess = (env.API_TOKEN_ACCESS ?? '').trim().toLowerCase() === 'write' ? 'write' : 'read';
	const account = loadAccount ?? (() => null);

	// Stable signing secret keeps sessions valid across restarts, container
	// replacements and redeploys. Three sources, in order: AUTH_SECRET, a secret
	// persisted in the DB (generated once, lives on the data volume), and — only
	// when there is no DB at all — a random per-boot value that drops sessions on
	// restart.
	let secretRaw = (env.AUTH_SECRET ?? '').trim();
	let secretSource = 'AUTH_SECRET';
	if (!secretRaw && loadPersistedSecret) {
		try {
			secretRaw = loadPersistedSecret().trim();
			secretSource = 'database';
		} catch (err) {
			log.warn('could not load the persisted session secret', { err });
		}
	}
	if (!secretRaw) {
		secretRaw = crypto.randomUUID() + crypto.randomUUID();
		secretSource = 'random (sessions drop on restart)';
	}
	const secret = await importHmacKey(secretRaw);

	const sessionTtlSeconds = resolveSessionTtlSeconds(env.AUTH_SESSION_TTL_DAYS);
	const cookieSecure = resolveCookieSecure(env.AUTH_COOKIE_SECURE, tls);

	const existing = account();
	if (existing) {
		log.info('auth enabled', {
			user: existing.username,
			api_token: apiToken === null ? 'none' : apiTokenAccess,
			session_days: Math.round(sessionTtlSeconds / 86400),
			secret_source: secretSource,
		});
	} else {
		log.info('no admin account yet; every route but first-run setup is closed');
	}

	return { account, apiToken, apiTokenAccess, secret, sessionTtlSeconds, cookieSecure, sessions };
}

// While this holds, nothing but /api/setup/* and the SPA bundle is reachable.
export function setupRequired(cfg: AuthConfig): boolean {
	return cfg.account() === null;
}

// The argon2 verify always runs when an account exists, whether or not the
// username matched, so response timing cannot reveal the admin's name.
export async function verifyCredentials(cfg: AuthConfig, username: string, password: string): Promise<boolean> {
	const account = cfg.account();
	if (!account) return false;
	const userOk = timingSafeEqual(username, account.username);
	const passOk = await Bun.password.verify(password, account.passwordHash);
	return userOk && passOk;
}

type SessionPayload = { sub: string; exp: number; sid?: string };

async function sign(cfg: AuthConfig, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
	const sig = await crypto.subtle.sign('HMAC', cfg.secret, data);
	return new Uint8Array(sig);
}

// base64url(payload).base64url(hmac)
export async function signSession(cfg: AuthConfig, username: string): Promise<string> {
	const exp = Math.floor(Date.now() / 1000) + cfg.sessionTtlSeconds;
	const payload: SessionPayload = { sub: username, exp, sid: cfg.sessions?.create(exp) };
	const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
	const sig = b64urlEncode(await sign(cfg, enc.encode(body)));
	return `${body}.${sig}`;
}

// Returns the username, or null when the token is invalid or expired.
// With a store, a cookie with no session id (issued before #492) is refused.
export async function verifySession(cfg: AuthConfig, token: string): Promise<string | null> {
	return (await liveSession(cfg, token))?.sub ?? null;
}

async function liveSession(cfg: AuthConfig, token: string): Promise<{ sub: string; sid?: string } | null> {
	const session = await readSession(cfg, token);
	if (!session) return null;
	if (cfg.sessions && !(session.sid && cfg.sessions.exists(session.sid))) return null;
	return session;
}

// Ends this cookie's session alone. A forged or expired cookie ends nothing.
export async function endSession(cfg: AuthConfig, token: string): Promise<void> {
	const sid = (await readSession(cfg, token))?.sid;
	if (sid) cfg.sessions?.end(sid);
}

async function readSession(cfg: AuthConfig, token: string): Promise<{ sub: string; sid?: string } | null> {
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
	let given: Uint8Array<ArrayBuffer>;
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
		if (typeof payload.sub !== 'string') return null;
		return { sub: payload.sub, sid: typeof payload.sid === 'string' ? payload.sid : undefined };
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
		maxAge: cfg.sessionTtlSeconds,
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
	return (await resolvePrincipal(c, cfg))?.name ?? null;
}

export async function resolvePrincipal(c: Context, cfg: AuthConfig): Promise<Principal | null> {
	// A token must not reach the app before an admin exists — that is the hole
	// first-run setup closes.
	const account = cfg.account();
	if (!account) return null;
	const token = bearerToken(c);
	if (token && cfg.apiToken && timingSafeEqual(token, cfg.apiToken)) {
		return { name: 'api-token', kind: 'token', access: cfg.apiTokenAccess };
	}
	if (token && cfg.verifyApiKey) {
		const key = cfg.verifyApiKey(token);
		if (key) return { name: key.principal, kind: 'token', access: key.access };
	}
	const name = await sessionUser(c, cfg, account);
	return name ? { name, kind: 'session', access: 'write' } : null;
}

// The cookie alone, ignoring any bearer token: for routes a token must never reach.
export async function authenticateSession(
	c: Context,
	cfg: AuthConfig,
): Promise<{ username: string; id: string } | null> {
	const account = cfg.account();
	const cookie = getCookie(c, SESSION_COOKIE);
	if (!account || !cookie) return null;
	const session = await liveSession(cfg, cookie);
	if (!cfg.sessions || !session?.sid || session.sub !== account.username) return null;
	return { username: session.sub, id: session.sid };
}

async function sessionUser(c: Context, cfg: AuthConfig, account: AdminAccount): Promise<string | null> {
	const cookie = getCookie(c, SESSION_COOKIE);
	if (!cookie) return null;
	const sub = await verifySession(cfg, cookie);
	return sub && sub === account.username ? sub : null;
}

// Pending checks consume slots too, so concurrent requests cannot outrun the limit.
export type LoginRateLimiter = {
	reserve(
		key: string,
	): { allowed: false; retryAfterSeconds: number } | { allowed: true; finish(success: boolean): boolean };
	tracked(): number;
};

export function createLoginRateLimiter({
	maxAttempts = 5,
	windowMs = 15 * 60 * 1000,
}: {
	maxAttempts?: number;
	windowMs?: number;
} = {}): LoginRateLimiter {
	const buckets = new Map<string, { failures: number; pending: number; resetAt: number }>();
	let sweptAt = 0;
	return {
		tracked: () => buckets.size,
		reserve(key) {
			const now = Date.now();
			// One entry per address that ever failed would otherwise live forever.
			if (now - sweptAt >= Math.min(windowMs, 60_000)) {
				sweptAt = now;
				for (const [k, v] of buckets) if (now >= v.resetAt && v.pending === 0) buckets.delete(k);
			}
			let b = buckets.get(key);
			if (!b || now >= b.resetAt) {
				b = { failures: 0, pending: 0, resetAt: now + windowMs };
				buckets.set(key, b);
			}
			if (b.failures + b.pending >= maxAttempts) {
				return { allowed: false, retryAfterSeconds: Math.ceil((b.resetAt - now) / 1000) };
			}
			const bucket = b;
			bucket.pending++;
			let finished = false;
			return {
				allowed: true,
				// True only on the failure that completes a lockout.
				finish(success) {
					if (finished) return false;
					finished = true;
					bucket.pending--;
					// A late result must not reset or charge a newer window.
					if (buckets.get(key) !== bucket || Date.now() >= bucket.resetAt) return false;
					if (success) {
						bucket.failures = 0;
						if (bucket.pending === 0) buckets.delete(key);
						return false;
					}
					bucket.failures++;
					return bucket.failures === maxAttempts;
				},
			};
		},
	};
}

// Route files type their app as `new Hono<{ Variables: AuthVars }>()` to read
// `c.get('principal')` type-safely. Optional: the middleware only sets it when
// auth is on.
export type AuthVars = { principal?: string };

// Whatever a token's access, these stay with a signed-in browser: the TrueNAS
// keys and remedy actions, the notification topic, database maintenance, and minting tokens (#496).
const SESSION_ONLY_PATHS = ['/api/keys', '/api/maintenance/'];
const SESSION_ONLY_WRITES = [
	'/api/platform/credential',
	'/api/remedies/',
	'/api/enhanced-tracing',
	'/api/notifications',
];
const READ_METHODS = new Set(['GET', 'HEAD']);

const under = (path: string, prefixes: string[]) =>
	prefixes.some(p => path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`));

// Null when the principal may make this request, else why not.
export function tokenRefusal(p: Principal, method: string, path: string): string | null {
	if (p.kind === 'session') return null;
	if (under(path, SESSION_ONLY_PATHS)) return 'this needs a signed-in browser session, not an API token';
	if (READ_METHODS.has(method)) return null;
	if (under(path, SESSION_ONLY_WRITES)) return 'this needs a signed-in browser session, not an API token';
	if (p.access !== 'write') return 'this API token is read-only';
	return null;
}

// Login, status and setup endpoints must be mounted BEFORE this.
export function authMiddleware(cfg: AuthConfig) {
	return async (c: Context<{ Variables: AuthVars }>, next: Next) => {
		if (setupRequired(cfg)) return c.json({ error: 'setup required', setup_required: true }, 401);
		const principal = await resolvePrincipal(c, cfg);
		if (!principal) return c.json({ error: 'unauthorized' }, 401);
		const refused = tokenRefusal(principal, c.req.method, c.req.path);
		if (refused) return c.json({ error: refused }, 403);
		c.set('principal', principal.name);
		return next();
	};
}
