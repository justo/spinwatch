// The shared container-label helper (#172). It lives in @spinwatch/shared
// because both the events table and the identity panel render it, and it is
// tested here because this is where the vitest runner is.

import { describe, it, expect } from 'vitest';
import { appNameFromProject, containerIdentityLabel } from '@spinwatch/shared';

describe('appNameFromProject', () => {
	it('strips the ix- prefix middleware adds to every app project', () => {
		expect(appNameFromProject('ix-immich')).toBe('Immich');
	});

	it('leaves a project that is not an app alone', () => {
		// A hand-written compose file picks its own project name; "ix-" is not a
		// prefix to assume, only one to remove when it is really there.
		expect(appNameFromProject('homelab')).toBe('Homelab');
	});

	it('keeps the rest of the name verbatim', () => {
		// Only the first character is touched — a renamed instance must stay
		// recognisable as the string the user typed.
		expect(appNameFromProject('ix-plex-4k')).toBe('Plex-4k');
	});
});

describe('containerIdentityLabel', () => {
	it('renders the app and the service within it', () => {
		expect(
			containerIdentityLabel({
				containerName: 'ix-immich-pgvecto-1',
				composeProject: 'ix-immich',
				composeService: 'pgvecto',
			}),
		).toBe('Immich / pgvecto');
	});

	it('falls back to the container name outside compose', () => {
		// `docker run` sets no compose labels, and neither does a probe too old
		// to report them. The name is still the best answer available.
		expect(containerIdentityLabel({ containerName: 'hand-rolled' })).toBe('hand-rolled');
	});

	it('returns null when there is nothing to show', () => {
		// Not a container at all — the caller renders its own placeholder rather
		// than being handed an empty string to test for.
		expect(containerIdentityLabel({ containerName: '', composeProject: '', composeService: '' })).toBeNull();
		expect(containerIdentityLabel({})).toBeNull();
	});

	it('shows the app alone when the service is missing', () => {
		expect(containerIdentityLabel({ containerName: 'x', composeProject: 'ix-immich' })).toBe('Immich');
	});
});
