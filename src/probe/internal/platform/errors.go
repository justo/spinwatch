package platform

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	truenas "github.com/truenas/api-client-go"
)

// Match with errors.Is, and never collapse: reconnect, send the operator to
// setup (#243), and branch on the capability are three different responses.
var (
	ErrNotConfigured = errors.New("platform credential not configured")
	ErrUnreachable   = errors.New("middlewared unreachable")
	ErrAuth          = errors.New("platform credential rejected")
	ErrNotAllowed    = errors.New("method is not on the read-only allowlist")
	ErrUnsupported   = errors.New("method not available on this TrueNAS release")
	ErrNotThisNAS    = errors.New("not this NAS")
)

// The client sets Errno from this set on connection-level failures. It exports
// the custom TrueNAS codes but not these.
const (
	errnoENETUNREACH  = 101
	errnoECONNABORTED = 103
	errnoETIMEDOUT    = 110
	errnoECONNREFUSED = 111
	errnoEHOSTUNREACH = 113
)

// transportShape is positive evidence the socket failed. By error shape, never
// by message text.
func transportShape(err error) bool {
	if err == nil {
		return false
	}
	var timeout *truenas.CallTimeoutError
	if errors.As(err, &timeout) {
		return true
	}
	var clientErr *truenas.ClientError
	if errors.As(err, &clientErr) {
		switch clientErr.Errno {
		case errnoENETUNREACH, errnoECONNABORTED, errnoETIMEDOUT, errnoECONNREFUSED, errnoEHOSTUNREACH:
			return true
		}
	}
	return false
}

// transportFailure treats anything that is not a middlewared reply as a dead
// socket. Only valid on an established connection: during connect the client
// reports a refused credential as a plain errors.New, which this would misread,
// so connect uses transportShape.
func transportFailure(err error) bool {
	if err == nil {
		return false
	}
	if transportShape(err) {
		return true
	}
	var clientErr *truenas.ClientError
	var validation *truenas.ValidationErrors
	return !errors.As(err, &clientErr) && !errors.As(err, &validation)
}

// unsupportedMethod reports whether middlewared has no such method, which is
// how a release difference arrives: #233 forbids branching on a version string,
// so absence is the signal.
func unsupportedMethod(err error) bool {
	var clientErr *truenas.ClientError
	return errors.As(err, &clientErr) && clientErr.Errno == truenas.ENoMethod
}

func classify(phase string, err error) error {
	switch {
	case err == nil:
		return nil
	case transportFailure(err):
		return fmt.Errorf("%w: %s: %w", ErrUnreachable, phase, err)
	case unsupportedMethod(err):
		return fmt.Errorf("%w: %s: %w", ErrUnsupported, phase, err)
	default:
		return fmt.Errorf("%s: %w", phase, err)
	}
}

// scrub exists because the client accepts a filesystem path as key material and
// puts it verbatim in "Key file not found: %s" — the path is then the secret. It
// also trims a key it cannot parse and quotes the line at fault, so those forms go too.
func scrub(msg string, key Secret) string {
	whole := strings.TrimSpace(key.Reveal())
	if whole == "" {
		return msg
	}
	forms := []string{whole}
	for line := range strings.Lines(whole) {
		// Shorter lines are structure, such as a JSON brace, and would mangle the message.
		if line = strings.TrimSpace(line); len(line) >= minScrubbedLine {
			forms = append(forms, line)
		}
	}
	for _, form := range forms {
		quoted := strconv.Quote(form)
		msg = strings.ReplaceAll(msg, quoted[1:len(quoted)-1], secretMask)
		msg = strings.ReplaceAll(msg, form, secretMask)
	}
	return msg
}

const minScrubbedLine = 8

// The client quotes pieces of a key it cannot parse, or lines from a key file.
var quotedText = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)

// Classify is classify for a caller holding its own session (OpenSession).
func Classify(phase string, err error) error { return classify(phase, err) }

// Scrub is scrub for a caller reporting its own session's errors.
func Scrub(msg string, key Secret) string { return scrub(msg, key) }
