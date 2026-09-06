package platform

import (
	"slices"
	"strings"
)

// Role is the reviewable invariant, not decoration: READONLY_ADMIN is every
// role ending in _READ, so anything else here is outside the credential's reach
// or can mutate. allowlist_test.go fails the build on one. Cited on #242.
type Method struct {
	Name string `json:"name"`
	Role string `json:"role"`
	Why  string `json:"why"`
	// Required marks a role whose absence stops the app rather than costing a
	// feature. It is what setup blocks on (#243): disk.query is the only drive
	// discovery there is once #241 removes blkid, so a key without DISK_READ
	// cannot run SpinWatch at all. Everything else degrades.
	Required bool `json:"required,omitempty"`
}

const roleUnauthenticated = "no_authz_required"

// The credential already makes mutation impossible; this catches a mis-scoped
// key being exercised, and makes the permitted set reviewable in one place.
var allowlist = []Method{
	{"auth.mechanism_choices", roleUnauthenticated, "negotiate the API-key mechanism before login", false},
	{"auth.me", roleUnauthenticated, "what the key is allowed to do, read at connect (#243)", false},
	{"core.get_methods", roleUnauthenticated, "capability detection at connect", false},
	{"core.get_jobs", roleUnauthenticated, "live feed of every middleware task (#237)", false},
	{"disk.query", "DISK_READ", "pool membership, replacing startup-only blkid (#231)", true},
	{"app.query", "APPS_READ", "container identity, replacing docker.sock (#232)", false},
	{"systemdataset.config", "POOL_READ", "system dataset on a monitored pool (#225)", false},
	{"pool.dataset.attachments", "DATASET_READ", "what uses this dataset (#235)", false},
	{"pool.scrub.query", "POOL_SCRUB_READ", "scheduled-task registry (#236)", false},
	{"cronjob.query", "SYSTEM_CRON_READ", "scheduled-task registry (#236)", false},
	{"audit.query", "SYSTEM_AUDIT_READ", "attribute a wake to an audited API call", false},
	{"zfs.resource.query", "ZFS_RESOURCE_READ", "dataset mounts, 25.10+ (#234)", false},
}

var allowedByName = func() map[string]Method {
	byName := make(map[string]Method, len(allowlist))
	for _, method := range allowlist {
		byName[method.Name] = method
	}
	return byName
}()

func Allowed(name string) bool {
	_, allowed := allowedByName[name]
	return allowed
}

// Methods returns the allowlist sorted by name.
func Methods() []Method {
	sorted := slices.Clone(allowlist)
	slices.SortFunc(sorted, func(a, b Method) int { return strings.Compare(a.Name, b.Name) })
	return sorted
}

// RequiredRoles and OptionalRoles are derived from the allowlist so a method
// added there is covered by the privilege check without a second edit.
func RequiredRoles() []string { return rolesWhere(true) }

func OptionalRoles() []string { return rolesWhere(false) }

func rolesWhere(required bool) []string {
	var roles []string
	for _, method := range allowlist {
		if method.Role == roleUnauthenticated || method.Required != required {
			continue
		}
		if !slices.Contains(roles, method.Role) {
			roles = append(roles, method.Role)
		}
	}
	slices.Sort(roles)
	return roles
}
