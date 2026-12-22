import { describe, expect, test } from 'bun:test';
import { identityHash } from '../../db/identities';
import type { IoCaptureProcess, IoCaptureRow } from '../probe-client';
import { captureActor } from './ebpf';

const row = (proc: IoCaptureProcess): IoCaptureRow => ({
	kind: 'activity',
	pool: 'tank',
	dataset: 'tank/media',
	first_ms: 10_000,
	last_ms: 10_000,
	op: 'read',
	proc,
});

describe('captureActor identity facts', () => {
	test('carries the app and service a container belongs to', () => {
		const actor = captureActor(
			row({
				pid: 7,
				start: '100',
				comm: 'node',
				container_id: 'fictional-photos',
				container: 'photos',
				container_image: 'example/photos:1.0',
				compose_project: 'photos',
				compose_service: 'server',
			}),
			'read',
		)!;
		expect(actor.identity).toMatchObject({
			containerId: 'fictional-photos',
			containerName: 'photos',
			containerImage: 'example/photos:1.0',
			composeProject: 'photos',
			composeService: 'server',
		});
	});

	test('records a kernel thread as a child of kthreadd, recognising nothing', () => {
		const actor = captureActor(row({ pid: 9, start: '100', comm: 'nfsd', kernel_thread: true }), 'write')!;
		expect(actor.identity).toMatchObject({
			rawProcess: 'nfsd',
			process: 'nfsd',
			commandLine: '',
			parentProcess: 'kthreadd',
		});
		expect(actor.knownCause).toBeNull();
	});

	test('a user process with the same comm and no command stays a separate identity', () => {
		const thread = captureActor(row({ pid: 9, start: '100', comm: 'nfsd', kernel_thread: true }), 'write')!;
		const user = captureActor(row({ pid: 10, start: '200', comm: 'nfsd' }), 'write')!;
		expect(identityHash(thread.identity)).not.toBe(identityHash(user.identity));
	});

	test('uses optional captured parent and preserves uid zero', () => {
		const actor = captureActor(
			row({ pid: 10, start: '200', comm: 'worker', parent_command: 'supervisor', user_id: 0 }),
			'write',
		)!;
		expect(actor.identity.parentProcess).toBe('supervisor');
		expect(actor.identity.userId).toBe(0);
	});

	test.each([
		['asyncio_loop', 'middlewared', 'truenas-middlewared'],
		['rsync', 'rsync', 'rsync'],
	])('recognises %s by parent when argv is missing', (comm, parent_command, cause) => {
		const actor = captureActor(row({ pid: 11, start: '100', comm, parent_command }), 'read')!;
		expect(actor.knownCause).toBe(cause);
		expect(actor.identity.userId).toBeNull();
	});
	test('partial metadata remains stable across workers but separates services and known UIDs', () => {
		const hash = (pid: number, cgroup_path: string, user_id?: number) =>
			identityHash(
				captureActor(row({ pid, start: String(pid), comm: 'worker', cgroup_path, user_id }), 'read')!.identity,
			);
		expect(hash(11, '/a')).toEqual(hash(12, '/a'));
		expect(hash(11, '/a')).not.toEqual(hash(11, '/b'));
		expect(hash(11, '/a')).not.toEqual(hash(11, '/a', 0));
	});
	// The KB's two parent-keyed signatures have a parent-free sibling that eBPF facts reach.
	test.each([
		['asyncio_loop', '/system.slice/middlewared.service', 'truenas-middlewared'],
		['rsync', '', 'rsync'],
	])('%s is recognised without its parent', (comm, cgroup, cause) => {
		const actor = captureActor(row({ pid: 11, start: '100', comm, cgroup_path: cgroup || undefined }), 'read')!;
		expect(actor.knownCause).toBe(cause);
	});
});
