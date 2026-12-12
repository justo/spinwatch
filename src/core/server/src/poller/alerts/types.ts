import type { Database } from 'bun:sqlite';
import type { AlertSeverity, AlertSurface } from '@spinwatch/shared';

// Read-only view of the world handed to every rule on each evaluation pass.
// Rules query `db` directly (via db/queries helpers or inline SQL) and must not
// write — the engine owns all persistence.
export type AlertContext = {
	db: Database;
	config: Record<string, string>; // snapshot of the config table for this pass
	now: number; // unix seconds
	pollIntervalSeconds?: number;
};

// What a rule wants active right now. `key` is unique *within the rule*; the
// engine namespaces it as `${rule.id}:${key}` before storing, so rules never
// collide with each other and can use a short local key (a pool name, disk id…).
export type RuleDraft = {
	key: string;
	severity: AlertSeverity;
	title: string;
	detail?: string | null;
	context?: Record<string, unknown> | null;
	diskId?: number | null;
	pool?: string | null;
	surface?: AlertSurface; // defaults to 'global'
};

// Imperative alerts — raiseAlert calls whose rule id is NOT in the registry —
// are never reconciled by the engine, so every imperative source MUST name its
// clear path when it is introduced: who clears it, on what condition (e.g. the
// poller clears `topology_change` at startup via clearAlertsForRule, because a
// restart is that alert's documented resolution). The same applies to removing
// a rule from the registry: its active alerts orphan unless the removal ships
// a clearAlertsForRule sweep (#125).

// A rule inspects the world and declares the alerts that should be active. It is
// synchronous and side-effect free. Returning [] means "nothing from me right
// now" — the engine then clears any of this rule's previously-active alerts, so a
// rule self-gates simply by returning [] when its config flag is off.
//
// Adding a rule: a file in rules/ plus one entry in rules/index.ts and a unit
// test — no engine, route, or schema changes. Mirrors the enricher registry.
export type AlertRule = {
	id: string; // stable id; namespaces this rule's alert keys and owns them for reconcile
	// Active alerts from these rules take precedence for the same drive. Register them first.
	supersededBy?: readonly string[];
	// Clear as soon as undeclared, for a rule whose own state already moves only on probe samples.
	clearWithoutDwell?: boolean;
	evaluate: (ctx: AlertContext) => RuleDraft[];
};
