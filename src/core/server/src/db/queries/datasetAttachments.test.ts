import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../index';
import {
	getDatasetAttachments,
	readSnapshots,
	reconcileDatasetAttachments,
	retireAllDatasetAttachments,
	type AttachmentSnapshot,
} from './datasetAttachments';

const T0 = 1_700_000_000;

function smb(names: string[]): AttachmentSnapshot['attachments'][number] {
	return { type: 'SMB Share', service: 'cifs', names };
}

function snapshot(attachments: AttachmentSnapshot['attachments']): AttachmentSnapshot[] {
	return [{ dataset: 'pool2/media', path: '/mnt/pool2/media', attachments }];
}

describe('reconcileDatasetAttachments', () => {
	test('inserts on first sight and touches rather than duplicates on the next sweep', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0);
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0 + 600);

		const rows = getDatasetAttachments(db, ['pool2/media']);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.names).toEqual(['Media']);
		expect(rows[0]!.first_seen_at).toBe(T0);
		expect(rows[0]!.last_seen_at).toBe(T0 + 600);
		expect(rows[0]!.retired_at).toBeNull();
	});

	// The whole reason rows are time-bounded: a wake attributed to this dataset
	// last month must still resolve to what was configured then.
	test('a rename retires the old row and opens a new one', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0);
		reconcileDatasetAttachments(db, snapshot([smb(['Films'])]), T0 + 600);

		const rows = getDatasetAttachments(db, ['pool2/media']);
		expect(rows).toHaveLength(2);
		// Current first.
		expect(rows[0]!.names).toEqual(['Films']);
		expect(rows[0]!.retired_at).toBeNull();
		expect(rows[1]!.names).toEqual(['Media']);
		expect(rows[1]!.retired_at).toBe(T0 + 600);
	});

	test('a deleted attachment is retired, not dropped', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0);
		reconcileDatasetAttachments(db, [], T0 + 600);

		const rows = getDatasetAttachments(db, ['pool2/media']);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.retired_at).toBe(T0 + 600);
	});

	// A retired attachment coming back is the same configuration again, so it
	// reopens as its own row rather than resurrecting the closed one — which
	// would erase the gap it was absent for.
	test('an attachment returning opens a fresh row beside the retired one', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0);
		reconcileDatasetAttachments(db, [], T0 + 600);
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0 + 1200);

		const rows = getDatasetAttachments(db, ['pool2/media']);
		expect(rows).toHaveLength(2);
		expect(rows[0]!.retired_at).toBeNull();
		expect(rows[0]!.first_seen_at).toBe(T0 + 1200);
		expect(rows[1]!.retired_at).toBe(T0 + 600);
	});

	// The probe sorts, but the contract must not depend on it: the same two
	// shares in a different order are the same attachment.
	test('name order does not fork a row', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media', 'Backups'])]), T0);
		reconcileDatasetAttachments(db, snapshot([smb(['Backups', 'Media'])]), T0 + 600);
		expect(getDatasetAttachments(db, ['pool2/media'])).toHaveLength(1);
	});

	test('two delegates on one dataset are two rows', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(
			db,
			snapshot([smb(['Media']), { type: 'Cloud Sync Task', service: 'cloudsync', names: ['Offsite nightly'] }]),
			T0,
		);
		expect(getDatasetAttachments(db, ['pool2/media'])).toHaveLength(2);
	});

	test('a dataset nobody asked about returns nothing', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0);
		expect(getDatasetAttachments(db, ['pool2/other'])).toEqual([]);
		expect(getDatasetAttachments(db, [])).toEqual([]);
	});

	test('retireAll closes every open row and keeps the history', () => {
		const db = openMemoryDb();
		reconcileDatasetAttachments(db, snapshot([smb(['Media'])]), T0);
		retireAllDatasetAttachments(db, T0 + 60);

		const rows = getDatasetAttachments(db, ['pool2/media']);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.retired_at).toBe(T0 + 60);
	});
});

describe('readSnapshots', () => {
	test('accepts the probe payload', () => {
		expect(
			readSnapshots([
				{ dataset: 'pool2/media', path: '/mnt/pool2/media', attachments: [{ type: 'SMB Share', names: ['Media'] }] },
			]),
		).toEqual([
			{
				dataset: 'pool2/media',
				path: '/mnt/pool2/media',
				attachments: [{ type: 'SMB Share', service: '', names: ['Media'] }],
			},
		]);
	});

	// "This service exists but uses nothing here" is not something worth telling
	// anyone, and storing it would make the panel claim configuration.
	test('drops entries that name nothing', () => {
		expect(readSnapshots([{ dataset: 'pool2', attachments: [{ type: 'NFS Share', names: [] }] }])).toEqual([]);
		expect(readSnapshots([{ dataset: 'pool2', attachments: [] }])).toEqual([]);
	});

	test('malformed input is ignored, not thrown on', () => {
		expect(readSnapshots(undefined)).toEqual([]);
		expect(readSnapshots('nope')).toEqual([]);
		expect(readSnapshots([null, 7, { dataset: '' }, { dataset: 'p', attachments: 'no' }])).toEqual([]);
		expect(readSnapshots([{ dataset: 'p', attachments: [{ type: '', names: ['x'] }, { names: ['y'] }] }])).toEqual([]);
	});

	test('a non-string name is dropped without losing its siblings', () => {
		expect(readSnapshots([{ dataset: 'p', attachments: [{ type: 'App', names: ['immich', 7, ''] }] }])).toEqual([
			{ dataset: 'p', path: '', attachments: [{ type: 'App', service: '', names: ['immich'] }] },
		]);
	});
});
