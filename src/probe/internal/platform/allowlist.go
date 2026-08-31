package platform

import (
	"slices"
	"strings"
)

// Method is one permitted middleware call.
//
// Role is the READONLY_ADMIN role that grants it, and it is the reviewable
// invariant, not decoration: READONLY_ADMIN is defined as every role ending in
// `_READ`, and CRUDService derives `.query`'s role from role_prefix as `_READ`,
// so an entry whose role is neither `no_authz_required` nor `*_READ` is either
// outside the credential's reach or capable of mutating. allowlist_test.go
// fails the build on one. Roles are cited on #242.
type Method struct {
	Name string `json:"name"`
	Role string `json:"role"`
	Why  string `json:"why"`
}

// roleUnauthenticated marks a method middlewared serves with no authorization
// check at all.
const roleUnauthenticated = "no_authz_required"

// allowlist is every method the probe may call. Adding one is a deliberate,
// reviewed act: the credential already makes mutation impossible, so this
// exists to document intent and to catch a mis-scoped key being exercised.
//
// Nothing private is here, and nothing private can be: Connect sends
// core.set_options with private_methods false. The one private method the epic
// once wanted, smb.status, is why #239 shells out to the host smbstatus binary
// instead.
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

// Allowed reports whether name may be called.
func Allowed(name string) bool {
	_, ok := allowedNames[name]
	return ok
}

// Methods returns the allowlist, sorted by name.
func Methods() []Method {
	out := slices.Clone(allowlist)
	slices.SortFunc(out, func(a, b Method) int { return strings.Compare(a.Name, b.Name) })
	return out
}
