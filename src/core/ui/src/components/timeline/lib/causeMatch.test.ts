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
	test.each(['disk_read', 'txg_writer', 'txg_candidate'] as const)('%s matches the process row', wakeSource => {
		const wake = bar({ fromWake: true, wakeSource });
		expect(barMatchesCause(wake, { process: 'smbd', source: 'process' })).toBe(true);
		expect(barMatchesCause(wake, { process: 'other', source: 'process' })).toBe(false);
		expect(barMatchesCause(wake, { process: 'smbd', source: 'txg' })).toBe(false);
	});
});
