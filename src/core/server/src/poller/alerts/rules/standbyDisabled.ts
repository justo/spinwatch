import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { unsupportedDiskIds } from '../unsupported';

// HDD Standby set to Always On (#226): TrueNAS was told never to spin the drive
// down. Configured intent, quoted as such, so it needs no observation to state.
export const ALWAYS_ON = 'ALWAYS ON';

type Member = { diskId: number; name: string; pool: string; standby: string | null; unsupported: boolean };

export const standbyDisabledRule: AlertRule = {
	id: 'standby_disabled',
	evaluate(ctx: AlertContext): RuleDraft[] {
		const monitored = monitoredPools(ctx.db);
		const rows = ctx.db
			.prepare(`
        SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, pm.pool AS pool,
               d.hdd_standby AS hdd_standby
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
      `)
			.all() as { disk_id: number; name: string; pool: string; hdd_standby: string | null }[];

		// SpinWatch reads no power state from an unsupported drive (#356), so it is never
		// affected; it stays a member, so its pool is never "every drive" Always On.
		const unsupported = unsupportedDiskIds(ctx.db);
		const byPool = new Map<string, Member[]>();
		for (const r of rows) {
			if (r.pool !== '' && !monitored.has(r.pool)) continue;
			const m = {
				diskId: r.disk_id,
				name: r.name,
				pool: r.pool,
				standby: r.hdd_standby,
				unsupported: unsupported.has(r.disk_id),
			};
			const list = byPool.get(r.pool);
			if (list) list.push(m);
			else byPool.set(r.pool, [m]);
		}

		const drafts: RuleDraft[] = [];
		for (const [pool, members] of byPool) {
			const affected = members.filter(m => m.standby === ALWAYS_ON && !m.unsupported);
			if (affected.length === 0) continue;
			if (pool !== '' && affected.length === members.length && members.length > 1) {
				drafts.push(poolDraft(pool));
				continue;
			}
			for (const m of affected) drafts.push(diskDraft(m, pool === '' ? [] : members));
		}
		return drafts;
	},
};

function poolDraft(pool: string): RuleDraft {
	return {
		key: `pool:${pool}`,
		severity: 'warn',
		title: `${pool} is set never to spin down`,
		detail: `Every drive in ${pool} has HDD Standby set to Always On in TrueNAS, so the pool will not spin down however quiet it gets. Set a standby time on each drive to let it sleep.`,
		pool,
		context: { pool, scope: 'pool', hdd_standby: ALWAYS_ON },
	};
}

// The pool-mates' setting is the target, as in pool_member_not_sleeping.
function diskDraft(m: Member, members: Member[]): RuleDraft {
	const target = [
		...new Set(
			members
				.filter(p => !p.unsupported)
				.map(p => p.standby)
				.filter((v): v is string => v !== null && /^\d+$/.test(v)),
		),
	];
	const mates =
		target.length > 0 ? ` The other pool members are set to ${target.map(v => `${v} min`).join(' and ')}.` : '';
	return {
		key: `disk:${m.diskId}`,
		severity: 'warn',
		title: 'Set never to spin down',
		detail: `HDD Standby is Always On in TrueNAS, so ${m.name} will not spin down however quiet its pool gets. Set a standby time on the drive to let it sleep.${mates}`,
		diskId: m.diskId,
		pool: m.pool || null,
		surface: 'inline',
		context: { disk_id: m.diskId, scope: 'disk', hdd_standby: ALWAYS_ON },
	};
}
