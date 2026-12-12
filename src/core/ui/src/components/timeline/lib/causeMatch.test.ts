import { describe, expect, test } from 'vitest';
import type { TimelineProcessEvent } from '@spinwatch/shared';
import { barMatchesCause } from './causeMatch';

const bar = (p: Partial<TimelineProcessEvent>): TimelineProcessEvent => ({
	id: 1,
	pool: 'tank',
	process: 'smbd',
	rawProcess: null,
	knownCause: null,
	identityId: 4,
	containerName: null,
	containerImage: null,
	composeProject: null,
	composeService: null,
	dataset: null,
	startedAt: 0,
	endedAt: 0,
	activeSeconds: 0,
	readCount: 0,
	writeCount: 1,
	open: false,
	...p,
});

describe('barMatchesCause', () => {
	test('a verified writer bar answers its Wake Causes row, not the generic flush', () => {
		const writer = bar({ fromWake: true, wakeSource: 'txg_writer' });
		expect(barMatchesCause(writer, { process: 'smbd', source: 'txg_writer' })).toBe(true);
		expect(barMatchesCause(writer, { process: 'smbd', source: 'disk_read' })).toBe(false);
		expect(barMatchesCause(writer, { process: 'ZFS txg sync', source: 'txg' })).toBe(false);
	});
});
