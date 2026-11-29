// Credentials masked out of command lines before they are stored (#608). The probe
// masks at capture (src/probe/internal/secretmask); this is the same rules, for older
// probes and stored rows. Both are tested against that package's cases.json.

export const SECRET_MASK = '[redacted]';

type Style = 'all' | 'attached' | 'after-colon' | 'after-percent' | 'after-pass';

const SECRET_IN_NAME =
	/password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|credential|cookie|authorization/;
const SECRET_WORDS = new Set(['pass', 'pwd', 'pw', 'auth']);
const NAMED_VALUE = /^(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)([=:])(.+)$/s;
const FLAG_ONLY = /^--?[A-Za-z][A-Za-z0-9_.-]*$/;
const URL_USERINFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@:]*):[^\s/@]+@/g;
const KEY_SHAPED = /[A-Za-z0-9_+]{32,}/g;
const SEPARATORS = new Set([';', '&&', '||', '|']);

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
const isSeparator = (arg: string) => SEPARATORS.has(arg) || arg.endsWith(';');

function secretName(name: string): boolean {
	const words = name
		.replace(/^-+/, '')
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
	return SECRET_MASK;
}

function maskKeys(token: string): string {
	return token.replace(KEY_SHAPED, run =>
		/[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) ? SECRET_MASK : run,
	);
}

function maskArg(arg: string, program: string, setPending: (style: Style) => void): string {
	if (/[ \t\n]/.test(arg)) return maskCommand(arg);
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
	if (named && secretName(named[1]!)) return `${named[1]}${named[2]}${SECRET_MASK}`;
	if (FLAG_ONLY.test(unwrapped) && secretName(unwrapped)) {
		setPending('all');
		return unwrapped;
	}
	return maskKeys(unwrapped);
}

// A process's arguments. argv[0] is kept, so the executable survives.
export function maskArgv(args: readonly string[]): string[] {
	let program = '';
	let pending: Style | null = null;
	return args.map((arg, i) => {
		if (i === 0) {
			program = basename(arg);
			const named = NAMED_VALUE.exec(arg);
			return named && secretName(named[1]!) ? `${named[1]}${named[2]}${SECRET_MASK}` : arg;
		}
		if (isSeparator(arg)) {
			program = '';
			pending = null;
			return arg;
		}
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
	});
}

// A shell command string, its spacing kept.
export function maskCommand(command: string): string {
	const parts = command.match(/\S+|\s+/g) ?? [];
	const at = parts.flatMap((part, i) => (part.trim() ? [i] : []));
	const words = at.map(i => parts[i]!);
	const masked: string[] = [];
	let start = 0;
	words.forEach((word, i) => {
		if (isSeparator(word)) {
			masked.push(...maskArgv(words.slice(start, i)), word);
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
