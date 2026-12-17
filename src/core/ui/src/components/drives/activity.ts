import { api, type ActivityItemDTO } from '../../api';
import { type ActivitySpan, type Box, clipActivity } from './geometry';

function activitySpan(item: ActivityItemDTO, end: number): ActivitySpan {
	if (item.type === 'wake') return { name: item.process_name, from: item.first_event_at, to: item.last_event_at };
	if (item.type === 'session') return { name: item.process_name, from: item.started_at, to: item.ended_at };
	return { name: `ZFS ${item.kind}`, from: item.started_at, to: item.ended_at ?? end };
}

export async function getDriveActivity(diskId: number, box: Box, signal: AbortSignal): Promise<ActivitySpan[]> {
	const memberships = await api.getMemberships(box, signal);
	signal.throwIfAborted();
	const batches = memberships.flatMap(({ disk_id, pool, joined_at, left_at }) => {
		const from = Math.max(box.from, joined_at);
		const to = Math.min(box.to, left_at ?? box.to);
		if (disk_id !== diskId || !pool || from >= to) return [];
		return [
			api.getActivity({ pool, from, to }, signal).then(items =>
				items.flatMap(item => {
					const clipped = clipActivity(activitySpan(item, to), { from, to });
					return clipped ? [clipped] : [];
				}),
			),
		];
	});
	return (await Promise.all(batches)).flat();
}
