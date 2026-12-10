import { describe, expect, test } from 'bun:test';
import { identityHash } from '../../db/identities';
import type { IoCaptureProcess, IoCaptureRow } from '../probe-client';
import { captureActor } from './ebpf';
import { runPipeline } from './pipeline';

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
				compose_project: 'ix-photos',
				compose_service: 'server',
			}),
			'read',
		)!;
		expect(actor.identity).toMatchObject({
			containerId: 'fictional-photos',
			containerName: 'photos',
			containerImage: 'example/photos:1.0',
			composeProject: 'ix-photos',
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

	// The KB's two parent-keyed signatures have a parent-free sibling that eBPF facts reach.
	test.each([
		['asyncio_loop', '/system.slice/middlewared.service', 'truenas-middlewared'],
		['rsync', '', 'rsync'],
	])('%s is recognised without its parent', (comm, cgroup, cause) => {
		const actor = captureActor(row({ pid: 11, start: '100', comm, cgroup_path: cgroup || undefined }), 'read')!;
		expect(actor.knownCause).toBe(cause);
	});

	test('the same program captured by fanotify and eBPF keeps two identities', () => {
		const ebpf = captureActor(
			row({
				pid: 11,
				start: '100',
				comm: 'rsync',
				cmdline: 'rsync -a /mnt/tank/a /mnt/pool2/b',
				cgroup_path: '/system.slice/cron.service',
			}),
			'read',
		)!;
		const [fanotify] = runPipeline(
			[
				{
					process: 'rsync',
					pid: 11,
					path: '/mnt/tank/a/file',
					op: 'read',
					at: new Date(10_000).toISOString(),
					command_line: 'rsync -a /mnt/tank/a /mnt/pool2/b',
					parent_process: 'cron',
					user_id: 0,
					cgroup_path: '/system.slice/cron.service',
					runtime: 'systemd',
				},
			],
			{ wakeAt: new Date(10_000), windowSeconds: 60, pool: null, mountTable: {} },
		);
		expect(fanotify!.process_name).toBe(ebpf.process_name);
		expect(identityHash(fanotify!.identity!)).not.toBe(identityHash(ebpf.identity));
	});
});
