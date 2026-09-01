import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { ProbeClient } from '../../poller/probe-client';
import { getPlatformStatus } from '../../db/queries/platform';
import {
	savePlatformCredential,
	deletePlatformCredential,
	getPlatformCredential,
	PlatformCredentialError,
} from '../../db/queries/platformCredential';

// The TrueNAS platform credential (#242), behind the auth middleware. PUT
// accepts a key, GET returns everything about it except the key, and no route
// returns it. Connect-and-probe-the-roles validation is #243.
export function platformRoutes(db: Database, probe?: ProbeClient | null) {
	const app = new Hono();

	app.get('/platform', c => c.json(getPlatformStatus(db)));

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

		let credential;
		try {
			credential = savePlatformCredential(db, {
				host: body.host ?? '',
				username: body.username ?? '',
				apiKey: body.api_key ?? '',
				tlsSkipVerify: body.tls_skip_verify,
				mechanism: body.auth_mechanism,
			});
		} catch (e) {
			if (e instanceof PlatformCredentialError) return c.json({ error: e.message }, 400);
			throw e;
		}

		// Saved either way: the poll loop replays the credential every tick, so a
		// probe that is down right now picks it up on its own. `delivered` is what
		// separates "working now" from "will be working shortly" in the UI.
		const delivery = await deliver(db, probe);
		return c.json({ ok: true, credential, ...delivery });
	});

	// Stops the replay. The probe keeps the key it already holds until it
	// restarts — it has no route to unset one.
	app.delete('/platform/credential', c => {
		if (!deletePlatformCredential(db)) return c.json({ error: 'no platform credential is stored' }, 404);
		return c.json({ ok: true });
	});

	return app;
}

async function deliver(
	db: Database,
	probe?: ProbeClient | null,
): Promise<{ delivered: boolean; probe_error?: string }> {
	if (!probe) return { delivered: false, probe_error: 'no probe is configured' };
	const stored = getPlatformCredential(db);
	if (!stored) return { delivered: false, probe_error: 'the credential was removed before it could be installed' };
	try {
		await probe.putPlatformCredential({
			host: stored.host,
			username: stored.username,
			api_key: stored.apiKey,
			tls_skip_verify: stored.tlsSkipVerify,
			auth_mechanism: stored.mechanism,
		});
		return { delivered: true };
	} catch (e) {
		return { delivered: false, probe_error: e instanceof Error ? e.message : String(e) };
	}
}
