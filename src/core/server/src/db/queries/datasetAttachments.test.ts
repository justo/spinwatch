import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../index';
import {
	getDatasetAttachments,
	readAttachmentSync,
	readSweep,
	reconcileDatasetAttachments,
	retireAllDatasetAttachments,
	stampAttachmentFailure,
	stampAttachmentSweep,
	stampAttachmentsWaiting,
	type AttachmentSnapshot,
	type AttachmentSweep,
} from './datasetAttachments';

const T0 = 1_700_000_000;

function smb(names: string[]): AttachmentSnapshot['attachments'][number] {
	return { type: 'SMB Share', service: 'cifs', names };
}

// A complete sweep of the one dataset these tests care about. Passing no
// attachments is "looked, found nothing" — which is what retires rows — and is
// a different answer from a sweep that never reached the dataset at all.
function snapshot(attachments: AttachmentSnapshot['attachments']): AttachmentSweep {
	return {
		snapshots: attachments.length === 0 ? [] : [{ dataset: 'pool2/shared', path: '/mnt/pool2/shared', attachments }],
		swept: ['pool2/shared'],
	};
}

describe('reconcileDatasetAttachments', () => {
	test('inserts on first sight and touches rather than duplicates on the next sweep', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0 + 600);

		const rows = getDatasetAttachments(db, ['pool2/shared']);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.names).toEqual(['Shared']);
		expect(rows[0]!.first_seen_at).toBe(T0);
		expect(rows[0]!.last_seen_at).toBe(T0 + 600);
		expect(rows[0]!.retired_at).toBeNull();
	});

	test('a rename retires the old row and opens a new one', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		reconcileDatasetAttachments(db, snapshot([smb(['Projects'])]), T0 + 600);

		const rows = getDatasetAttachments(db, ['pool2/shared']);
		expect(rows).toHaveLength(2);
		// Current first.
		expect(rows[0]!.names).toEqual(['Projects']);
		expect(rows[0]!.retired_at).toBeNull();
		expect(rows[1]!.names).toEqual(['Shared']);
		expect(rows[1]!.retired_at).toBe(T0 + 600);
	});

	test('a deleted attachment is retired, not dropped', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		reconcileDatasetAttachments(db, snapshot([]), T0 + 600);

		const rows = getDatasetAttachments(db, ['pool2/shared']);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.retired_at).toBe(T0 + 600);
	});

	// Resurrecting the closed row would erase the gap it was absent for.
	test('an attachment returning opens a fresh row beside the retired one', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		reconcileDatasetAttachments(db, snapshot([]), T0 + 600);
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0 + 1200);

		const rows = getDatasetAttachments(db, ['pool2/shared']);
		expect(rows).toHaveLength(2);
		expect(rows[0]!.retired_at).toBeNull();
		expect(rows[0]!.first_seen_at).toBe(T0 + 1200);
		expect(rows[1]!.retired_at).toBe(T0 + 600);
	});

	test('name order does not fork a row', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared', 'Backups'])]), T0);
		reconcileDatasetAttachments(db, snapshot([smb(['Backups', 'Shared'])]), T0 + 600);
		expect(getDatasetAttachments(db, ['pool2/shared'])).toHaveLength(1);
	});

	test('two delegates on one dataset are two rows', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(
			db,
			snapshot([smb(['Shared']), { type: 'Cloud Sync Task', service: 'cloudsync', names: ['Offsite nightly'] }]),
			T0,
		);
		expect(getDatasetAttachments(db, ['pool2/shared'])).toHaveLength(2);
	});

	test('a dataset nobody asked about returns nothing', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		expect(getDatasetAttachments(db, ['pool2/other'])).toEqual([]);
		expect(getDatasetAttachments(db, [])).toEqual([]);
	});

	// The bug this guards: a mount table shrinks when a pool is exported, and a
	// sweep of what remains is *complete* by its own lights. Retiring on that
	// would read an export as "the operator deleted every share on this pool".
	test('a dataset the sweep never reached keeps its rows', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		reconcileDatasetAttachments(db, { snapshots: [], swept: ['pool2/other'] }, T0 + 600);

		expect(getDatasetAttachments(db, ['pool2/shared'])[0]!.retired_at).toBeNull();
	});

	test('a sweep that covered the dataset and found nothing still retires', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		reconcileDatasetAttachments(db, { snapshots: [], swept: ['pool2/shared'] }, T0 + 600);

		expect(getDatasetAttachments(db, ['pool2/shared'])[0]!.retired_at).toBe(T0 + 600);
	});

	// A partial sweep (#401): the probe leaves a dataset whose call failed out of
	// swept and serves the rest. Only what it answered for may retire.
	test('a partial sweep retires only within what it swept', () => {
		const db = openMemoryDb();
		const both: AttachmentSweep = {
			snapshots: [
				{ dataset: 'pool2/a', path: '/mnt/pool2/a', attachments: [smb(['A'])] },
				{ dataset: 'pool2/b', path: '/mnt/pool2/b', attachments: [smb(['B'])] },
			],
			swept: ['pool2/a', 'pool2/b'],
		};
		reconcileDatasetAttachments(db, both, T0);
		reconcileDatasetAttachments(db, { snapshots: [], swept: ['pool2/a'] }, T0 + 600);

		expect(getDatasetAttachments(db, ['pool2/a'])[0]!.retired_at).toBe(T0 + 600);
		expect(getDatasetAttachments(db, ['pool2/b'])[0]!.retired_at).toBeNull();
	});

	test('retireAll closes every open row and keeps the history', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Shared'])]), T0);
		retireAllDatasetAttachments(db, T0 + 60);

		const rows = getDatasetAttachments(db, ['pool2/shared']);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.retired_at).toBe(T0 + 60);
	});
});

describe('readSweep', () => {
	test('accepts the probe payload', () => {
		expect(
			readSweep({
				datasets: [
					{
						dataset: 'pool2/shared',
						path: '/mnt/pool2/shared',
						attachments: [{ type: 'SMB Share', names: ['Shared'] }],
					},
				],
				swept: ['pool2/shared', 'pool2/backups'],
				swept_at: T0,
			}),
		).toEqual({
			snapshots: [
				{
					dataset: 'pool2/shared',
					path: '/mnt/pool2/shared',
					attachments: [{ type: 'SMB Share', service: '', names: ['Shared'] }],
				},
			],
			swept: ['pool2/shared', 'pool2/backups'],
			sweptAt: T0,
			waiting: false,
		});
	});

	test('a probe that does not say when it swept reads as unknown, not now', () => {
		expect(readSweep({ datasets: [], swept: [] }).sweptAt).toBeNull();
		expect(readSweep({ datasets: [], swept: [], swept_at: 'soon' }).sweptAt).toBeNull();
	});

	test('drops entries that name nothing', () => {
		expect(
			readSweep({ datasets: [{ dataset: 'pool2', attachments: [{ type: 'NFS Share', names: [] }] }] }).snapshots,
		).toEqual([]);
		expect(readSweep({ datasets: [{ dataset: 'pool2', attachments: [] }] }).snapshots).toEqual([]);
	});

	test('malformed input is ignored, not thrown on', () => {
		expect(readSweep(undefined)).toEqual({ snapshots: [], swept: [], sweptAt: null, waiting: false });
		expect(readSweep('nope')).toEqual({ snapshots: [], swept: [], sweptAt: null, waiting: false });
		expect(readSweep({ datasets: 'no', swept: 'no' })).toEqual({
			snapshots: [],
			swept: [],
			sweptAt: null,
			waiting: false,
		});
		expect(
			readSweep({ datasets: [null, 7, { dataset: '' }, { dataset: 'p', attachments: 'no' }], swept: [8, ''] })
				.snapshots,
		).toEqual([]);
		expect(
			readSweep({ datasets: [{ dataset: 'p', attachments: [{ type: '', names: ['x'] }, { names: ['y'] }] }] })
				.snapshots,
		).toEqual([]);
	});

	test('a non-string name is dropped without losing its siblings', () => {
		expect(
			readSweep({ datasets: [{ dataset: 'p', attachments: [{ type: 'App', names: ['immich', 7, ''] }] }] }).snapshots,
		).toEqual([{ dataset: 'p', path: '', attachments: [{ type: 'App', service: '', names: ['immich'] }] }]);
	});

	// A dataset the probe reported on was plainly looked at, whatever `swept` says.
	test('a dataset that reported attachments counts as swept', () => {
		expect(
			readSweep({ datasets: [{ dataset: 'p', attachments: [{ type: 'App', names: ['immich'] }] }] }).swept,
		).toEqual(['p']);
	});
});

describe('attachment sync stamp (#401)', () => {
	const sync = (db: ReturnType<typeof openMemoryDb>) =>
		readAttachmentSync(
			(db.prepare("SELECT value FROM config WHERE key = 'attachments_sync'").get() as { value: string } | null)?.value,
		);

	test('a sweep records what it covered and clears a failure', () => {
		const db = openMemoryDb();
		stampAttachmentFailure(db, { at: T0, error: 'status 503' }, false);
		stampAttachmentSweep(db, { at: T0 + 60, swept: ['pool2/b', 'pool2/a'] });

		expect(sync(db)).toEqual({
			ok_at: T0 + 60,
			swept: ['pool2/a', 'pool2/b'],
			failed_at: null,
			error: null,
			waiting: false,
		});
	});

	test('a transient failure keeps the last good sweep beside it', () => {
		const db = openMemoryDb();
		stampAttachmentSweep(db, { at: T0, swept: ['pool2/a'] });
		stampAttachmentFailure(db, { at: T0 + 60, error: 'status 503' }, false);

		expect(sync(db)).toEqual({
			ok_at: T0,
			swept: ['pool2/a'],
			failed_at: T0 + 60,
			error: 'status 503',
			waiting: false,
		});
	});

	test('a structural failure forgets it', () => {
		const db = openMemoryDb();
		stampAttachmentSweep(db, { at: T0, swept: ['pool2/a'] });
		stampAttachmentFailure(db, { at: T0 + 60, error: 'status 404' }, true);

		expect(sync(db)).toMatchObject({ ok_at: null, swept: [] });
	});

	test('a probe waiting for drives keeps the last good sweep and is not a failure', () => {
		const db = openMemoryDb();
		stampAttachmentSweep(db, { at: T0, swept: ['pool2/a'] });
		stampAttachmentFailure(db, { at: T0 + 60, error: 'socket hang up' }, false);
		stampAttachmentsWaiting(db);

		expect(sync(db)).toEqual({ ok_at: T0, swept: ['pool2/a'], failed_at: null, error: null, waiting: true });
	});

	test('a stamp from before the probe said it waits reads as not waiting', () => {
		expect(readAttachmentSync('{"ok_at":1,"swept":[],"failed_at":null,"error":null}')!.waiting).toBe(false);
	});

	test('garbage reads as no stamp', () => {
		expect(readAttachmentSync('not json')).toBeNull();
		expect(readAttachmentSync(undefined)).toBeNull();
	});
});
