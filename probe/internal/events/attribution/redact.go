package attribution

import (
	"regexp"
	"strings"
)

// Redaction for process command lines (#173).
//
// A full argv dump of every host process is the most sensitive thing the probe
// can produce: it carries paths, hostnames, and occasionally secrets passed as
// arguments. Snapshots are redacted here, server-side, with no opt-out — there
// is no caller that needs the cleartext value, so offering it would be pure
// downside.
//
// Redaction is deliberately over-broad. It only ever replaces a *value*, never
// a flag name, and signatures match on program names, subcommands and flag
// names — so wrongly redacting `--key-file=/etc/ssl/host.pem` costs the
// knowledge base nothing, while missing one real credential is permanent. When
// the two directions are that asymmetric, the wide net is correct.

// Placeholder substituted for any value judged sensitive.
const redactedValue = "<redacted>"

// Substrings that make an option name credential-shaped. Matched
// case-insensitively anywhere in the option name, so `--db-password`,
// `--AUTH_TOKEN` and `--apiKey` are all covered.
//
// Extend this list freely: the cost of a false positive is one unreadable
// argument value in a support bundle.
var sensitiveKeyParts = []string{
	"password", "passwd", "pwd",
	"token", "secret", "credential",
	"apikey", "api-key", "api_key",
	"accesskey", "access-key", "access_key",
	"auth",
	"key",
	"bearer",
	"session",
	"cookie",
	"passphrase",
}

var (
	// `--option=value`, `-o=value`, or a bare `KEY=value` environment-style
	// assignment. Group 1 is the option name, group 2 the value to drop.
	assignmentRE = regexp.MustCompile(`^(-{0,2}[A-Za-z0-9_.-]+)=(.*)$`)

	// Userinfo in a URL: scheme://user:password@host. Only the password half is
	// replaced — the username and host are useful context and rarely secret.
	urlUserinfoRE = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://[^:/?#\s]+):[^@/?#\s]*@`)
)

// isSensitiveKey reports whether an option name looks like it introduces a
// credential. Leading dashes are ignored so `--token` and `token` behave alike.
func isSensitiveKey(name string) bool {
	n := strings.ToLower(strings.TrimLeft(name, "-"))
	if n == "" {
		return false
	}
	for _, part := range sensitiveKeyParts {
		if strings.Contains(n, part) {
			return true
		}
	}
	return false
}

// redactArgs returns argv with credential-shaped values replaced. Three shapes
// are handled:
//
//	--password=hunter2      → --password=<redacted>
//	--password hunter2      → --password <redacted>
//	https://u:hunter2@host  → https://u:<redacted>@host
//
// The returned slice is always a fresh allocation, so callers may keep it
// without aliasing the input.
func redactArgs(args []string) []string {
	out := make([]string, 0, len(args))
	// Set when the previous argument was a bare sensitive flag, meaning this
	// argument is its value.
	expectValue := false

	for _, arg := range args {
		switch {
		case expectValue:
			// A flag never follows a sensitive flag as its value; if one does,
			// the sensitive flag was a boolean and this is the next option.
			if strings.HasPrefix(arg, "-") {
				out = append(out, redactURLs(arg))
			} else {
				out = append(out, redactedValue)
			}
			expectValue = false

		case assignmentRE.MatchString(arg):
			m := assignmentRE.FindStringSubmatch(arg)
			if isSensitiveKey(m[1]) {
				out = append(out, m[1]+"="+redactedValue)
			} else {
				out = append(out, redactURLs(arg))
			}

		case strings.HasPrefix(arg, "-") && isSensitiveKey(arg):
			// Bare sensitive flag — its value is the next argument.
			out = append(out, arg)
			expectValue = true

		default:
			out = append(out, redactURLs(arg))
		}
	}
	return out
}

// redactURLs replaces the password half of any URL userinfo in s.
func redactURLs(s string) string {
	return urlUserinfoRE.ReplaceAllString(s, "$1:"+redactedValue+"@")
}
