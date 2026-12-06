// Alert rule registry.
//
// A rule declares the alerts that should currently be active (see ../types.ts).
// The engine evaluates each rule every pass, raises/updates its drafts, and
// clears any of the rule's previously-active alerts that are no longer declared.
//
// Adding a rule: a file in this directory + one entry below + a unit test — no
// engine, route, or schema edits. Order is not significant (each rule owns its
// own key namespace). The remaining planned rule is update-available (#129).
//
// The bar for a rule (#115): it must tell the user something they couldn't see
// by glancing at the dashboard. Restating a visible chart doesn't qualify —
// that's why there is no wake-count rule here (#131).

import type { AlertRule } from '../types';
import { attributionFailingRule } from './attributionFailing';
import { attributionNoPathsRule } from './attributionNoPaths';
import { driveNeverSleepsRule } from './driveNeverSleeps';
import { driveVanishedRule } from './driveVanished';
import { newWakerRule } from './newWaker';
import { poolAppDataRule } from './poolAppData';
import { poolHealthRule } from './poolHealth';
import { poolMemberNotSleepingRule } from './poolMemberNotSleeping';
import { poolStoppedSleepingRule } from './poolStoppedSleeping';
import { poolSystemDatasetRule } from './poolSystemDataset';
import { probeIncompatibleRule } from './probeIncompatible';
import { probeSensorStoppedRule } from './probeSensorStopped';
import { probeUnreachableRule } from './probeUnreachable';
import { remedyLapsedRule } from './remedyLapsed';
import { standbyDisabledRule } from './standbyDisabled';

export const rules: AlertRule[] = [
	probeUnreachableRule,
	probeIncompatibleRule,
	probeSensorStoppedRule,
	attributionNoPathsRule,
	attributionFailingRule,
	driveVanishedRule,
	poolHealthRule,
	poolSystemDatasetRule,
	poolStoppedSleepingRule,
	driveNeverSleepsRule,
	poolMemberNotSleepingRule,
	standbyDisabledRule,
	newWakerRule,
	poolAppDataRule,
	remedyLapsedRule,
];
