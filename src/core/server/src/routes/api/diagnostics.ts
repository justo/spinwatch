import type { Database } from 'bun:sqlite';
import {
	DIAGNOSTIC_IDENTIFIERS,
	DIAGNOSTIC_REASONS,
	DIAGNOSTIC_SECTIONS,
	type DiagnosticReportRequest,
} from '@spinwatch/shared';
import { Hono } from 'hono';
import { collectDiagnosticActivity } from '../../diagnostics/activity';
import { createDiagnosticAliases } from '../../diagnostics/aliases';
import { collectDiagnosticDrives } from '../../diagnostics/drives';
import { collectDiagnosticLogs } from '../../diagnostics/logs';
import { findUnlabelledValue, identifierLegend } from '../../diagnostics/privacy';
import { collectDiagnosticProcesses } from '../../diagnostics/processes';
import { log } from '../../log';

const REQUEST_KEYS = new Set(['reason', 'sections', 'identifiers']);

function reportRequest(body: unknown): Required<DiagnosticReportRequest> | null {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
	if (Object.keys(body).some(key => !REQUEST_KEYS.has(key))) return null;
	const { reason, sections, identifiers = 'labelled' } = body as Record<string, unknown>;
	const knownReason = DIAGNOSTIC_REASONS.find(value => value === reason);
	const knownIdentifiers = DIAGNOSTIC_IDENTIFIERS.find(value => value === identifiers);
	if (!knownReason || !knownIdentifiers) return null;
	if (!Array.isArray(sections) || sections.length > DIAGNOSTIC_SECTIONS.length) return null;
	const knownSections = DIAGNOSTIC_SECTIONS.filter(value => sections.includes(value));
	if (knownSections.length !== sections.length) return null;
	return { reason: knownReason, sections: knownSections, identifiers: knownIdentifiers };
}

function diskByDevice(db: Database) {
	const rows = db.prepare('SELECT device, disk_id FROM pool_memberships WHERE left_at IS NULL').all() as {
		device: string;
		disk_id: number;
	}[];
	return new Map(rows.map(row => [row.device, row.disk_id]));
}

export function diagnosticsRoutes(db: Database) {
	const app = new Hono();
	app.post('/diagnostics/report', async c => {
		c.header('Cache-Control', 'no-store');
		const request = reportRequest(await c.req.json<unknown>().catch(() => null));
		if (!request) return c.json({ error: 'invalid diagnostic report selection' }, 400);

		const alias = createDiagnosticAliases();
		const included = request.identifiers === 'included';
		const nowMs = Date.now();
		const now = Math.floor(nowMs / 1000);
		const version = process.env.SPINWATCH_VERSION ?? '0.0.0-dev';
		const commit = process.env.SPINWATCH_COMMIT ?? '';
		const sections = db.transaction(() => ({
			...(request.sections.includes('drives') && { drives: collectDiagnosticDrives(db, alias, now) }),
			...(request.sections.includes('activity') && { activity: collectDiagnosticActivity(db, alias, now) }),
			...(request.sections.includes('processes') && { processes: collectDiagnosticProcesses(db, alias, now) }),
		}))();
		const logs = request.sections.includes('logs')
			? await collectDiagnosticLogs(
					process.env.LOG_DIR ?? '',
					{ alias, diskByDevice: diskByDevice(db), identifiers: included },
					nowMs,
				)
			: undefined;
		const report = {
			schema_version: 1,
			spinwatch_version:
				/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:dev|alpha|beta|rc)(?:\.\d{1,6})?)?(?:\+[a-f0-9]{7,40})?$/.test(version)
					? version
					: null,
			spinwatch_commit: /^(?:[a-f0-9]{7,12}|[a-f0-9]{40})$/.test(commit) ? commit : null,
			reason: request.reason,
			identifiers: request.identifiers,
			sections: { ...sections, ...(logs && { logs }) },
			...(included && { legend: identifierLegend(db, alias) }),
		};
		if (!included) {
			const path = findUnlabelledValue(report);
			if (path) {
				log.error('diagnostic report failed its privacy check', { path });
				return c.json({ error: 'report failed its privacy check' }, 500);
			}
		}
		return c.json(report);
	});
	return app;
}
