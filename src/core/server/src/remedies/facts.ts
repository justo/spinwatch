import type { CronJobFact, InitScriptFact } from './types';

export type TaggedEntries = {
	version: string | null;
	initScripts: InitScriptFact[] | null;
	cronJobs: CronJobFact[] | null;
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

function initScript(v: unknown): InitScriptFact | null {
	if (!isObj(v) || typeof v.id !== 'number' || typeof v.enabled !== 'boolean') return null;
	return {
		id: v.id,
		type: str(v.type),
		command: str(v.command),
		when: str(v.when),
		enabled: v.enabled,
		timeout: typeof v.timeout === 'number' ? v.timeout : 0,
		comment: str(v.comment),
	};
}

function cronJob(v: unknown): CronJobFact | null {
	if (!isObj(v) || typeof v.id !== 'number' || typeof v.enabled !== 'boolean') return null;
	const s = isObj(v.schedule) ? v.schedule : {};
	return {
		id: v.id,
		command: str(v.command),
		description: str(v.description),
		user: str(v.user),
		enabled: v.enabled,
		stdoutHidden: v.stdout_hidden === true,
		stderrHidden: v.stderr_hidden === true,
		schedule: { minute: str(s.minute), hour: str(s.hour), dom: str(s.dom), month: str(s.month), dow: str(s.dow) },
	};
}

// A list the probe could not read is null on the wire and stays null here; a
// malformed entry is dropped rather than failing the whole list.
function list<T>(v: unknown, parse: (e: unknown) => T | null): T[] | null {
	if (!Array.isArray(v)) return null;
	return v.flatMap(e => {
		const p = parse(e);
		return p ? [p] : [];
	});
}

// The probe ships on its own cycle, so this validates rather than casts. Null
// means the payload cannot be trusted at all.
export function readTaggedEntries(raw: unknown): TaggedEntries | null {
	if (!isObj(raw)) return null;
	return {
		version: str(raw.version).trim() || null,
		initScripts: list(raw.init_scripts, initScript),
		cronJobs: list(raw.cron_jobs, cronJob),
	};
}
