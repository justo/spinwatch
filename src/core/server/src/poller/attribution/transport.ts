// NFS is served by a kernel thread too. Only exclude internal I/O workers.
export const continuesRead = (comm: string) => /^z_rd_int(?:$|[_/])/.test(comm);
export function isTransport(comm: string, kernel: boolean): boolean {
	return (
		continuesRead(comm) ||
		(kernel &&
			/^(?:z_|zio_|zvol|txg_|dp_sync|dsl_|dmu_|dbuf_|arc_|spa_|metaslab|receive_writer|kworker[/:])/.test(comm))
	);
}

export const UNNAMED_READ = 'Disk read (unknown process)';
export const READ_EVIDENCE = 'Read handled by ZFS';
