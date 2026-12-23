// Package secretmask removes credentials from command lines before anything stores
// them (#608). core/server/src/secretMask.ts is the same rules in TypeScript; both
// are tested against cases.json.
package secretmask

import (
	"path"
	"regexp"
	"strings"
)

// Mask replaces every secret value.
const Mask = "[redacted]"

var (
	nameWords    = regexp.MustCompile(`[-_.]+`)
	secretInName = regexp.MustCompile(`password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|credential|cookie|authorization`)
	secretWord   = map[string]bool{"pass": true, "pwd": true, "pw": true, "auth": true}
	namedValue   = regexp.MustCompile(`(?s)^(["'(]*-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)([=:])(.+)$`)
	flagOnly     = regexp.MustCompile(`^--?[A-Za-z][A-Za-z0-9_.-]*$`)
	urlUserinfo  = regexp.MustCompile(`([A-Za-z][A-Za-z0-9+.-]*://[^\s/@:]*):[^\s/@]+@`)
	keyShaped    = regexp.MustCompile(`[A-Za-z0-9_+]{32,}`)
	hasUpper     = regexp.MustCompile(`[A-Z]`)
	hasLower     = regexp.MustCompile(`[a-z]`)
	hasDigit     = regexp.MustCompile(`[0-9]`)
	tokens       = regexp.MustCompile(`\S+|\s+`)
	quotedStart  = regexp.MustCompile(`(?:^|[\s"'(=])(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)(=|[ \t]+)["']`)
	quotedValue  = regexp.MustCompile(`(?s)^(?:"(?:[^"\\]|\\.)*"|'[^']*')`)
	headerName   = regexp.MustCompile(`^["']?([A-Za-z][A-Za-z0-9_-]*):$`)
	headerPrefix = regexp.MustCompile(`(?i)^[ \t\n]+(?:(?:bearer|basic)[ \t\n]+)?`)
	authScheme   = regexp.MustCompile(`(?i)^(bearer|basic)$`)
	trailQuote   = regexp.MustCompile(`["']$`)
	apostrophe   = regexp.MustCompile(`^[A-Za-z]'[A-Za-z][^'\s]*(?:\s|$)`)
)

// Programs that take a secret in a short flag or positionally.
var programFlags = map[string]map[string]string{
	"sshpass":    {"-p": "all"},
	"mysql":      {"-p": "attached"},
	"mariadb":    {"-p": "attached"},
	"mysqldump":  {"-p": "attached"},
	"mysqladmin": {"-p": "attached"},
	"curl":       {"-u": "after-colon", "--user": "after-colon", "--proxy-user": "after-colon"},
	"smbclient":  {"-U": "after-percent", "--user": "after-percent"},
	"smbcacls":   {"-U": "after-percent", "--user": "after-percent"},
	"rpcclient":  {"-U": "after-percent", "--user": "after-percent"},
	"redis-cli":  {"-a": "all"},
	"openssl":    {"-passin": "after-pass", "-passout": "after-pass", "-pass": "after-pass", "-k": "all"},
}

var separators = map[string]bool{";": true, "&&": true, "||": true, "|": true}

func secretName(name string) bool {
	name = strings.ToLower(strings.TrimLeft(name, "\"'(-"))
	words := nameWords.Split(name, -1)
	for _, w := range words {
		if secretWord[w] {
			return true
		}
	}
	return secretInName.MatchString(strings.Join(words, ""))
}

func maskValue(style, value string) string {
	switch style {
	case "after-colon":
		if user, _, ok := strings.Cut(value, ":"); ok {
			return user + ":" + Mask
		}
		return value
	case "after-percent":
		if user, _, ok := strings.Cut(value, "%"); ok {
			return user + "%" + Mask
		}
		return value
	case "after-pass":
		if strings.HasPrefix(value, "pass:") {
			return "pass:" + Mask
		}
		return value
	}
	return Mask + trailQuote.FindString(value)
}

// Preserve a quote opened before the name or around a longer command
// whose final value was already masked by maskQuotedSecrets.
func closingQuote(name, value string) string {
	if strings.ContainsAny(name, `"'`) || value == Mask+"'" || value == Mask+`"` {
		return trailQuote.FindString(value)
	}
	return ""
}

func maskKeys(token string) string {
	if len(token) < 32 {
		return token
	}
	return keyShaped.ReplaceAllStringFunc(token, func(run string) string {
		if hasUpper.MatchString(run) && hasLower.MatchString(run) && hasDigit.MatchString(run) {
			return Mask
		}
		return run
	})
}

// Argv masks secrets in a process's arguments. argv[0] is kept, so the executable
// and anything matched on it survive.
func Argv(args []string) []string {
	out := make([]string, len(args))
	program := ""
	pending := "" // the style for the next token, set by the flag before it
	one := func(i int, arg string) string {
		if i == 0 {
			program = path.Base(arg)
			if m := headerName.FindStringSubmatch(arg); m != nil && secretName(m[1]) {
				pending = "all"
			}
			return maskNamed(arg)
		}
		if separators[arg] {
			program, pending = "", ""
			return arg
		}
		if pending != "" && authScheme.MatchString(arg) {
			return arg
		}
		if pending != "" && !strings.HasPrefix(arg, "-") {
			style := pending
			pending = ""
			return maskValue(style, arg)
		}
		pending = ""
		masked := maskArg(arg, program, &pending)
		if _, known := programFlags[path.Base(arg)]; known && pending == "" {
			program = path.Base(arg)
		}
		return masked
	}
	for i, arg := range args {
		if len(arg) < 2 || !strings.HasSuffix(arg, ";") {
			out[i] = one(i, arg)
			continue
		}
		out[i] = one(i, arg[:len(arg)-1]) + ";"
		program, pending = "", ""
	}
	return out
}

func maskArg(arg, program string, pending *string) string {
	if strings.Contains(arg, "://") {
		arg = urlUserinfo.ReplaceAllString(arg, "${1}:"+Mask+"@")
	}
	if flags := programFlags[program]; flags != nil {
		if style, ok := flags[arg]; ok {
			if style != "attached" {
				*pending = style
			}
			return arg
		}
		for flag, style := range flags {
			if value, ok := strings.CutPrefix(arg, flag+"="); ok && strings.HasPrefix(flag, "--") {
				return flag + "=" + maskValue(style, value)
			}
			if len(flag) == 2 && strings.HasPrefix(arg, flag) && len(arg) > 2 {
				return flag + maskValue(style, arg[2:])
			}
		}
	}
	if m := namedValue.FindStringSubmatch(arg); m != nil && secretName(m[1]) {
		if authScheme.MatchString(m[3]) {
			*pending = "all"
		}
		prefix := ""
		if m[2] == ":" {
			prefix = headerPrefix.FindString(m[3])
		}
		return m[1] + m[2] + prefix + Mask + closingQuote(m[1], m[3])
	}
	h := headerName.FindStringSubmatch(arg)
	if (flagOnly.MatchString(arg) && secretName(arg)) || (h != nil && secretName(h[1])) || authScheme.MatchString(arg) {
		*pending = "all"
		return arg
	}
	pairs := strings.Split(arg, ",")
	for i, p := range pairs {
		pairs[i] = maskNamed(p)
	}
	masked := strings.Join(pairs, ",")
	if masked == arg && strings.ContainsAny(arg, " \t\n") {
		return Command(arg)
	}
	return maskKeys(masked)
}

// Mount-style option lists: user=u,password=x
func maskNamed(pair string) string {
	if m := namedValue.FindStringSubmatch(pair); m != nil && secretName(m[1]) {
		return m[1] + m[2] + Mask + closingQuote(m[1], m[3])
	}
	return pair
}

// openQuotes follows the outer quote and one nested inside it through text.
func openQuotes(text string, outer, inner byte) (byte, byte) {
	for i := 0; i < len(text); i++ {
		c := text[i]
		switch {
		case c == '\\' && (outer != '\'' || inner != 0):
			i++
		case c != '"' && c != '\'':
			continue
		case c == outer:
			outer, inner = 0, 0
		case c == inner:
			inner = 0
		case c == '\'' && i > 0 && apostrophe.MatchString(text[i-1:]):
			// An unpaired apostrophe in a word like O'Brien in a process title.
			continue
		case outer == 0:
			outer = c
		default:
			inner = c
		}
	}
	return outer, inner
}

// Mask named values before splitting on whitespace. A truncated quoted
// credential consumes the rest of the captured line.
func maskQuotedSecrets(cmd string) string {
	if !strings.ContainsAny(cmd, `"'`) {
		return cmd
	}
	var out strings.Builder
	from, at, scanned := 0, 0, 0
	var outer, inner byte
	for {
		rest := cmd[at:]
		m := quotedStart.FindStringSubmatchIndex(rest)
		if m == nil {
			break
		}
		name := rest[m[2]:m[3]]
		start := at + m[1] - 1
		if (rest[m[4]] != '=' && name[0] != '-') || !secretName(name) {
			at = start // this quote may open a command with its own secrets
			continue
		}
		outer, inner = openQuotes(cmd[scanned:start], outer, inner)
		scanned = start
		out.WriteString(cmd[from:start])
		out.WriteString(Mask)
		if cmd[start] == outer || cmd[start] == inner {
			from, at = start, start // keep the closing quote of an empty assignment
			continue
		}
		value := quotedValue.FindString(cmd[start:])
		if value == "" {
			return out.String()
		}
		from = start + len(value)
		at, scanned = from, from
	}
	if from == 0 {
		return cmd
	}
	out.WriteString(cmd[from:])
	return out.String()
}

// Command masks a shell command string, keeping its spacing.
func Command(cmd string) string {
	return maskCommand(cmd, nil)
}

// Only the title needs splitting. Each remaining argv slot is already a
// complete argument, including any spaces inside a password.
func maskCommand(cmd string, tail []string) string {
	parts := tokens.FindAllString(maskQuotedSecrets(cmd), -1)
	var words []string
	var idx []int
	for i, p := range parts {
		if strings.TrimSpace(p) != "" {
			words = append(words, p)
			idx = append(idx, i)
		}
	}
	masked := maskSegments(append(words, tail...))
	for j, i := range idx {
		parts[i] = masked[j]
	}
	for _, arg := range masked[len(idx):] {
		parts = append(parts, " ", arg)
	}
	return strings.Join(parts, "")
}

// Each command in a shell line starts its own argv.
func maskSegments(words []string) []string {
	out := make([]string, 0, len(words))
	start := 0
	for i, w := range words {
		if separators[w] {
			out = append(out, Argv(words[start:i])...)
			out = append(out, w)
			start = i + 1
		} else if strings.HasSuffix(w, ";") {
			out = append(out, Argv(words[start:i+1])...)
			start = i + 1
		}
	}
	return append(out, Argv(words[start:])...)
}
