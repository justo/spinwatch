import { describe, test, expect } from 'vitest';
import type { TimelineProcessEvent } from '@spinwatch/shared';
import { identityFromDatum } from './processSelection';

function ev(id: number, identityId: number | null): TimelineProcessEvent {
	return {
		id,
		pool: 'tank',
		process: 'middlewared',
		rawProcess: null,
		knownCause: null,
		identityId,
		containerName: null,
		containerImage: null,
		composeProject: null,
		composeService: null,
		dataset: null,
		startedAt: 0,
		endedAt: 100,
		activeSeconds: 100,
		readCount: 0,
		writeCount: 0,
		open: false,
	};
}

describe('identityFromDatum', () => {
	test('takes the identity off a single session', () => {
		expect(identityFromDatum(ev(1, 42))).toBe(42);
	});

	test('a session with no identity resolves to null', () => {
		// Sessions recorded before identities existed (#78) still render as bars;
		// they simply have no depth to open.
		expect(identityFromDatum(ev(1, null))).toBeNull();
	});

	test('a cluster whose sessions share one identity resolves to it', () => {
		// The common cluster shape: one chatty process sampled repeatedly.
		expect(identityFromDatum([ev(1, 7), ev(2, 7), ev(3, 7)])).toBe(7);
	});

	test('a cluster spanning several identities resolves to null', () => {
		// There is no single right answer, and picking the largest would open a
		// panel about a process the user did not point at.
		expect(identityFromDatum([ev(1, 7), ev(2, 8)])).toBeNull();
	});

	test('a cluster of identity-less sessions resolves to null', () => {
		expect(identityFromDatum([ev(1, null), ev(2, null)])).toBeNull();
	});

	test('a cluster mixing an identity with an identity-less session resolves to null', () => {
		// Two distinct values, one of them null — not "the one real identity".
		expect(identityFromDatum([ev(1, 7), ev(2, null)])).toBeNull();
	});

	test('an empty datum resolves to null rather than throwing', () => {
		expect(identityFromDatum([])).toBeNull();
		expect(identityFromDatum(null)).toBeNull();
		expect(identityFromDatum(undefined)).toBeNull();
	});
});
