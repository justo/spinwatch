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
	if len(facts) != 3 {
		t.Fatalf("facts = %+v, want exactly one system, app_data and docker_root finding", facts)
	}
	if docker, ok := factFor(facts, DockerRoot); !ok || docker.Dataset != "pool2/ix-apps/docker" {
		t.Errorf("docker fact = %+v, want the dataset mounted at /mnt/.ix-apps/docker", docker)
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
	if len(facts) != 3 {
		t.Fatalf("facts = %+v, want only the three live datasets on pool2", facts)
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
// any release in the support window, so it is never a finding.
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

func TestCollect_EmptyMountTableYieldsEmptyNotNil(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, testLog())
	facts := c.Facts()
	if facts == nil || len(facts) != 0 {
		t.Errorf("facts = %v, want an empty non-nil slice", facts)
	}
}

func TestFacts_CachesUntilTTLExpires(t *testing.T) {
	calls := 0
	c := NewCollector(func() map[string]string {
		calls++
		return truenasTable()
	}, testLog())
	now := time.Unix(1_700_000_000, 0)
	c.now = func() time.Time { return now }

	c.Facts()
	c.Facts()
	if calls != 1 {
		t.Fatalf("mount table reads = %d within the TTL, want 1", calls)
	}

	now = now.Add(DefaultTTL + time.Second)
	c.Facts()
	if calls != 2 {
		t.Fatalf("mount table reads = %d after the TTL, want 2", calls)
	}
}

func TestFacts_ReturnsACopy(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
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
	c := NewCollector(func() map[string]string { return table }, testLog())
	now := time.Unix(1_700_000_000, 0)
	c.now = func() time.Time { return now }

	if len(c.Facts()) != 0 {
		t.Fatal("no mount table must yield no facts")
	}
	// Dataset discovery lands well inside the TTL; the collector must not still
	// be serving the "nothing known" answer it gave before it.
	table = truenasTable()
	now = now.Add(time.Second)
	if len(c.Facts()) != 3 {
		t.Errorf("facts = %+v, want the mount table to be picked up without waiting out the TTL", c.Facts())
	}
}

func TestFacts_KeepsKnownFactsWhenTheMountTableGoesAway(t *testing.T) {
	table := truenasTable()
	c := NewCollector(func() map[string]string { return table }, testLog())
	now := time.Unix(1_700_000_000, 0)
	c.now = func() time.Time { return now }

	if len(c.Facts()) != 3 {
		t.Fatal("want the three mount-table findings")
	}
	table = map[string]string{}
	now = now.Add(DefaultTTL + time.Second)
	if len(c.Facts()) != 3 {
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
	c := NewCollector(truenasTable, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system", PoolSet: true,
	}))
	c.SetPoolNames(monitored("pool2"))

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
	c := NewCollector(truenasTable, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system", PoolSet: false,
	}))
	c.SetPoolNames(monitored("pool2"))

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
	c := NewCollector(truenasTable, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "freenas-boot", Dataset: "freenas-boot/.system", Path: "/var/db/system", PoolSet: true,
	}))
	c.SetPoolNames(monitored("pool2"))

	if _, found := factFor(c.Facts(), SystemDataset); found {
		t.Error("a system dataset on the boot pool must produce no finding")
	}
}

func TestSystemDataset_UnreachablePlatformFallsBackToTheMountTable(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
	c.SetSystemDataset(func(context.Context) (SystemDatasetConfig, error) {
		return SystemDatasetConfig{}, errors.New("platform unreachable")
	})
	c.SetPoolNames(monitored("pool2"))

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
	c := NewCollector(func() map[string]string { return nil }, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system",
	}))
	c.SetPoolNames(monitored("pool2"))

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
	c := NewCollector(func() map[string]string { return table }, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{
		Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system",
	}))
	c.SetPoolNames(monitored("pool2"))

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
	c := NewCollector(func() map[string]string { return nil }, testLog())
	c.SetSystemDataset(staticSystemDataset(SystemDatasetConfig{}))
	c.SetPoolNames(monitored("pool2"))

	if facts := c.Facts(); len(facts) != 0 {
		t.Errorf("facts = %+v, want none", facts)
	}
}

// --- The apps dataset read from platform configuration (#345) ---

func staticApps(cfg AppsConfig) func(context.Context) (AppsConfig, error) {
	return func(context.Context) (AppsConfig, error) { return cfg, nil }
}

func TestApps_PlatformAnswerReplacesBothInferredKinds(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
	c.SetApps(staticApps(AppsConfig{Pool: "pool2", Dataset: "pool2/ix-apps"}))
	c.SetPoolNames(monitored("pool2"))

	facts := c.Facts()
	if len(facts) != 3 {
		t.Fatalf("facts = %+v, want one each of app_data, docker_root and system_dataset", facts)
	}
	want := map[Kind]Fact{
		AppData:    {Kind: AppData, Pool: "pool2", Dataset: "pool2/ix-apps", Path: "/mnt/.ix-apps", Source: SourcePlatform},
		DockerRoot: {Kind: DockerRoot, Pool: "pool2", Dataset: "pool2/ix-apps/docker", Path: "/mnt/.ix-apps/docker", Source: SourcePlatform},
	}
	for kind, w := range want {
		if got, _ := factFor(facts, kind); got != w {
			t.Errorf("%s = %+v, want %+v", kind, got, w)
		}
	}
	if sys, _ := factFor(facts, SystemDataset); sys.Source != SourceMountTable {
		t.Errorf("system dataset = %+v, want it still inferred — only the apps kinds were asked", sys)
	}
}

// Only one dataset can be mounted at /mnt/.ix-apps, so a mount table naming
// another pool is behind the configuration, not a second finding.
func TestApps_DisagreeingMountTableIsDropped(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
	c.SetApps(staticApps(AppsConfig{Pool: "pool1", Dataset: "pool1/ix-apps"}))
	c.SetPoolNames(monitored("pool1", "pool2"))

	facts := c.Facts()
	for _, kind := range []Kind{AppData, DockerRoot} {
		f, found := factFor(facts, kind)
		if !found || f.Pool != "pool1" || f.Source != SourcePlatform {
			t.Errorf("%s = %+v, want the platform's pool1 answer", kind, f)
		}
	}
	for _, f := range facts {
		if (f.Kind == AppData || f.Kind == DockerRoot) && f.Pool != "pool1" {
			t.Errorf("stale inferred fact survived: %+v", f)
		}
	}
}

func TestApps_UnconfiguredIsAConfirmedClear(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
	c.SetApps(staticApps(AppsConfig{}))
	c.SetPoolNames(monitored("pool2"))

	facts := c.Facts()
	for _, kind := range []Kind{AppData, DockerRoot} {
		if f, found := factFor(facts, kind); found {
			t.Errorf("%s = %+v, want none with Apps unconfigured", kind, f)
		}
	}
}

func TestApps_UnmonitoredPoolYieldsNothing(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
	c.SetApps(staticApps(AppsConfig{Pool: "ssd", Dataset: "ssd/ix-apps"}))
	c.SetPoolNames(monitored("pool2"))

	if f, found := factFor(c.Facts(), AppData); found {
		t.Errorf("app_data = %+v, want none for an unmonitored pool", f)
	}
}

func TestApps_UnreachablePlatformFallsBackToTheMountTable(t *testing.T) {
	c := NewCollector(truenasTable, testLog())
	c.SetApps(func(context.Context) (AppsConfig, error) {
		return AppsConfig{}, errors.New("platform unreachable")
	})
	c.SetPoolNames(monitored("pool2"))

	for _, kind := range []Kind{AppData, DockerRoot} {
		f, found := factFor(c.Facts(), kind)
		if !found || f.Source != SourceMountTable {
			t.Errorf("%s = %+v, want the inferred fallback", kind, f)
		}
	}
}

func TestApps_AnsweredWithoutAMountTable(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, testLog())
	c.SetApps(staticApps(AppsConfig{Pool: "pool2", Dataset: "pool2/ix-apps"}))
	c.SetPoolNames(monitored("pool2"))

	if docker, found := factFor(c.Facts(), DockerRoot); !found || docker.Source != SourcePlatform {
		t.Errorf("docker_root = %+v, want the platform answer without a mount table", docker)
	}
}
