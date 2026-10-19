import type { PoolAccess } from '@spinwatch/shared';
import { Badge } from './ui/Badge';

type Tone = 'ok' | 'warn' | 'alert' | 'neutral';

const STATUS: Record<PoolAccess['status'], { tone: Tone; row: string; label: string }> = {
	watched: { tone: 'ok', row: 'ok', label: 'Watched' },
	partial: { tone: 'warn', row: 'warn', label: 'Partly watched' },
	not_added: { tone: 'alert', row: 'critical', label: 'Not added' },
	unavailable: { tone: 'neutral', row: 'neutral', label: 'Cannot be watched' },
};

function hint(access: PoolAccess): string | null {
	switch (access.status) {
		case 'not_added':
			return `Add /mnt/${access.pool} to SpinWatch's storage in the TrueNAS app settings.`;
		case 'partial':
			return 'Restart SpinWatch to watch datasets created since it started. A dataset still listed after a restart needs its own storage entry.';
		case 'unavailable':
			return 'TrueNAS does not let apps mount this pool.';
		default:
			return null;
	}
}

type Unwatched = PoolAccess['unwatched'][number];

// Folds each dataset into its nearest listed ancestor: the system dataset alone
// is seven rows, and granting (or not) the parent decides its children.
export function topLevelDatasets(unwatched: Unwatched[]): { dataset: Unwatched; nested: number }[] {
	const listed = new Set(unwatched.map(d => d.dataset));
	const parentOf = (name: string): string | null => {
		for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) {
			if (listed.has(name.slice(0, i))) return name.slice(0, i);
		}
		return null;
	};
	const roots = unwatched.filter(d => parentOf(d.dataset) === null);
	return roots.map(root => ({
		dataset: root,
		nested: unwatched.filter(d => d !== root && d.dataset.startsWith(root.dataset + '/')).length,
	}));
}

// Counts what needs the operator, for the card's badge. An `unavailable` pool
// (the boot pool) is a fact, not something they can fix.
export function poolAccessSummary(pools: PoolAccess[]): { tone: Tone; label: string } {
	const attention = pools.filter(p => p.status === 'not_added' || p.status === 'partial').length;
	if (attention === 0) return { tone: 'ok', label: 'All watched' };
	return { tone: 'warn', label: `${attention} need${attention === 1 ? 's' : ''} attention` };
}

export function PoolAccessList({ pools }: { pools: PoolAccess[] }) {
	return (
		<section className="sw-compat__group">
			{pools.map(access => {
				const status = STATUS[access.status];
				const note = hint(access);
				return (
					<div key={access.pool} className={'sw-compat__row sw-compat__row--' + status.row}>
						<div className="sw-poolaccess__head">
							<span className="sw-compat__name">{access.pool}</span>
							<Badge tone={status.tone}>{status.label}</Badge>
						</div>
						{note && <div className="sw-compat__detail">{note}</div>}
						{access.unwatched.length > 0 && (access.status === 'watched' || access.status === 'partial') && (
							<ul className="sw-poolaccess__datasets">
								{topLevelDatasets(access.unwatched).map(({ dataset: d, nested }) => (
									<li key={d.dataset}>
										<span className="sw-compat__found">{d.dataset}</span>
										<span className="sw-compat__req">{d.mountpoint}</span>
										{nested > 0 && <span className="sw-compat__req">+{nested} inside</span>}
										{!d.grantable && <span className="sw-compat__label">cannot be granted</span>}
									</li>
								))}
							</ul>
						)}
					</div>
				);
			})}
		</section>
	);
}
