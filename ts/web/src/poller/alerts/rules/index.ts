// Alert rule registry.
//
// A rule declares the alerts that should currently be active (see ../types.ts).
// The engine evaluates each rule every pass, raises/updates its drafts, and
// clears any of the rule's previously-active alerts that are no longer declared.
//
// Adding a rule: a file in this directory + one entry below + a unit test — no
// engine, route, or schema edits. Order is not significant (each rule owns its
// own key namespace). Future rules land here: spin-down readiness (#75),
// container-keeps-pool-awake (#77/#78), unexplained-wake spikes (#76).

import type { AlertRule } from '../types';
import { highWakeFrequencyRule } from './highWakeFrequency';

export const rules: AlertRule[] = [highWakeFrequencyRule];
