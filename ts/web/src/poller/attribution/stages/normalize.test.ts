// cgroup canonicalisation (#176).
//
// The probe reports /proc/<pid>/cgroup as the kernel rendered it *for the
// probe's own cgroup namespace*. Signatures are written against the path the
// host sees, so normalize has to reconcile the two — otherwise a unit-anchored
// entry matches or misses depending on how the container happened to be started.

import { describe, test, expect } from 'bun:test';
import { normalize, canonicalCgroupPath } from './normalize';
import type { PipelineContext } from '../pipeline';
import type { ProbeEvent } from '../../probe-client';

const ctx: PipelineContext = { wakeAt: new Date(1000 * 1000), windowSeconds: 30, pool: 'tank', mountTable: {} };

describe('canonicalCgroupPath', () => {
	test('an absolute host path is already canonical', () => {
		expect(canonicalCgroupPath('/system.slice/middlewared.service')).toBe('/system.slice/middlewared.service');
	});

	test('strips the escape prefix the kernel adds across a cgroup namespace', () => {
		// Docker's default is a private cgroup namespace, so the probe reading a
		// host process sees a cgroup that is not under its own root.
		expect(canonicalCgroupPath('/../../system.slice/middlewared.service')).toBe('/system.slice/middlewared.service');
		expect(canonicalCgroupPath('/../system.slice/smartd.service')).toBe('/system.slice/smartd.service');
	});

	test('strips an arbitrarily deep escape', () => {
		expect(canonicalCgroupPath('/../../../../system.slice/foo.service')).toBe('/system.slice/foo.service');
	});

	test('only the leading escape is stripped', () => {
		// A ".." appearing later is part of a (pathological) cgroup name, not the
		// namespace rendering, and is left alone rather than silently rewritten.
		expect(canonicalCgroupPath('/system.slice/../weird.service')).toBe('/system.slice/../weird.service');
	});

	test('paths carrying no unit information normalise to empty', () => {
		expect(canonicalCgroupPath('')).toBe('');
		expect(canonicalCgroupPath('/')).toBe('');
		expect(canonicalCgroupPath('/..')).toBe('');
	});

	test('surrounding whitespace is trimmed', () => {
		expect(canonicalCgroupPath('  /system.slice/a.service\n')).toBe('/system.slice/a.service');
	});
});

describe('normalize', () => {
	function ev(p: Partial<ProbeEvent> = {}): ProbeEvent {
		return {
			process: 'asyncio_loop',
			pid: 1,
			path: '/mnt/tank/x',
			op: 'read',
			at: new Date(1000 * 1000).toISOString(),
			...p,
		};
	}

	test('carries the cgroup path through, canonicalised', () => {
		const [out] = normalize([ev({ cgroup_path: '/../../system.slice/middlewared.service' })], ctx);
		expect(out!.cgroupPath).toBe('/system.slice/middlewared.service');
	});

	test('defaults to empty when the probe could not read it', () => {
		// A probe old enough not to report the field at all.
		const [out] = normalize([ev()], ctx);
		expect(out!.cgroupPath).toBe('');
	});
});
