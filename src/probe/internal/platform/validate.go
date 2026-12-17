package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// The code is what the setup form branches on; the message is what it shows.
type VerdictCode string

const (
	VerdictOK          VerdictCode = "ok"
	VerdictInvalid     VerdictCode = "invalid"      // the config itself is incomplete
	VerdictUnreachable VerdictCode = "unreachable"  // nothing answered at that address
	VerdictAuthFailed  VerdictCode = "auth_failed"  // revoked, expired, or wrong
	VerdictMissingRole VerdictCode = "missing_role" // authenticated, but cannot do the job
	VerdictNotThisNAS  VerdictCode = "not_this_nas" // the address is not one of this NAS's own
)

type Verdict struct {
	HostID    string      `json:"host_id,omitempty"`
	Version   string      `json:"version,omitempty"`
	OK        bool        `json:"ok"`
	Code      VerdictCode `json:"code"`
	Message   string      `json:"message"`
	Privilege *Privilege  `json:"privilege,omitempty"`
	Key       *KeyStatus  `json:"key,omitempty"`
}

// Validate dials the candidate on its own connection: it answers for the key
// just typed, which may name a different host than the live one.
func (s *Supervisor) Validate(ctx context.Context, cfg Config) Verdict {
	if err := cfg.Validate(); err != nil {
		return Verdict{Code: VerdictInvalid, Message: scrub(err.Error(), cfg.Key)}
	}

	conn, _, _, err := s.connect(ctx, cfg)
	if err != nil {
		return failureVerdict(cfg, err)
	}
	defer conn.Close()

	// system.host_id is readable with READONLY_ADMIN and survived a reboot on both rigs (#439);
	// an unavailable identity blocks managed changes, but never read-only monitoring.
	identityCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	defer cancel()
	var hostID string
	if raw, err := conn.CallRawContext(identityCtx, "system.host_id"); err == nil {
		if json.Unmarshal(raw, &hostID) != nil {
			hostID = ""
		}
	}
	hostID = strings.TrimSpace(hostID)
	// Same release field as TaggedEntries; never gate writes on another connection's cached release.
	var info struct {
		Version string `json:"version"`
	}
	if raw, err := conn.CallRawContext(identityCtx, "system.info"); err == nil {
		if json.Unmarshal(raw, &info) != nil {
			info.Version = ""
		}
	}
	version := strings.TrimSpace(info.Version)
	facts := s.inspect(ctx, conn, cfg)
	if facts.priv == nil {
		// The key already authenticated; losing auth.me costs the advisory only.
		s.log.Warn("platform: could not read auth.me for the candidate key")
		return Verdict{OK: true, Code: VerdictOK, Message: "connected and authenticated", Key: facts.key, HostID: hostID, Version: version}
	}

	if !facts.priv.Usable() {
		return Verdict{
			Code:      VerdictMissingRole,
			Message:   missingRoleMessage(*facts.priv),
			Privilege: facts.priv,
			Key:       facts.key,
		}
	}
	return Verdict{
		HostID:    hostID,
		Version:   version,
		OK:        true,
		Code:      VerdictOK,
		Message:   "connected and authenticated",
		Privilege: facts.priv,
		Key:       facts.key,
	}
}

func failureVerdict(cfg Config, err error) Verdict {
	msg := scrub(err.Error(), cfg.Key)
	switch {
	case errors.Is(err, ErrAuth):
		return Verdict{Code: VerdictAuthFailed, Message: "the API key was rejected. It may have been revoked or expired"}
	case errors.Is(err, ErrNotConfigured):
		return Verdict{Code: VerdictInvalid, Message: msg}
	case errors.Is(err, ErrNotThisNAS):
		return Verdict{Code: VerdictNotThisNAS, Message: msg + ". SpinWatch connects only to the NAS it runs on"}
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
	return fmt.Sprintf("authenticated, but %s lacks %s. Add the READONLY_ADMIN role to its privilege",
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
