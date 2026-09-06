package platform

import (
	"context"
	"errors"
	"fmt"
)

// Why a candidate credential was accepted or refused. The code is what the
// setup form branches on; the message is what it shows (#243).
type VerdictCode string

const (
	VerdictOK          VerdictCode = "ok"
	VerdictInvalid     VerdictCode = "invalid"      // the config itself is incomplete
	VerdictUnreachable VerdictCode = "unreachable"  // nothing answered at that address
	VerdictAuthFailed  VerdictCode = "auth_failed"  // revoked, expired, or wrong
	VerdictMissingRole VerdictCode = "missing_role" // authenticated, but cannot do the job
)

type Verdict struct {
	OK        bool        `json:"ok"`
	Code      VerdictCode `json:"code"`
	Message   string      `json:"message"`
	Privilege *Privilege  `json:"privilege,omitempty"`
}

// Validate dials a candidate credential on its own connection, so it answers
// for the key the operator just typed rather than for the live one — which may
// be a different host entirely.
func (s *Supervisor) Validate(ctx context.Context, cfg Config) Verdict {
	if err := cfg.Validate(); err != nil {
		return Verdict{Code: VerdictInvalid, Message: scrub(err.Error(), cfg.Key)}
	}

	conn, _, _, err := s.connect(ctx, cfg)
	if err != nil {
		return failureVerdict(cfg, err)
	}
	defer conn.Close()

	privCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	priv, err := fetchPrivilege(privCtx, conn)
	cancel()
	if err != nil {
		// Authentication already succeeded, so the key is real. Not being able to
		// read auth.me costs the advisory, not the install.
		s.log.Warn("platform: could not read auth.me for the candidate key", "err", err)
		return Verdict{OK: true, Code: VerdictOK, Message: "connected and authenticated"}
	}

	if !priv.Usable() {
		return Verdict{
			Code:      VerdictMissingRole,
			Message:   missingRoleMessage(priv),
			Privilege: &priv,
		}
	}
	return Verdict{OK: true, Code: VerdictOK, Message: "connected and authenticated", Privilege: &priv}
}

func failureVerdict(cfg Config, err error) Verdict {
	msg := scrub(err.Error(), cfg.Key)
	switch {
	case errors.Is(err, ErrAuth):
		return Verdict{Code: VerdictAuthFailed, Message: "the API key was rejected — it may have been revoked or expired"}
	case errors.Is(err, ErrNotConfigured):
		return Verdict{Code: VerdictInvalid, Message: msg}
	default:
		return Verdict{Code: VerdictUnreachable, Message: fmt.Sprintf("cannot reach %s: %s", cfg.URI(), msg)}
	}
}

func missingRoleMessage(priv Privilege) string {
	who := priv.Account
	if who == "" {
		who = "this key's user"
	} else {
		who = "user " + who
	}
	return fmt.Sprintf("authenticated, but %s lacks %s — add the READONLY_ADMIN role to its privilege",
		who, joinRoles(priv.MissingRequired))
}

func joinRoles(roles []string) string {
	switch len(roles) {
	case 0:
		return "no roles"
	case 1:
		return roles[0]
	}
	out := roles[0]
	for _, role := range roles[1 : len(roles)-1] {
		out += ", " + role
	}
	return out + " and " + roles[len(roles)-1]
}
