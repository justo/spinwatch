// The shared systemd-unit label helper (#176). Lives in @spinwatch/shared
// alongside containerIdentityLabel for the same reason, and is tested here
// because this is where the vitest runner is.

import { describe, it, expect } from 'vitest';
import { systemdUnitLabel } from '@spinwatch/shared';

describe('systemdUnitLabel', () => {
	it('names the unit a service runs under', () => {
		expect(systemdUnitLabel('/system.slice/middlewared.service')).toBe('middlewared.service');
		expect(systemdUnitLabel('/system.slice/smbd.service')).toBe('smbd.service');
	});

	it('handles a nested slice', () => {
		// A unit with Slice= lands deeper in the tree; the last segment is still
		// the unit name.
		expect(systemdUnitLabel('/system.slice/truenas.slice/middlewared.service')).toBe('middlewared.service');
	});

	it('names a container scope, since that is what launched the process', () => {
		// Not the friendliest string, but it is true, and the container fields
		// carry the readable identity.
		expect(systemdUnitLabel('/system.slice/docker-abc123def456.scope')).toBe('docker-abc123def456.scope');
	});

	it('handles a user session unit', () => {
		expect(systemdUnitLabel('/user.slice/user-1000.slice/session-3.scope')).toBe('session-3.scope');
	});

	it('returns null when there is no unit to name', () => {
		// '' is "the probe could not read it". The root cgroup is where kernel
		// threads live — nfsd and friends — and being there is the *absence* of a
		// unit, not the name of one. Both must render as the caller's placeholder
		// rather than as a stray slash or an empty string.
		expect(systemdUnitLabel('')).toBeNull();
		expect(systemdUnitLabel('/')).toBeNull();
		expect(systemdUnitLabel(null)).toBeNull();
		expect(systemdUnitLabel(undefined)).toBeNull();
	});

	it('trims incidental whitespace', () => {
		expect(systemdUnitLabel('  /system.slice/a.service  ')).toBe('a.service');
	});
});
