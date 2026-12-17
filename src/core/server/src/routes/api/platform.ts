import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { ProbeClient, ProbePlatformCredential, ProbePlatformVerdict } from '../../poller/probe-client';
import { getPlatformStatus } from '../../db/queries/platform';
import { upsertConfig } from '../../db/queries/config';
import {
	REMEDY_HOST_ADMIN_KEY,
	REMEDY_HOST_ID_KEY,
	REMEDY_HOST_REVISION_KEY,
	remedyHostAdminValue,
} from '../../db/queries/remedyTarget';
import { errString, log } from '../../log';
import {
	savePlatformCredential,
	deletePlatformCredential,
	getPlatformCredential,
	PlatformCredentialError,
} from '../../db/queries/platformCredential';

// The TrueNAS platform credential (#242), behind the auth middleware. PUT
// accepts a key, GET returns everything about it except the key, and no route
// returns it. A PUT is validated against the live NAS before it is stored
// (#243) — see the `src/routes/api/platform.ts` row in src/core/server/AGENTS.md.
export const DEFAULT_PLATFORM_HOST = 'host.docker.internal';

export function platformRoutes(db: Database, probe?: ProbeClient | null) {
	const app = new Hono();

	app.get('/platform', async c => c.json(await getPlatformStatus(db, probe)));

	app.put('/platform/credential', async c => {
		let body: {
			host?: string;
			username?: string;
			api_key?: string;
			tls_skip_verify?: boolean;
			auth_mechanism?: string;
		};
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'invalid request body' }, 400);
		}

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return c.json({ error: 'invalid request body' }, 400);
		}
		for (const key of ['host', 'username', 'api_key', 'auth_mechanism'] as const) {
			if (body[key] !== undefined && typeof body[key] !== 'string') {
				return c.json({ error: `${key} must be a string` }, 400);
			}
		}
		if (body.tls_skip_verify !== undefined && typeof body.tls_skip_verify !== 'boolean') {
			return c.json({ error: 'tls_skip_verify must be a boolean' }, 400);
		}

		const candidate: ProbePlatformCredential = {
			// Blank is this NAS's default address; setup asks for one only when that fails.
			host: (typeof body?.host === 'string' ? body.host.trim() : '') || DEFAULT_PLATFORM_HOST,
			username: typeof body?.username === 'string' ? body.username.trim() : '',
			api_key: typeof body?.api_key === 'string' ? body.api_key : '',
			tls_skip_verify: body.tls_skip_verify ?? true,
			auth_mechanism: body.auth_mechanism ?? 'auto',
		};
		const verdict = await validate(probe, candidate);
		if (verdict && !verdict.ok) {
			return c.json({ error: verdict.message, code: verdict.code, privilege: verdict.privilege }, 400);
		}

		let credential;
		try {
			credential = savePlatformCredential(db, {
				host: candidate.host,
				username: candidate.username,
				apiKey: candidate.api_key,
				tlsSkipVerify: body.tls_skip_verify,
				mechanism: body.auth_mechanism,
			});
		} catch (e) {
			if (e instanceof PlatformCredentialError) return c.json({ error: e.message }, 400);
			throw e;
		}

		const hostId = verdict?.host_id?.trim().toLowerCase();
		upsertConfig(db, {
			[REMEDY_HOST_ID_KEY]: hostId && /^[0-9a-f]+$/.test(hostId) ? hostId : '',
			[REMEDY_HOST_ADMIN_KEY]: remedyHostAdminValue(credential.revision, verdict?.privilege?.full_admin === true),
			[REMEDY_HOST_REVISION_KEY]: String(credential.revision),
		});

		// Saved either way: the poll loop replays the credential every tick, so a
		// probe that is down right now picks it up on its own. `delivered` is what
		// separates "working now" from "will be working shortly" in the UI.
		const delivery = await deliver(db, probe);
		return c.json({ ok: true, credential, privilege: verdict?.privilege, key: verdict?.key, ...delivery });
	});

	// Forgetting has to reach the probe too: dropping only core's copy would
	// leave the probe authenticating with a key the operator believes is gone.
	// An all-empty credential is the probe's documented clear.
	app.delete('/platform/credential', async c => {
		if (!deletePlatformCredential(db)) return c.json({ error: 'no platform credential is stored' }, 404);
		const cleared = await clearOnProbe(probe);
		return c.json({ ok: true, ...cleared });
	});

	return app;
}

type Delivery = { delivered: boolean; probe_error?: string };

// Null when there is nothing to validate against. Storing unvalidated beats
// refusing a key the operator would then have no way to enter.
async function validate(
	probe: ProbeClient | null | undefined,
	candidate: ProbePlatformCredential,
): Promise<ProbePlatformVerdict | null> {
	if (!probe) return null;
	try {
		return await probe.validatePlatformCredential(candidate);
	} catch {
		return null;
	}
}

async function deliver(db: Database, probe?: ProbeClient | null): Promise<Delivery> {
	if (!probe) return { delivered: false, probe_error: 'no probe is configured' };
	const stored = getPlatformCredential(db);
	if (!stored) return { delivered: false, probe_error: 'the credential was removed before it could be installed' };
	return push(probe, {
		host: stored.host,
		username: stored.username,
		api_key: stored.apiKey,
		tls_skip_verify: stored.tlsSkipVerify,
		auth_mechanism: stored.mechanism,
	});
}

async function clearOnProbe(probe?: ProbeClient | null): Promise<Delivery> {
	if (!probe) return { delivered: false, probe_error: 'no probe is configured' };
	return push(probe, { host: '', username: '', api_key: '', tls_skip_verify: true, auth_mechanism: 'auto' });
}

async function push(probe: ProbeClient, body: ProbePlatformCredential): Promise<Delivery> {
	try {
		await probe.putPlatformCredential(body);
		return { delivered: true };
	} catch (e) {
		const probeError = errString(e);
		// Host only: the request carried the key. An empty host is the clear.
		if (body.host)
			log.warn('could not install the platform credential on the probe', { host: body.host, err: probeError });
		else log.warn('could not clear the platform credential on the probe', { err: probeError });
		return { delivered: false, probe_error: probeError };
	}
}
