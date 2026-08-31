package platform

import (
	"errors"
	"fmt"
	"strings"

	truenas "github.com/truenas/api-client-go"
)

// The transport's sentinels, matched with errors.Is. They exist because the
// responses are opposite: ErrUnreachable is a transient reconnect and nothing
// else, ErrAuth sends the operator to setup (#243), ErrUnsupported means branch
// on the capability instead. Never collapse them into one "platform error", the
// way hostcmd never collapses ErrHostBinaryNotFound into ErrHostNamespace.
var (
	// ErrNotConfigured means no usable credential. The pre-setup state.
	ErrNotConfigured = errors.New("platform credential not configured")
	// ErrUnreachable means the connection failed, dropped, or was never made.
	ErrUnreachable = errors.New("middlewared unreachable")
	// ErrAuth means middlewared answered and rejected the credential.
	ErrAuth = errors.New("platform credential rejected")
	// ErrNotAllowed means the caller asked for a method not in allowlist.go.
	ErrNotAllowed = errors.New("method is not on the read-only allowlist")
	// ErrUnsupported means the method does not exist on this release.
	ErrUnsupported = errors.New("method not available on this TrueNAS release")
)

// Linux errno values as middlewared reports them. The client sets Errno from
// this set on connection-level failures; it exports the custom TrueNAS codes
// but not these, so they are restated here.
const (
	errnoENETUNREACH  = 101
	errnoECONNABORTED = 103
	errnoETIMEDOUT    = 110
	errnoECONNREFUSED = 111
	errnoEHOSTUNREACH = 113
)

// transportShape reports positive evidence that the socket failed: a call
// timeout, or a ClientError carrying a connection-level errno. Classified by
// shape, never by message text.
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

// transportFailure reports whether err ended the connection rather than
// answering the call.
//
// On an established connection every reply from middlewared arrives as a
// ClientError or a ValidationErrors, so anything else — a websocket write
// error, say — reached us from the socket. This default must not be used
// during connect: the client reports a refused credential as a plain
// errors.New, which this would read as a dead socket. Connect uses
// transportShape instead, and treats everything else as the server answering.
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

// classify maps a call or login failure onto a sentinel. phase names what was
// being attempted, so the wrapped message stays diagnosable.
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

// scrub removes the key from a message before it is stored or logged.
//
// Nothing in the client echoes the key back, but it accepts a filesystem path
// in place of key material and puts that path in "Key file not found: %s" —
// and the path is then the secret. One belt for one brace: an error that
// reaches Status or a log line has been through here.
func scrub(msg string, key Secret) string {
	if key.Empty() {
		return msg
	}
	return strings.ReplaceAll(msg, key.Reveal(), secretMask)
}
