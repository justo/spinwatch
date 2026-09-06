package platform

import (
	"context"
	"encoding/json"
	"slices"
	"sort"
)

// What the credential can do, read from auth.me rather than asked of the
// operator (#243). auth.me is authorization_required=False, so it answers
// before we know whether anything else will.
type Privilege struct {
	// Fully expanded: a READONLY_ADMIN key enumerates every _READ role rather
	// than naming the parent.
	Roles []string `json:"roles"`
	// A key that can write to the NAS. Setup proceeds anyway and advises.
	FullAdmin bool `json:"full_admin"`
	// LOCAL / API_KEY / SYS_ADMIN. Diagnostic only — it confirms we are
	// authenticated the way we think we are.
	Attributes []string `json:"account_attributes,omitempty"`
	Account    string   `json:"account,omitempty"`
	// Roles the allowlist needs and this key lacks, split by whether their
	// absence stops the app or only costs a feature.
	MissingRequired []string `json:"missing_required_roles,omitempty"`
	MissingOptional []string `json:"missing_optional_roles,omitempty"`
}

// Usable reports whether the app can function with this key at all.
func (p Privilege) Usable() bool { return len(p.MissingRequired) == 0 }

// roleSet is middleware's ejson codec: `roles` arrives as {"$set": [...]},
// not a plain array. Decoding it with a naive []string tag yields an empty
// list and makes every key look under-privileged.
type roleSet []string

func (r *roleSet) UnmarshalJSON(data []byte) error {
	var plain []string
	if err := json.Unmarshal(data, &plain); err == nil {
		*r = plain
		return nil
	}
	var wrapped struct {
		Set []string `json:"$set"`
	}
	if err := json.Unmarshal(data, &wrapped); err != nil {
		return err
	}
	*r = wrapped.Set
	return nil
}

type authMe struct {
	PwName    string `json:"pw_name"`
	Privilege struct {
		Roles     roleSet `json:"roles"`
		Allowlist []struct {
			Method   string `json:"method"`
			Resource string `json:"resource"`
		} `json:"allowlist"`
	} `json:"privilege"`
	AccountAttributes []string `json:"account_attributes"`
}

// The authorisation grant itself, not a label, so it cannot drift out of sync
// with what the key can really do. FULL_ADMIN and SYS_ADMIN say the same thing
// and are checked as corroboration, not as the test.
func (m authMe) fullAdmin() bool {
	for _, entry := range m.Privilege.Allowlist {
		if entry.Method == "*" && entry.Resource == "*" {
			return true
		}
	}
	return slices.Contains(m.Privilege.Roles, "FULL_ADMIN") ||
		slices.Contains(m.AccountAttributes, "SYS_ADMIN")
}

func fetchPrivilege(ctx context.Context, conn Conn) (Privilege, error) {
	raw, err := conn.CallRawContext(ctx, "auth.me")
	if err != nil {
		return Privilege{}, classify("auth.me", err)
	}
	var me authMe
	if err := json.Unmarshal(raw, &me); err != nil {
		return Privilege{}, err
	}
	return me.privilege(), nil
}

func (m authMe) privilege() Privilege {
	roles := slices.Clone([]string(m.Privilege.Roles))
	sort.Strings(roles)
	p := Privilege{
		Roles:      roles,
		FullAdmin:  m.fullAdmin(),
		Attributes: m.AccountAttributes,
		Account:    m.PwName,
	}
	if p.FullAdmin {
		return p
	}
	for _, role := range RequiredRoles() {
		if !slices.Contains(roles, role) {
			p.MissingRequired = append(p.MissingRequired, role)
		}
	}
	for _, role := range OptionalRoles() {
		if !slices.Contains(roles, role) {
			p.MissingOptional = append(p.MissingOptional, role)
		}
	}
	return p
}
