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
	// What setup blocks on (#243). Only disk.query: it is the sole drive
	// discovery (#241). Everything else degrades instead.
	Required bool `json:"required,omitempty"`
}

const roleUnauthenticated = "no_authz_required"

// roleReadonlyAdmin is the credential's own role, granted only where no _READ
// role reaches a method: system.info, which beats system.general.config for the
// timezone because that one also returns the UI's TLS private key (#236).
const roleReadonlyAdmin = "READONLY_ADMIN"

// The credential already makes mutation impossible; this catches a mis-scoped
// key being exercised, and makes the permitted set reviewable in one place.
var allowlist = []Method{
	{"auth.mechanism_choices", roleUnauthenticated, "negotiate the API-key mechanism before login", false},
	{"auth.me", roleUnauthenticated, "what the key is allowed to do, read at connect (#243)", false},
	{"core.get_methods", roleUnauthenticated, "capability detection at connect", false},
	{"core.get_jobs", roleUnauthenticated, "live feed of every middleware task (#237)", false},
	{"disk.query", "DISK_READ", "pool membership (#231); configured HDD Standby (#291)", true},
	{"app.query", "APPS_READ", "container identity, replacing docker.sock (#232)", false},
	{"systemdataset.config", "POOL_READ", "system dataset on a monitored pool (#225)", false},
	// DockerService's role_prefix: plugins/docker/update.py#L44 at TS-25.10.5.
	{"docker.config", "DOCKER_READ", "apps dataset and Docker data-root on a monitored pool (#345)", false},
	{"pool.dataset.attachments", "DATASET_READ", "what uses this dataset (#235)", false},
	{"pool.scrub.query", "POOL_SCRUB_READ", "scheduled-task registry (#236)", false},
	{"cronjob.query", "SYSTEM_CRON_READ", "scheduled-task registry (#236); SpinWatch-tagged jobs, for remedy status (#427)", false},
	{"pool.snapshottask.query", "SNAPSHOT_TASK_READ", "scheduled-task registry (#236)", false},
	{"cloudsync.query", "CLOUD_SYNC_READ", "scheduled-task registry (#236)", false},
	{"cloud_backup.query", "CLOUD_BACKUP_READ", "scheduled-task registry (#236)", false},
	// SNAPSHOT_TASK, not an rsync role: middleware's RsyncTaskService sets that prefix.
	{"rsynctask.query", "SNAPSHOT_TASK_READ", "scheduled-task registry (#236)", false},
	{"replication.query", "REPLICATION_TASK_READ", "scheduled-task registry (#236)", false},
	{"system.info", roleReadonlyAdmin, "the timezone cron schedules fire in (#236); the release remedies gate on (#427)", false},
	// No _READ role was captured for it; a READONLY_ADMIN key was, on the rig (#429).
	{"initshutdownscript.query", roleReadonlyAdmin, "SpinWatch-tagged init scripts, for remedy status (#427)", false},
	{"audit.query", "SYSTEM_AUDIT_READ", "attribute a wake to an audited API call", false},
	{"api_key.query", "API_KEY_READ", "warn before our own key expires (#243)", false},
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
