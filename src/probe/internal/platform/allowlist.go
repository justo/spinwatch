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
}

const roleUnauthenticated = "no_authz_required"

// The credential already makes mutation impossible; this catches a mis-scoped
// key being exercised, and makes the permitted set reviewable in one place.
var allowlist = []Method{
	{"auth.mechanism_choices", roleUnauthenticated, "negotiate the API-key mechanism before login"},
	{"core.get_methods", roleUnauthenticated, "capability detection at connect"},
	{"core.get_jobs", roleUnauthenticated, "live feed of every middleware task (#237)"},
	{"disk.query", "DISK_READ", "pool membership, replacing startup-only blkid (#231)"},
	{"app.query", "APPS_READ", "container identity, replacing docker.sock (#232)"},
	{"systemdataset.config", "POOL_READ", "system dataset on a monitored pool (#225)"},
	{"pool.dataset.attachments", "DATASET_READ", "what uses this dataset (#235)"},
	{"pool.scrub.query", "POOL_SCRUB_READ", "scheduled-task registry (#236)"},
	{"cronjob.query", "SYSTEM_CRON_READ", "scheduled-task registry (#236)"},
	{"audit.query", "SYSTEM_AUDIT_READ", "attribute a wake to an audited API call"},
	{"zfs.resource.query", "ZFS_RESOURCE_READ", "dataset mounts, 25.10+ (#234)"},
}

var allowedNames = func() map[string]Method {
	m := make(map[string]Method, len(allowlist))
	for _, method := range allowlist {
		m[method.Name] = method
	}
	return m
}()

func Allowed(name string) bool {
	_, ok := allowedNames[name]
	return ok
}

// Methods returns the allowlist sorted by name.
func Methods() []Method {
	out := slices.Clone(allowlist)
	slices.SortFunc(out, func(a, b Method) int { return strings.Compare(a.Name, b.Name) })
	return out
}
