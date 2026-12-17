import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../../db';
import { savePlatformCredential, deletePlatformCredential } from '../../db/queries/platformCredential';
import { PlatformCredentialSync } from './platform';
import { platformKeyIsAdmin } from '../../db/queries/remedyTarget';
import type { ProbeClient, ProbeInfo, ProbePlatformCredential, ProbePlatformSummary } from '../probe-client';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

const VALID = { host: 'host.docker.internal', username: 'spinwatch', apiKey: '1-abcdef' };

type Recorder = {
	probe: ProbeClient;
	pushes: ProbePlatformCredential[];
	fail: (reason: string | null) => void;
};

function recordingProbe(): Recorder {
	const pushes: ProbePlatformCredential[] = [];
	let failure: string | null = null;
	const probe = {
		describe: () => 'fake',
		putPlatformCredential: async (cred: ProbePlatformCredential) => {
			if (failure) throw new Error(failure);
			pushes.push(cred);
		},
	} as unknown as ProbeClient;
	return { probe, pushes, fail: reason => (failure = reason) };
}

function info(platform?: Partial<ProbePlatformSummary> | null): ProbeInfo {
	const base: ProbeInfo = { watch_paths: [], monitored_devices: [], log_level: 'info', log_level_boot: 'info' };
	if (platform === null) return base;
	return {
		...base,
		platform: { state: 'connected', key_configured: true, capabilities: [], ...platform },
	};
}

function makeSync(db: ReturnType<typeof openMemoryDb>, probe: ProbeClient) {
	return new PlatformCredentialSync(db, probe, silent, new AbortController().signal);
}

describe('pushing the credential to the probe', () => {
	test('installs a stored credential on the first tick', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, { ...VALID, tlsSkipVerify: false, mechanism: 'plain' });
		const { probe, pushes } = recordingProbe();

		await makeSync(db, probe).reconcile(info());

		expect(pushes).toEqual([
			{
				host: 'host.docker.internal',
				username: 'spinwatch',
				api_key: '1-abcdef',
				tls_skip_verify: false,
				auth_mechanism: 'plain',
			},
		]);
	});

	test('does not push again while the probe holds it', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);

		await sync.reconcile(info());
		await sync.reconcile(info());
		await sync.reconcile(info());

		expect(pushes).toHaveLength(1);
	});

	test('pushes again when the credential is saved anew', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info());

		savePlatformCredential(db, { ...VALID, apiKey: '2-rotated' });
		await sync.reconcile(info());

		expect(pushes).toHaveLength(2);
		expect(pushes[1]?.api_key).toBe('2-rotated');
	});

	test('re-installs when the probe reports it no longer has a key', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info());

		// What a probe restart looks like: it comes back on whatever its own
		// environment gave it, which by default is nothing.
		await sync.reconcile(info({ state: 'disabled', key_configured: false }));

		expect(pushes).toHaveLength(2);
	});

	test('does nothing when no credential is stored', async () => {
		const db = openMemoryDb();
		const { probe, pushes } = recordingProbe();

		await makeSync(db, probe).reconcile(info({ state: 'disabled', key_configured: false }));

		expect(pushes).toHaveLength(0);
	});

	test('stops replaying a deleted credential', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info());

		deletePlatformCredential(db);
		await sync.reconcile(info({ state: 'disabled', key_configured: false }));

		expect(pushes).toHaveLength(1);
	});

	test('skips a probe with no middleware transport at all', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();

		await makeSync(db, probe).reconcile(info(null));

		expect(pushes).toHaveLength(0);
	});
});

describe('states that must not trigger a re-push', () => {
	// Re-sending the same key restarts the probe's connection attempt, trampling
	// the supervisor's backoff — and a rejected key is not fixed by resending it.
	test.each([['unreachable'], ['unauthenticated'], ['connecting']])('%s with a key already installed', async state => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info());

		await sync.reconcile(info({ state, key_configured: true }));
		await sync.reconcile(info({ state, key_configured: true }));

		expect(pushes).toHaveLength(1);
	});

	test('but a newly saved key is pushed even while unauthenticated', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info({ state: 'unauthenticated' }));

		savePlatformCredential(db, { ...VALID, apiKey: '3-corrected' });
		await sync.reconcile(info({ state: 'unauthenticated' }));

		expect(pushes).toHaveLength(2);
		expect(pushes[1]?.api_key).toBe('3-corrected');
	});
});

describe('after a forget', () => {
	// The probe may have missed the DELETE — it was down, or the route's push
	// failed. Revisions restart at 1 on the next save, so a latch left standing
	// at 1 would suppress the push that replaces the forgotten key.
	test('the next saved key is pushed even when it reuses the revision', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info());
		expect(pushes).toHaveLength(1);

		deletePlatformCredential(db);
		await sync.reconcile(info({ key_configured: true }));

		savePlatformCredential(db, { ...VALID, apiKey: '2-replacement' });
		await sync.reconcile(info({ key_configured: true }));

		expect(pushes).toHaveLength(2);
		expect(pushes[1]?.api_key).toBe('2-replacement');
	});
});

describe('a failed push', () => {
	test('retries on the next tick rather than marking it delivered', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, pushes, fail } = recordingProbe();
		const sync = makeSync(db, probe);

		fail('probe /platform/credential: status 503');
		await sync.reconcile(info());
		expect(pushes).toHaveLength(0);

		fail(null);
		await sync.reconcile(info());
		expect(pushes).toHaveLength(1);
	});

	test('does not take the tick down', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const { probe, fail } = recordingProbe();
		fail('connection refused');

		expect(makeSync(db, probe).reconcile(info())).resolves.toBeUndefined();
	});
});

describe('stamping the probe verdict for the read model', () => {
	function storedVerdict(db: ReturnType<typeof openMemoryDb>) {
		return db.prepare("SELECT value FROM config WHERE key='probe_platform'").get() as { value: string } | null;
	}

	test('records the summary the probe reported', async () => {
		const db = openMemoryDb();
		const { probe } = recordingProbe();

		await makeSync(db, probe).reconcile(info({ state: 'connected', capabilities: ['disk.query'] }));

		expect(JSON.parse(storedVerdict(db)!.value)).toMatchObject({
			state: 'connected',
			key_configured: true,
			capabilities: ['disk.query'],
		});
	});

	test('deletes a stale verdict when a probe stops reporting one', async () => {
		const db = openMemoryDb();
		const { probe } = recordingProbe();
		const sync = makeSync(db, probe);
		await sync.reconcile(info());
		expect(storedVerdict(db)).not.toBeNull();

		// A downgrade must not leave a verdict standing that nothing can
		// re-confirm — the same rule placement facts follow.
		await sync.reconcile(info(null));

		expect(storedVerdict(db)).toBeNull();
	});
});

describe('whether the connection key writes itself', () => {
	const admin = { privilege: { roles: ['FULL_ADMIN'], full_admin: true } };

	test('learns it from the probe once the probe holds the current key', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const sync = makeSync(db, recordingProbe().probe);

		await sync.reconcile(info(admin));
		expect(platformKeyIsAdmin(db)).toBe(false);
		await sync.reconcile(info(admin));
		expect(platformKeyIsAdmin(db)).toBe(true);
		await sync.reconcile(info({ privilege: { roles: ['READONLY_ADMIN'], full_admin: false } }));
		expect(platformKeyIsAdmin(db)).toBe(false);
	});

	test('a new key is not admin until the probe has it', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const sync = makeSync(db, recordingProbe().probe);
		await sync.reconcile(info(admin));
		await sync.reconcile(info(admin));

		savePlatformCredential(db, { ...VALID, apiKey: '2-readonly' });
		expect(platformKeyIsAdmin(db)).toBe(false);
		await sync.reconcile(info(admin));
		expect(platformKeyIsAdmin(db)).toBe(false);
	});

	test('a probe not connected changes nothing', async () => {
		const db = openMemoryDb();
		savePlatformCredential(db, VALID);
		const sync = makeSync(db, recordingProbe().probe);
		await sync.reconcile(info(admin));
		await sync.reconcile(info(admin));
		await sync.reconcile(info({ state: 'unreachable' }));
		expect(platformKeyIsAdmin(db)).toBe(true);
	});
});
