import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// How stale a disk's last_seen_at may go before it counts as vanished: several
// poll intervals, floored well above probe_unreachable's grace so a brief probe
// blip resolves as "probe was down", never as "your drive is gone".
const MISSED_INTERVALS = 5;
const MIN_GRACE_SECONDS = 150;

// Raises when a disk with an open pool membership stops appearing in the
// probe's /drives report — a dead drive, a pulled cable, a vanished device
// node. registerDisk stamps disks.last_seen_at on every tick a drive is
// reported, so an open membership plus a stale stamp means the probe is
// healthy and the disk is genuinely not there.
//
// Two guards keep this from crying wolf:
//   • Suppressed unless the probe is actually recording — during an outage
//     *every* stamp goes stale, and so it does in diagnostic mode, where the
//     probe answers /health but 503s /drives (#33). Those stories belong to
//     probe_unreachable and probe_incompatible alone; freshness of contact is
//     not enough to conclude a disk is gone. The first successful tick after
//     recovery re-stamps the drives that are present, so anything still stale
//     afterwards is truly missing.
//   • Disks in a pool with an active topology_change alert are skipped — that
//     pool's monitoring is deliberately halted, so its stamps age by design.
export const driveVanishedRule: AlertRule = {
	id: 'drive_vanished',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];

		const interval = intOr(ctx.config.poll_interval_seconds, 30);
		const cutoff = ctx.now - Math.max(MISSED_INTERVALS * interval, MIN_GRACE_SECONDS);

		const rows = ctx.db
			.prepare(`
        SELECT d.id AS disk_id,
               COALESCE(d.label, pm.device, 'disk ' || d.id) AS name,
               d.serial AS serial,
               pm.pool AS pool,
               pm.device AS device,
               d.last_seen_at AS last_seen_at
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
        WHERE d.last_seen_at IS NOT NULL
          AND d.last_seen_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM alerts a
            WHERE a.rule = 'topology_change'
              AND a.cleared_at IS NULL
              AND (a.key = 'topology_change:' || pm.pool OR a.key = 'topology_change:dev:' || pm.device)
          )
      `)
			.all(cutoff) as {
			disk_id: number;
			name: string;
			serial: string | null;
			pool: string;
			device: string;
			last_seen_at: number;
		}[];

		return rows.map(r => ({
			key: String(r.disk_id),
			severity: 'critical' as const,
			title: `Drive missing: ${r.name}`,
			detail: `${r.name}${r.serial ? ` (serial ${r.serial})` : ''} has an active membership in ${
				r.pool || 'no pool'
			} but is no longer reported by the probe. Check power and cabling; if the drive was removed on purpose, acknowledge this alert.`,
			context: { disk_id: r.disk_id, pool: r.pool || null, device: r.device, last_seen_at: r.last_seen_at },
		}));
	},
};

function intOr(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
