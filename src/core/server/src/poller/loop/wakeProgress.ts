import type { IoSessionRow } from '../../db';
import { isWallMs, LIKELY_WRITER_LOOKBACK_MS, type PowerBracket } from '../attribution/ebpf';
import type { Drive } from '../probe-client';

type Session = Pick<IoSessionRow, 'pool' | 'started_at' | 'ended_at' | 'woke_disk'>;
export type PendingWake = (session: Session) => 'power' | 'evidence' | undefined;

// Publish the check and its outstanding retries together, after the wake rows commit.
// Otherwise a request during attribution could briefly paint a new session blue.
export function wakeProgress(
	drives: Drive[],
	polledAt: number,
	retries: readonly { pool: string; bracket: PowerBracket }[],
	standby: ReadonlyMap<string, { at?: number; missedOnce?: boolean; awaitingSerialAt?: number }>,
	pendingIdentity?: ReadonlyMap<string, { readings: { drive: Drive; now: Date }[] }>,
): PendingWake {
	const checked = new Map<string, number>();
	for (const drive of drives) {
		if (!drive.pool) continue;
		const prior = standby.get(drive.device);
		const pending = pendingIdentity?.get(drive.device)?.readings[0];
		const held = prior?.missedOnce || prior?.awaitingSerialAt !== undefined || pending;
		const check = pending ? pending.drive.checked_at : drive.checked_at;
		const observed = isWallMs(check) ? check : (pending?.now.getTime() ?? polledAt);
		const at = held && prior?.at !== undefined ? prior.at : observed;
		checked.set(drive.pool, Math.min(checked.get(drive.pool) ?? Infinity, Math.floor(at / 1000)));
	}
	const waiting = retries.slice();
	return session => {
		if (session.woke_disk) return;
		const through = checked.get(session.pool);
		// Sessions have whole-second timestamps. A check within the first second
		// can precede the I/O. Use the start so a steady stream doesn't flicker.
		if (through !== undefined && session.started_at >= through) return 'power';
		if (
			waiting.some(
				({ pool, bracket }) =>
					pool === session.pool &&
					session.started_at <= Math.floor(bracket.to / 1000) &&
					session.ended_at >= Math.floor((bracket.from - LIKELY_WRITER_LOOKBACK_MS) / 1000),
			)
		)
			return 'evidence';
	};
}
