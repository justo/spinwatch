import { useEffect, useMemo, useState } from 'react';
import {
	LOG_SERVICES,
	SYSTEM_CHANGES_KEY,
	systemChangesEnabled,
	type LogLevelName,
	type LogLevels,
} from '@spinwatch/shared';
import { setSystemChangesEnabled } from '../../hooks/useSystemChangesEnabled';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { api } from '../../api';
import { useStore } from '../../store';
import type { SettingsEdits } from '../../store/settingsSlice';
import {
	describeEdit,
	isNumberKey,
	levelOutcome,
	storedMonitoring,
	tracingOutcome,
	writeOrReadBack,
	type SettingKey,
	type VisitChange,
} from './changes';
import { NUMBER_KEYS, NUMBER_SETTINGS, parseNumber } from './numberSettings';
import { useSettingSource } from './useSettingSource';

export type SettingsConfig = ReturnType<typeof useSettingsConfig>;

async function readLevels() {
	const body = await api.getLogLevels();
	if (!body?.core || !body?.probe) throw new Error('unexpected response');
	return body;
}

const keysOf = (edits: SettingsEdits) => Object.keys(edits) as SettingKey[];
const normalize = (key: SettingKey, raw: string) => (isNumberKey(key) ? parseNumber(key, raw) : raw);

export function useSettingsConfig() {
	const config = useSettingSource(api.getConfig);
	const pools = useSettingSource(api.getPoolMonitoring);
	const tracing = useSettingSource(api.getEnhancedTracing, () => true);
	const levels = useSettingSource(readLevels, data => !!data && !(data.core.applied && data.probe.applied));
	const { hour12, setHour12 } = useTimeFormat();
	const saving = useStore(s => s.settingsSaving);
	const edits = useStore(s => s.settingsEdits);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [submitted, setSubmitted] = useState<SettingsEdits>({});
	const unconfirmed = useStore(s => s.unconfirmedPools);

	const saved = useMemo(() => {
		const values: SettingsEdits = { 'time-format': hour12 ? '12h' : '24h' };
		if (config.data) {
			for (const key of NUMBER_KEYS) values[key] = config.data[key] ?? NUMBER_SETTINGS[key].fallback;
			values.continuous_attribution_enabled = String(config.data.continuous_attribution_enabled === 'true');
			values[SYSTEM_CHANGES_KEY] = String(systemChangesEnabled(config.data));
		}
		for (const p of pools.data ?? [])
			if (p.state !== 'flash_only') values[`pool:${p.pool}`] = String(p.state === 'monitored');
		if (tracing.data) values['enhanced-tracing'] = String(tracing.data.requested);
		if (levels.data)
			for (const service of LOG_SERVICES) values[`log-level:${service}`] = levels.data[service].stored ?? 'default';
		return values;
	}, [config.data, pools.data, tracing.data, levels.data, hour12]);

	useEffect(() => {
		if (config.data) setSystemChangesEnabled(systemChangesEnabled(config.data));
	}, [config.data]);

	// A reload or a later probe refresh can confirm a write whose response was lost.
	useEffect(() => {
		if (saving) return;
		const reenabled = (key: SettingKey) =>
			unconfirmed.includes(key) &&
			key.startsWith('pool:') &&
			!!pools.data &&
			storedMonitoring(pools.data.find(p => `pool:${p.pool}` === key)?.state, false) === edits[key];
		const matched = keysOf(edits).filter(key => normalize(key, edits[key]!) === saved[key] || reenabled(key));
		if (matched.length) useStore.getState().dropSettingsEdits(matched);
	}, [saved, edits, saving, unconfirmed, pools.data]);

	const unsaved = keysOf(edits).map(key => describeEdit(key, saved[key] ?? null, edits[key]!));

	function edit(key: SettingKey, raw: string) {
		setSaveError(null);
		const store = useStore.getState();
		if (normalize(key, raw) === saved[key]) store.dropSettingsEdits([key]);
		else store.setSettingsEdit(key, raw);
	}

	function discard() {
		setSaveError(null);
		setSubmitted(previous => {
			const kept = { ...previous };
			for (const key of keysOf(edits)) if (previous[key] === edits[key]) delete kept[key];
			return kept;
		});
		useStore.getState().dropSettingsEdits();
	}

	async function save() {
		if (useStore.getState().settingsSaving || unsaved.some(e => e.error)) return 0;
		useStore.setState({ settingsSaving: true });
		setSaveError(null);
		const confirmed: SettingKey[] = [];
		const unknown: SettingKey[] = [];
		const errors = new Set<string>();
		function check(key: SettingKey, stored: string | undefined, error?: string) {
			if (stored === undefined) {
				errors.add('Could not confirm the save. Check the stored values before discarding edits.');
			} else if (stored !== normalize(key, edits[key]!)) {
				errors.add(`Save failed: ${error ?? describeEdit(key, null, edits[key]!).label}`);
			} else confirmed.push(key);
		}
		try {
			const patch: Record<string, string> = {};
			for (const { key } of unsaved) {
				if (isNumberKey(key) || key === SYSTEM_CHANGES_KEY || key === 'continuous_attribution_enabled')
					patch[key] = normalize(key, edits[key]!)!;
			}
			if (keysOf(patch).length) {
				const { current, error } = await writeOrReadBack<Record<string, string>>(
					() => api.patchConfig(patch).then(() => patch),
					api.getConfig,
				);
				config.update(error === undefined ? config.data && { ...config.data, ...patch } : current);
				for (const key of keysOf(patch)) {
					const stored = current && key === SYSTEM_CHANGES_KEY ? String(systemChangesEnabled(current)) : current?.[key];
					check(key, stored, error);
				}
				if (current && SYSTEM_CHANGES_KEY in patch) setSystemChangesEnabled(systemChangesEnabled(current));
			}
			// Pool and log writes each return the whole collection. Keep responses in order.
			let drivesChanged = false;
			for (const { key } of unsaved) {
				if (!key.startsWith('pool:')) continue;
				const pool = key.slice('pool:'.length);
				const { current, error, refused } = await writeOrReadBack(
					() => api.setPoolMonitored(pool, edits[key] === 'true'),
					api.getPoolMonitoring,
				);
				if (!current && edits[key] === 'true' && (!refused || unconfirmed.includes(key))) unknown.push(key);
				pools.update(current);
				const state = current?.find(p => p.pool === pool)?.state;
				// Core refuses a second switch-on once the first, unconfirmed one has dropped the pool.
				const stored = current ? storedMonitoring(state, refused && !unconfirmed.includes(key)) : undefined;
				check(key, stored, error);
				if (stored === edits[key] || !current) drivesChanged = true;
			}
			if (drivesChanged) void useStore.getState().loadDrives();
			if (edits['enhanced-tracing'] !== undefined) {
				const { current, error } = await writeOrReadBack(
					() => (edits['enhanced-tracing'] === 'true' ? api.setEnhancedTracing(true) : api.clearEnhancedTracing()),
					api.getEnhancedTracing,
				);
				tracing.update(current);
				check('enhanced-tracing', current ? String(current.requested) : undefined, error);
			}
			for (const service of LOG_SERVICES) {
				const key = `log-level:${service}` as const;
				const choice = edits[key];
				if (choice === undefined) continue;
				const { current, error } = await writeOrReadBack<LogLevels>(
					() => (choice === 'default' ? api.clearLogLevel(service) : api.setLogLevel(service, choice as LogLevelName)),
					readLevels,
				);
				levels.update(current);
				check(key, current ? (current[service].stored ?? 'default') : undefined, error);
			}
			if (edits['time-format'] !== undefined) {
				setHour12(edits['time-format'] === '12h');
				check('time-format', edits['time-format']);
			}
			if (errors.size) setSaveError([...errors].join(' '));
			useStore.getState().dropSettingsEdits(confirmed);
			useStore.setState({ unconfirmedPools: unknown });
			setSubmitted(previous => ({ ...previous, ...edits }));
			return confirmed.length;
		} finally {
			useStore.setState({ settingsSaving: false });
		}
	}

	// Report a submitted value only while it matches Core, including after a late readback.
	const changes: VisitChange[] = [];
	for (const key of keysOf(submitted)) {
		const raw = submitted[key]!;
		if (edits[key] !== undefined) continue;
		const { label, anchor, to } = describeEdit(key, null, raw);
		if (key.startsWith('pool:') && raw === 'true' && pools.data && saved[key] === undefined) {
			changes.push({ id: key, label, anchor, value: 'monitoring exclusion removed', state: 'saved' });
			continue;
		}
		if (saved[key] !== normalize(key, raw)) continue;
		const change: VisitChange = { id: key, label, anchor, value: to, state: isNumberKey(key) ? 'saved' : 'applied' };
		if (key === 'enhanced-tracing' && tracing.data) Object.assign(change, tracingOutcome(tracing.data));
		if ((key === 'log-level:core' || key === 'log-level:probe') && levels.data)
			Object.assign(change, levelOutcome(levels.data[key === 'log-level:core' ? 'core' : 'probe']));
		changes.push(change);
	}

	return {
		saved: config.data,
		loadError: config.error,
		retry: config.retry,
		pools,
		levels,
		tracing,
		unsaved,
		changes,
		clear: () => setSubmitted({}),
		edit,
		discard,
		save,
		saving,
		saveError,
		value: (key: SettingKey) => edits[key] ?? saved[key] ?? '',
	};
}
