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
	namedValue   = regexp.MustCompile(`^(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)([=:])(.+)$`)
	flagOnly     = regexp.MustCompile(`^--?[A-Za-z][A-Za-z0-9_.-]*$`)
	urlUserinfo  = regexp.MustCompile(`([A-Za-z][A-Za-z0-9+.-]*://[^\s/@:]*):[^\s/@]+@`)
	keyShaped    = regexp.MustCompile(`[A-Za-z0-9_+]{32,}`)
	hasUpper     = regexp.MustCompile(`[A-Z]`)
	hasLower     = regexp.MustCompile(`[a-z]`)
	hasDigit     = regexp.MustCompile(`[0-9]`)
	tokens       = regexp.MustCompile(`\S+|\s+`)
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
	name = strings.ToLower(strings.TrimLeft(name, "-"))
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
	return Mask
}

func maskKeys(token string) string {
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
	for i, arg := range args {
		if i == 0 {
			out[i] = arg
			if m := namedValue.FindStringSubmatch(arg); m != nil && secretName(m[1]) {
				out[i] = m[1] + m[2] + Mask
			}
			program = path.Base(arg)
			continue
		}
		if separators[arg] || strings.HasSuffix(arg, ";") {
			out[i], program, pending = arg, "", ""
			continue
		}
		if pending != "" && !strings.HasPrefix(arg, "-") {
			out[i], pending = maskValue(pending, arg), ""
			continue
		}
		pending = ""
		out[i] = maskArg(arg, program, &pending)
		if _, known := programFlags[path.Base(arg)]; known && pending == "" {
			program = path.Base(arg)
		}
	}
	return out
}

func maskArg(arg, program string, pending *string) string {
	if strings.ContainsAny(arg, " \t\n") {
		return Command(arg)
	}
	arg = urlUserinfo.ReplaceAllString(arg, "${1}:"+Mask+"@")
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
		return m[1] + m[2] + Mask
	}
	if flagOnly.MatchString(arg) && secretName(arg) {
		*pending = "all"
		return arg
	}
	return maskKeys(arg)
}

// Command masks a shell command string, keeping its spacing.
func Command(cmd string) string {
	parts := tokens.FindAllString(cmd, -1)
	var words []string
	var idx []int
	for i, p := range parts {
		if strings.TrimSpace(p) != "" {
			words = append(words, p)
			idx = append(idx, i)
		}
	}
	masked := maskSegments(words)
	for j, i := range idx {
		parts[i] = masked[j]
	}
	return strings.Join(parts, "")
}

// Each command in a shell line starts its own argv.
func maskSegments(words []string) []string {
	out := make([]string, 0, len(words))
	start := 0
	for i, w := range words {
		if separators[w] || strings.HasSuffix(w, ";") {
			out = append(out, Argv(words[start:i])...)
			out = append(out, w)
			start = i + 1
		}
	}
	return append(out, Argv(words[start:])...)
}
