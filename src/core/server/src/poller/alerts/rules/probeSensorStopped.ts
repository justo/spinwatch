import { readProbeSensorFailures } from '../../../db/queries/probeSensors';
import type { AlertRule, RuleDraft } from '../types';

export const probeSensorStoppedRule: AlertRule = {
	id: 'probe_sensor_stopped',
	evaluate(ctx): RuleDraft[] {
		const failures = readProbeSensorFailures(ctx.config, ctx.now) ?? [];
		return failures
			.filter(sensor => !sensor.running)
			.map(({ name }) => ({
				key: name,
				severity: 'warn',
				title: `Probe sensor stopped: ${name}`,
				detail: 'The probe will retry automatically. See System for details.',
				context: { sensor: name },
			}));
	},
};
