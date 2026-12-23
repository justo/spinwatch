// Credentials masked out of command lines before they are stored (#608). The probe
// masks at capture (src/probe/internal/secretmask); this is the same rules, for older
// probes and stored rows. Both are tested against that package's cases.json.

export const SECRET_MASK = '[redacted]';

type Style = 'all' | 'attached' | 'after-colon' | 'after-percent' | 'after-pass';

const SECRET_IN_NAME =
	/password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|credential|cookie|authorization/;
const SECRET_WORDS = new Set(['pass', 'pwd', 'pw', 'auth']);
const NAMED_VALUE = /^(["'(]*-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)([=:])(.+)$/s;
const FLAG_ONLY = /^--?[A-Za-z][A-Za-z0-9_.-]*$/;
const URL_USERINFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@:]*):[^\s/@]+@/g;
const KEY_SHAPED = /[A-Za-z0-9_+]{32,}/g;
const SEPARATORS = new Set([';', '&&', '||', '|']);
const HEADER_NAME = /^["']?([A-Za-z][A-Za-z0-9_-]*):$/;
const HEADER_PREFIX = /^[ \t\n]+(?:(?:bearer|basic)[ \t\n]+)?/i;
const AUTH_SCHEME = /^(bearer|basic)$/i;

const PROGRAM_FLAGS: Record<string, Record<string, Style>> = {
	sshpass: { '-p': 'all' },
	mysql: { '-p': 'attached' },
	mariadb: { '-p': 'attached' },
	mysqldump: { '-p': 'attached' },
	mysqladmin: { '-p': 'attached' },
	curl: { '-u': 'after-colon', '--user': 'after-colon', '--proxy-user': 'after-colon' },
	smbclient: { '-U': 'after-percent', '--user': 'after-percent' },
	smbcacls: { '-U': 'after-percent', '--user': 'after-percent' },
	rpcclient: { '-U': 'after-percent', '--user': 'after-percent' },
	'redis-cli': { '-a': 'all' },
	openssl: { '-passin': 'after-pass', '-passout': 'after-pass', '-pass': 'after-pass', '-k': 'all' },
};

const basename = (arg: string) => arg.replace(/\/+$/, '').split('/').pop() || arg;

function secretName(name: string): boolean {
	const words = name
		.replace(/^["'(-]+/, '')
		.toLowerCase()
		.split(/[-_.]+/);
	return words.some(w => SECRET_WORDS.has(w)) || SECRET_IN_NAME.test(words.join(''));
}

function maskValue(style: Style, value: string): string {
	const cut = (sep: string) => {
		const at = value.indexOf(sep);
		return at < 0 ? value : `${value.slice(0, at)}${sep}${SECRET_MASK}`;
	};
	if (style === 'after-colon') return cut(':');
	if (style === 'after-percent') return cut('%');
	if (style === 'after-pass') return value.startsWith('pass:') ? `pass:${SECRET_MASK}` : value;
	return SECRET_MASK + (/["']$/.exec(value)?.[0] ?? '');
}

// Preserve a quote opened before the name or around a longer command
// whose final value was already masked by maskQuotedSecrets.
const closingQuote = (name: string, value: string) =>
	/["']/.test(name) || value === SECRET_MASK + "'" || value === SECRET_MASK + '"'
		? (/["']$/.exec(value)?.[0] ?? '')
		: '';

function maskKeys(token: string): string {
	return token.replace(KEY_SHAPED, run =>
		/[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) ? SECRET_MASK : run,
	);
}

function maskArg(arg: string, program: string, setPending: (style: Style) => void): string {
	const unwrapped = arg.replace(URL_USERINFO, `$1:${SECRET_MASK}@`);
	const flags = PROGRAM_FLAGS[program];
	if (flags) {
		const style = flags[unwrapped];
		if (style) {
			if (style !== 'attached') setPending(style);
			return unwrapped;
		}
		for (const [flag, flagStyle] of Object.entries(flags)) {
			if (flag.startsWith('--') && unwrapped.startsWith(`${flag}=`))
				return `${flag}=${maskValue(flagStyle, unwrapped.slice(flag.length + 1))}`;
			if (flag.length === 2 && unwrapped.startsWith(flag) && unwrapped.length > 2)
				return flag + maskValue(flagStyle, unwrapped.slice(2));
		}
	}
	const named = NAMED_VALUE.exec(unwrapped);
	if (named && secretName(named[1]!)) {
		if (AUTH_SCHEME.test(named[3]!)) setPending('all');
		const prefix = named[2] === ':' ? (HEADER_PREFIX.exec(named[3]!)?.[0] ?? '') : '';
		return `${named[1]}${named[2]}${prefix}${SECRET_MASK}${closingQuote(named[1]!, named[3]!)}`;
	}
	const header = HEADER_NAME.exec(unwrapped);
	if ((FLAG_ONLY.test(unwrapped) && secretName(unwrapped)) || (header && secretName(header[1]!))) {
		setPending('all');
		return unwrapped;
	}
	if (AUTH_SCHEME.test(unwrapped)) {
		setPending('all');
		return unwrapped;
	}
	const masked = unwrapped.split(',').map(maskNamed).join(',');
	if (masked === unwrapped && /[ \t\n]/.test(arg)) return maskCommand(unwrapped);
	return maskKeys(masked);
}

// Mount-style option lists: user=u,password=x
function maskNamed(pair: string): string {
	const named = NAMED_VALUE.exec(pair);
	return named && secretName(named[1]!)
		? `${named[1]}${named[2]}${SECRET_MASK}${closingQuote(named[1]!, named[3]!)}`
		: pair;
}

// A process's arguments. argv[0] is kept, so the executable survives.
export function maskArgv(args: readonly string[]): string[] {
	let program = '';
	let pending: Style | null = null;
	const one = (arg: string, i: number): string => {
		if (i === 0) {
			program = basename(arg);
			const header = HEADER_NAME.exec(arg);
			if (header && secretName(header[1]!)) pending = 'all';
			return maskNamed(arg);
		}
		if (SEPARATORS.has(arg)) {
			program = '';
			pending = null;
			return arg;
		}
		if (pending && AUTH_SCHEME.test(arg)) return arg;
		if (pending && !arg.startsWith('-')) {
			const style: Style = pending;
			pending = null;
			return maskValue(style, arg);
		}
		pending = null;
		const out = maskArg(arg, program, style => {
			pending = style;
		});
		if (PROGRAM_FLAGS[basename(arg)] && pending === null) program = basename(arg);
		return out;
	};
	return args.map((arg, i) => {
		if (arg.length < 2 || !arg.endsWith(';')) return one(arg, i);
		const out = `${one(arg.slice(0, -1), i)};`;
		program = '';
		pending = null;
		return out;
	});
}

const QUOTED_RUN = /"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'/g;
const QUOTED_SPACE = '\u0001';
const QUOTED_TAB = '\u0002';
const HEADER_RUN = /^([A-Za-z][A-Za-z0-9_-]*):\s/;

// Keep quoted arguments together for exports. Header rules still read separate words.
export function maskCommandWithQuotedArgs(command: string): string {
	const joined = command.replace(QUOTED_RUN, run => {
		const header = HEADER_RUN.exec(run.slice(1));
		if (header && secretName(header[1]!)) return run;
		return run.replaceAll(' ', QUOTED_SPACE).replaceAll('\t', QUOTED_TAB);
	});
	return maskCommand(joined).replaceAll(QUOTED_SPACE, ' ').replaceAll(QUOTED_TAB, '\t');
}

const QUOTED_START = /(?:^|[\s"'(=])(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)(=|[ \t]+)["']/;
const QUOTED_VALUE = /^(?:"(?:[^"\\]|\\.)*"|'[^']*')/s;

// Follow the outer quote and one nested inside it through text.
function openQuotes(text: string, outer: string, inner: string): [string, string] {
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === '\\' && (outer !== "'" || inner)) i++;
		else if (c !== '"' && c !== "'") continue;
		else if (c === outer) outer = inner = '';
		else if (c === inner) inner = '';
		// An unpaired apostrophe in a word like O'Brien in a process title.
		else if (c === "'" && i > 0 && /^[A-Za-z]'[A-Za-z][^'\s]*(?:\s|$)/.test(text.slice(i - 1))) continue;
		else if (!outer) outer = c;
		else inner = c;
	}
	return [outer, inner];
}

// Mask named values before splitting on whitespace. A truncated quoted
// credential consumes the rest of the captured line.
function maskQuotedSecrets(command: string): string {
	if (!/["']/.test(command)) return command;
	let out = '';
	let from = 0;
	let at = 0;
	let scanned = 0;
	let outer = '';
	let inner = '';
	for (;;) {
		const match = QUOTED_START.exec(command.slice(at));
		if (!match) break;
		const name = match[1]!;
		const start = at + match.index + match[0].length - 1;
		if ((match[2] !== '=' && !name.startsWith('-')) || !secretName(name)) {
			at = start; // this quote may open a command with its own secrets
			continue;
		}
		[outer, inner] = openQuotes(command.slice(scanned, start), outer, inner);
		scanned = start;
		out += command.slice(from, start) + SECRET_MASK;
		if (command[start] === outer || command[start] === inner) {
			from = at = start; // keep the closing quote of an empty assignment
			continue;
		}
		const value = QUOTED_VALUE.exec(command.slice(start));
		if (!value) return out;
		from = start + value[0].length;
		at = scanned = from;
	}
	return out + command.slice(from);
}

// A shell command string, its spacing kept.
export function maskCommand(command: string): string {
	const parts = maskQuotedSecrets(command).match(/\S+|\s+/g) ?? [];
	const at = parts.flatMap((part, i) => (part.trim() ? [i] : []));
	const words = at.map(i => parts[i]!);
	const masked: string[] = [];
	let start = 0;
	words.forEach((word, i) => {
		if (SEPARATORS.has(word)) {
			masked.push(...maskArgv(words.slice(start, i)), word);
			start = i + 1;
		} else if (word.endsWith(';')) {
			masked.push(...maskArgv(words.slice(start, i + 1)));
			start = i + 1;
		}
	});
	masked.push(...maskArgv(words.slice(start)));
	at.forEach((i, j) => {
		parts[i] = masked[j]!;
	});
	return parts.join('');
}

// A stored command line is argv joined by spaces.
export const maskCommandLine = (commandLine: string) => (commandLine ? maskCommand(commandLine) : commandLine);
