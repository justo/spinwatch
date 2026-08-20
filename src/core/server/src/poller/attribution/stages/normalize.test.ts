// cgroup canonicalisation (#176) — signatures are written against the host path,
// so a namespace-relative reading has to be reconciled with it.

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
		expect(canonicalCgroupPath('/../../system.slice/middlewared.service')).toBe('/system.slice/middlewared.service');
		expect(canonicalCgroupPath('/../system.slice/smartd.service')).toBe('/system.slice/smartd.service');
	});

	test('strips an arbitrarily deep escape', () => {
		expect(canonicalCgroupPath('/../../../../system.slice/foo.service')).toBe('/system.slice/foo.service');
	});

	test('only the leading escape is stripped', () => {
		// A later ".." is part of a cgroup name, not the namespace rendering.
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
