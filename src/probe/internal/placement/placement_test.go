package placement

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"
)

func testLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// A TrueNAS-shaped mount table: an HDD pool holding the system dataset and the
// apps dataset, plus ordinary data datasets that must stay silent.
func truenasTable() map[string]string {
	return map[string]string{
		"/mnt/pool2":               "pool2",
		"/mnt/pool2/shared":        "pool2/shared",
		"/mnt/pool2/backups":       "pool2/backups",
		"/var/db/system":           "pool2/.system",
		"/var/db/system/cores":     "pool2/.system/cores",
		"/var/db/system/rrd-mynas": "pool2/.system/rrd-mynas",
		"/mnt/.ix-apps":            "pool2/ix-apps",
		"/mnt/.ix-apps/docker":     "pool2/ix-apps/docker",
	}
}

func factFor(facts []Fact, kind Kind) (Fact, bool) {
	for _, f := range facts {
		if f.Kind == kind {
			return f, true
		}
	}
	return Fact{}, false
}

func TestWellKnownFacts_SystemAndAppDatasets(t *testing.T) {
	facts := canonicalMountFacts(truenasTable())
	if len(facts) != 2 {
		t.Fatalf("facts = %+v, want exactly one system and one app_data finding", facts)
	}

	sys, ok := factFor(facts, SystemDataset)
	if !ok {
		t.Fatal("no system_dataset fact")
	}
	if sys.Pool != "pool2" || sys.Dataset != "pool2/.system" || sys.Path != "/var/db/system" {
		t.Errorf("system fact = %+v, want the dataset mounted at /var/db/system", sys)
	}

	app, ok := factFor(facts, AppData)
	if !ok {
		t.Fatal("no app_data fact")
	}
	if app.Dataset != "pool2/ix-apps" || app.Path != "/mnt/.ix-apps" {
		t.Errorf("app fact = %+v, want the dataset mounted at /mnt/.ix-apps", app)
	}
}

// The whole point of matching on the mountpoint: an `ix-apps` or `.system` left
// behind by a migration, a replication target or an imported foreign pool sits
// at the inherited default path, not the canonical one, and must stay silent —
// it is not keeping that pool awake.
func TestWellKnownFacts_LeftoverDatasetsOnOtherPoolsAreIgnored(t *testing.T) {
	table := truenasTable()
	table["/mnt/oldpool/ix-apps"] = "oldpool/ix-apps"
	table["/mnt/oldpool/.system"] = "oldpool/.system"
	table["/mnt/backup/ix-apps"] = "backup/ix-apps"

	facts := canonicalMountFacts(table)
	if len(facts) != 2 {
		t.Fatalf("facts = %+v, want only the two live datasets on pool2", facts)
	}
	for _, f := range facts {
		if f.Pool != "pool2" {
			t.Errorf("fact %+v names a pool other than the live one", f)
		}
	}
}

// A pool whose only ix-apps is a leftover produces nothing at all, rather than
// falling back to the name match.
func TestWellKnownFacts_LeftoverAloneYieldsNothing(t *testing.T) {
	table := map[string]string{
		"/mnt/oldpool":         "oldpool",
		"/mnt/oldpool/ix-apps": "oldpool/ix-apps",
		"/mnt/oldpool/.system": "oldpool/.system",
	}
	if facts := canonicalMountFacts(table); len(facts) != 0 {
		t.Errorf("facts = %+v, want none — nothing is mounted at a canonical path", facts)
	}
}

// The pre-Docker k3s dataset has no canonical mountpoint and cannot be live on
// any host meeting the OpenZFS >= 2.3.0 floor, so it is never a finding.
func TestWellKnownFacts_LegacyK3sDatasetIgnored(t *testing.T) {
	table := map[string]string{"/mnt/pool2/ix-applications": "pool2/ix-applications"}
	if facts := canonicalMountFacts(table); len(facts) != 0 {
		t.Errorf("facts = %+v, want none for the pre-Docker apps dataset", facts)
	}
}

// `.system` children mount under SYSDATASET_PATH, not at it, so the exact
// match collapses the hierarchy to the one dataset worth naming.
func TestWellKnownFacts_SystemChildrenCollapseToTheParent(t *testing.T) {
	table := map[string]string{
		"/var/db/system":        "pool2/.system",
		"/var/db/system/cores":  "pool2/.system/cores",
		"/var/db/system/samba4": "pool2/.system/samba4",
	}
	facts := canonicalMountFacts(table)
	if len(facts) != 1 || facts[0].Dataset != "pool2/.system" {
		t.Fatalf("facts = %+v, want a single pool2/.system finding", facts)
	}
}

func TestWellKnownFacts_IgnoresOrdinaryDatasets(t *testing.T) {
	table := map[string]string{
		"/mnt/mypool":        "mypool",
		"/mnt/mypool/shared": "mypool/shared",
	}
	if facts := canonicalMountFacts(table); len(facts) != 0 {
		t.Errorf("facts = %+v, want none — no canonical mount here", facts)
	}
}

func TestWellKnownFacts_SortedByPoolThenDataset(t *testing.T) {
	// Only one pool can hold each canonical mount, so ordering is exercised
	// across the two kinds on the same pool.
	table := map[string]string{
		"/mnt/.ix-apps":  "zpool/ix-apps",
		"/var/db/system": "apool/.system",
	}
	facts := canonicalMountFacts(table)
	if facts[0].Dataset != "apool/.system" || facts[1].Dataset != "zpool/ix-apps" {
		t.Fatalf("order = %+v, want apool before zpool", facts)
	}
}

func TestDockerRootFact_ResolvesLongestMountpoint(t *testing.T) {
	f, ok := dockerRootFact(truenasTable(), "/mnt/.ix-apps/docker")
	if !ok {
		t.Fatal("docker root under a monitored pool produced no fact")
	}
	if f.Pool != "pool2" || f.Dataset != "pool2/ix-apps/docker" {
		t.Errorf("fact = %+v, want the ix-apps/docker dataset on pool2", f)
	}
}

func TestDockerRootFact_OffPoolRootYieldsNothing(t *testing.T) {
	// The recommended configuration: Docker on the boot pool, which never
	// appears in the mount table because it has no rotational member.
	if _, ok := dockerRootFact(truenasTable(), "/var/lib/docker"); ok {
		t.Error("docker root outside every monitored pool must produce no fact")
	}
}

func TestDockerRootFact_EmptyRoot(t *testing.T) {
	if _, ok := dockerRootFact(truenasTable(), "   "); ok {
		t.Error("blank docker root must produce no fact")
	}
}

func TestResolveDataset_MatchesWholePathComponents(t *testing.T) {
	table := map[string]string{
		"/mnt/tank":        "tank",
		"/mnt/tank-backup": "tankbackup",
	}
	ds, ok := resolveDataset(table, "/mnt/tank-backup/docker")
	if !ok || ds != "tankbackup" {
		t.Errorf("resolveDataset = %q,%v — /mnt/tank must not claim /mnt/tank-backup", ds, ok)
	}
	if _, ok := resolveDataset(table, "/mnt/tankyou"); ok {
		t.Error("/mnt/tankyou must not resolve to /mnt/tank")
	}
}

func TestCollect_CombinesDockerRootWithMountTable(t *testing.T) {
	c := NewCollector(truenasTable, func() (string, error) { return "/mnt/.ix-apps/docker", nil }, testLog())
	facts := c.Facts()
	if len(facts) != 3 {
		t.Fatalf("facts = %+v, want system + app_data + docker_root", facts)
	}
	if _, ok := factFor(facts, DockerRoot); !ok {
		t.Error("docker_root fact missing")
	}
}

func TestCollect_DockerFailureDegradesToMountTableFacts(t *testing.T) {
	c := NewCollector(truenasTable, func() (string, error) { return "", errors.New("socket gone") }, testLog())
	facts := c.Facts()
	if len(facts) != 2 {
		t.Fatalf("facts = %+v, want the two mount-table findings to survive a Docker failure", facts)
	}
	if _, ok := factFor(facts, DockerRoot); ok {
		t.Error("docker_root fact present despite the lookup failing")
	}
}

func TestCollect_NoDockerSocket(t *testing.T) {
	c := NewCollector(truenasTable, nil, testLog())
	if len(c.Facts()) != 2 {
		t.Error("mount-table findings must stand without a Docker socket")
	}
}

func TestCollect_EmptyMountTableYieldsEmptyNotNil(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, nil, testLog())
	facts := c.Facts()
	if facts == nil || len(facts) != 0 {
		t.Errorf("facts = %v, want an empty non-nil slice", facts)
	}
}

func TestFacts_CachesUntilTTLExpires(t *testing.T) {
	calls := 0
	c := NewCollector(truenasTable, func() (string, error) {
		calls++
		return "/mnt/.ix-apps/docker", nil
	}, testLog())
	now := time.Unix(1_700_000_000, 0)
	c.now = func() time.Time { return now }

	c.Facts()
	c.Facts()
	if calls != 1 {
		t.Fatalf("docker lookups = %d within the TTL, want 1", calls)
	}

	now = now.Add(DefaultTTL + time.Second)
	c.Facts()
	if calls != 2 {
		t.Fatalf("docker lookups = %d after the TTL, want 2", calls)
	}
}

func TestFacts_ReturnsACopy(t *testing.T) {
	c := NewCollector(truenasTable, nil, testLog())
	first := c.Facts()
	first[0].Pool = "mutated"
	if c.Facts()[0].Pool == "mutated" {
		t.Error("Facts must not hand out the cached slice")
	}
}

// The parent `.system` mount is what middleware puts at SYSDATASET_PATH, with
// every child nested inside it (mount_hierarchy), so children present without
// it is not a live system dataset — and must not be reported by picking one of
// them. Previously the name match chose a child here, and only the tie-break
// kept that choice stable across collections.
func TestWellKnownFacts_ChildrenWithoutTheCanonicalParentYieldNothing(t *testing.T) {
	table := map[string]string{
		"/var/db/system/aaa": "pool2/.system/aaa",
		"/var/db/system/bbb": "pool2/.system/bbb",
		"/var/db/system/ccc": "pool2/.system/ccc",
	}
	for i := 0; i < 50; i++ {
		if facts := canonicalMountFacts(table); len(facts) != 0 {
			t.Fatalf("facts = %+v, want none — nothing is mounted at /var/db/system", facts)
		}
	}
}

func TestFacts_EmptyMountTableIsNotCached(t *testing.T) {
	table := map[string]string{}
	c := NewCollector(func() map[string]string { return table }, nil, testLog())
	now := time.Unix(1_700_000_000, 0)
	c.now = func() time.Time { return now }

	if len(c.Facts()) != 0 {
		t.Fatal("no mount table must yield no facts")
	}
	// Dataset discovery lands well inside the TTL; the collector must not still
	// be serving the "nothing known" answer it gave before it.
	table = truenasTable()
	now = now.Add(time.Second)
	if len(c.Facts()) != 2 {
		t.Errorf("facts = %+v, want the mount table to be picked up without waiting out the TTL", c.Facts())
	}
}

func TestFacts_KeepsKnownFactsWhenTheMountTableGoesAway(t *testing.T) {
	table := truenasTable()
	c := NewCollector(func() map[string]string { return table }, nil, testLog())
	now := time.Unix(1_700_000_000, 0)
	c.now = func() time.Time { return now }

	if len(c.Facts()) != 2 {
		t.Fatal("want the two mount-table findings")
	}
	table = map[string]string{}
	now = now.Add(DefaultTTL + time.Second)
	if len(c.Facts()) != 2 {
		t.Error("a mount table that cannot be read must not retract findings already established")
	}
}

// --- The system dataset read from platform configuration (#225) ---

func staticSystemDataset(cfg SystemDatasetConfig) func(context.Context) (SystemDatasetConfig, error) {
	return func(context.Context) (SystemDatasetConfig, error) { return cfg, nil }
}

func monitored(pools ...string) func() []string {
	return func() []string { return pools }
}

func TestSystemDataset_PlatformAnswerReplacesTheInferredOne(t *testing.T) {
	c := NewCollector(truenasTable, nil, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system", PoolSet: true,
	}), monitored("pool2"))

	facts := c.Facts()
	var systemFacts []Fact
	for _, f := range facts {
		if f.Kind == SystemDataset {
			systemFacts = append(systemFacts, f)
		}
	}
	if len(systemFacts) != 1 {
		t.Fatalf("system facts = %+v, want exactly one", systemFacts)
	}
	if systemFacts[0].Source != SourcePlatform || systemFacts[0].PoolSet == nil || !*systemFacts[0].PoolSet {
		t.Errorf("fact = %+v, want a platform-sourced fact carrying pool_set", systemFacts[0])
	}
}

// `pool_set` false is the case the alert copy turns on — a pool TrueNAS
// defaulted onto rather than one the operator chose — so it has to survive the
// wire, where `omitempty` on a bool would drop it.
func TestSystemDataset_DefaultedPoolSerialisesPoolSetFalse(t *testing.T) {
	c := NewCollector(truenasTable, nil, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system", PoolSet: false,
	}), monitored("pool2"))

	for _, f := range c.Facts() {
		if f.Kind != SystemDataset {
			continue
		}
		encoded, err := json.Marshal(f)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if !strings.Contains(string(encoded), `"pool_set":false`) {
			t.Errorf("encoded = %s, want an explicit pool_set false", encoded)
		}
		return
	}
	t.Fatal("no system dataset fact")
}

// The mount table can be stale in a way configuration cannot: only one dataset
// is mounted at /var/db/system, so a disagreement means the mount table is
// behind, not that there are two system datasets.
func TestSystemDataset_BootPoolAnswerSilencesTheInferredFact(t *testing.T) {
	c := NewCollector(truenasTable, nil, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "freenas-boot", Dataset: "freenas-boot/.system", Path: "/var/db/system", PoolSet: true,
	}), monitored("pool2"))

	if _, found := factFor(c.Facts(), SystemDataset); found {
		t.Error("a system dataset on the boot pool must produce no finding")
	}
}

func TestSystemDataset_UnreachablePlatformFallsBackToTheMountTable(t *testing.T) {
	c := NewCollector(truenasTable, nil, testLog())
	c.SetSystemDataset(func(context.Context) (SystemDatasetConfig, error) {
		return SystemDatasetConfig{}, errors.New("platform unreachable")
	}, monitored("pool2"))

	sys, found := factFor(c.Facts(), SystemDataset)
	if !found {
		t.Fatal("no system_dataset fact — the mount table still knows one")
	}
	if sys.Source != SourceMountTable {
		t.Errorf("fact = %+v, want the inferred fallback", sys)
	}
}

// Configuration needs no mount table, and dataset discovery failing must not
// also hide the highest-value finding there is.
func TestSystemDataset_AnsweredWithoutAMountTable(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, nil, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system",
	}), monitored("pool2"))

	sys, found := factFor(c.Facts(), SystemDataset)
	if !found {
		t.Fatal("no system_dataset fact without a mount table")
	}
	if sys.Pool != "pool2" || sys.Source != SourcePlatform {
		t.Errorf("fact = %+v, want the platform answer", sys)
	}
}

// …but it is not a classified answer: the mount-table kinds were never looked
// at, so it must not be cached as if they had been.
func TestSystemDataset_AnswerWithoutAMountTableIsNotCached(t *testing.T) {
	table := map[string]string{}
	c := NewCollector(func() map[string]string { return table }, nil, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system",
	}), monitored("pool2"))

	if len(c.Facts()) != 1 {
		t.Fatal("want the platform fact alone while the mount table is empty")
	}
	for mountpoint, dataset := range truenasTable() {
		table[mountpoint] = dataset
	}
	if _, found := factFor(c.Facts(), AppData); !found {
		t.Error("the mount table landing must be picked up, not held behind the TTL")
	}
}

func TestSystemDataset_BlankPoolYieldsNothing(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, nil, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{}), monitored("pool2"))

	if facts := c.Facts(); len(facts) != 0 {
		t.Errorf("facts = %+v, want none", facts)
	}
}
