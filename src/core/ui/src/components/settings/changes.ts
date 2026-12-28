import {
	SYSTEM_CHANGES_KEY,
	type EnhancedTracingSetting,
	type LogService,
	type PoolMonitoringState,
	type ServiceLogLevel,
} from '@spinwatch/shared';
import { HttpError } from '../../api';
import { formatNumber, NUMBER_SETTINGS, numberHint, parseNumber, type NumberKey } from './numberSettings';

export const SAVE_TO_APPLY = 'Save to apply';
export type SettingKey =
	| NumberKey
	| 'continuous_attribution_enabled'
	| typeof SYSTEM_CHANGES_KEY
	| 'time-format'
	| 'enhanced-tracing'
	| `pool:${string}`
	| `log-level:${LogService}`;

export type VisitChange = {
	id: SettingKey;
	label: string;
	value: string;
	anchor: string;
	state: 'applied' | 'waiting' | 'failed' | 'saved';
	note?: string;
};

export type UnsavedEdit = Pick<VisitChange, 'label' | 'anchor'> & {
	key: SettingKey;
	from: string | null;
	to: string;
	error?: string;
};

export function isNumberKey(key: SettingKey): key is NumberKey {
	return Object.hasOwn(NUMBER_SETTINGS, key);
}

export function describeEdit(key: SettingKey, from: string | null, to: string): UnsavedEdit {
	if (isNumberKey(key)) {
		const parsed = parseNumber(key, to);
		return {
			key,
			label: NUMBER_SETTINGS[key].label,
			anchor: key,
			from: from === null ? null : formatNumber(key, from),
			to: parsed === null ? to : formatNumber(key, parsed),
			error: parsed === null ? numberHint(key) : undefined,
		};
	}
	const onOff = (v: string) => (v === 'true' ? 'on' : 'off');
	const monitoring = (v: string) => (v === 'true' ? 'monitored' : 'not monitored');
	const describe = (label: string, anchor: string, format = (v: string) => v) => ({
		key,
		label,
		anchor,
		from: from === null ? null : format(from),
		to: format(to),
	});
	switch (key) {
		case 'continuous_attribution_enabled':
			return describe('Track pool activity', 'pool-activity', onOff);
		case SYSTEM_CHANGES_KEY:
			return describe('Show System Patches', 'system-patches', onOff);
		case 'time-format':
			return describe('Time format', 'display');
		case 'enhanced-tracing':
			return describe('Enhanced tracing', key, onOff);
		case 'log-level:core':
			return describe('Core log level', 'logging');
		case 'log-level:probe':
			return describe('Probe log level', 'logging');
		default:
			return describe(`Pool ${key.slice('pool:'.length)}`, 'pools', monitoring);
	}
}

type Outcome = Pick<VisitChange, 'state' | 'note'>;

export function tracingOutcome({ requested, effective }: EnhancedTracingSetting): Outcome {
	if (!effective) return { state: 'waiting', note: 'the probe is not answering' };
	if (requested === (effective.state === 'on')) return { state: 'applied' };
	if (!requested || effective.state === 'off') return { state: 'waiting' };
	const unsupported = effective.state === 'unsupported' ? 'this probe does not support it' : undefined;
	return { state: 'failed', note: effective.reason ?? unsupported };
}

export function levelOutcome({ applied, current }: ServiceLogLevel): Outcome {
	if (applied) return { state: 'applied' };
	return { state: 'waiting', note: current === null ? 'the probe is not answering' : undefined };
}

// Core stores only the pools switched off. One that is exported or now all-SSD never reads as
// monitored again, so not being disabled is what shows it was switched back on.
export function storedMonitoring(state: PoolMonitoringState | undefined, refused: boolean): string {
	if (state === 'monitored') return 'true';
	if (state === 'disabled') return 'false';
	return refused ? 'unavailable' : 'true';
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Core can store a change and then lose the reply, so check before retrying.
export async function writeOrReadBack<T>(write: () => Promise<T>, read: () => Promise<T>) {
	try {
		return { current: await write(), error: undefined, refused: false };
	} catch (e) {
		const current = await read().catch(() => null);
		return { current, error: message(e), refused: e instanceof HttpError && e.status < 500 };
	}
}
