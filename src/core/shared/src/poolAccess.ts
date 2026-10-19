// Which host datasets the probe's container was given, per pool (#249). The
// user grants pools one by one in the TrueNAS app config, so a pool that was
// never added, or a dataset created since the app started, is unwatched.
export type PoolAccessStatus = 'watched' | 'partial' | 'not_added' | 'unavailable';

export type PoolAccess = {
	pool: string;
	status: PoolAccessStatus;
	unwatched: {
		dataset: string;
		mountpoint: string;
		// False where the catalog refuses the mount (outside /mnt, or /mnt/.ix-apps).
		grantable: boolean;
	}[];
};
