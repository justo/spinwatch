package placement

import (
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"
)

func testLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// A TrueNAS-shaped mount table: an HDD pool holding the system dataset and the
// apps dataset, plus ordinary data datasets that must stay silent.
func truenasTable() map[string]string {
	return map[string]string{
		"/mnt/pool2":               "pool2",
		"/mnt/pool2/media":         "pool2/media",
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
	facts := wellKnownFacts(truenasTable())
	if len(facts) != 2 {
		t.Fatalf("facts = %+v, want exactly one system and one app_data finding", facts)
	}

	sys, ok := factFor(facts, SystemDataset)
	if !ok {
		t.Fatal("no system_dataset fact")
	}
	if sys.Pool != "pool2" || sys.Dataset != "pool2/.system" || sys.Path != "/var/db/system" {
		t.Errorf("system fact = %+v, want the shallowest .system dataset on pool2", sys)
	}

	app, ok := factFor(facts, AppData)
	if !ok {
		t.Fatal("no app_data fact")
	}
	if app.Dataset != "pool2/ix-apps" || app.Path != "/mnt/.ix-apps" {
		t.Errorf("app fact = %+v, want pool2/ix-apps at /mnt/.ix-apps", app)
	}
}

func TestWellKnownFacts_ChildDatasetsCollapseToOneFinding(t *testing.T) {
	// Children arriving before the root must not each become a finding, and the
	// root must still win once seen — map iteration order decides which comes
	// first, so this is the property, not the ordering.
	table := map[string]string{
		"/var/db/system/cores": "pool2/.system/cores",
		"/var/db/system/samba": "pool2/.system/samba",
		"/var/db/system":       "pool2/.system",
	}
	facts := wellKnownFacts(table)
	if len(facts) != 1 || facts[0].Dataset != "pool2/.system" {
		t.Fatalf("facts = %+v, want a single pool2/.system finding", facts)
	}
}

func TestWellKnownFacts_IgnoresOrdinaryDatasets(t *testing.T) {
	table := map[string]string{
		"/mnt/mypool":           "mypool",
		"/mnt/mypool/media":     "mypool/media",
		"/mnt/mypool/ix-appsss": "mypool/ix-appsss", // near-miss name
	}
	if facts := wellKnownFacts(table); len(facts) != 0 {
		t.Errorf("facts = %+v, want none — no well-known dataset here", facts)
	}
}

func TestWellKnownFacts_LegacyAppsDataset(t *testing.T) {
	table := map[string]string{"/mnt/pool2/ix-applications": "pool2/ix-applications"}
	facts := wellKnownFacts(table)
	if len(facts) != 1 || facts[0].Kind != AppData {
		t.Fatalf("facts = %+v, want one app_data finding for the pre-Docker apps dataset", facts)
	}
}

func TestWellKnownFacts_SortedByPoolThenDataset(t *testing.T) {
	table := map[string]string{
		"/mnt/zpool/ix-apps": "zpool/ix-apps",
		"/var/db/system":     "apool/.system",
		"/mnt/apool/ix-apps": "apool/ix-apps",
	}
	facts := wellKnownFacts(table)
	got := []string{facts[0].Dataset, facts[1].Dataset, facts[2].Dataset}
	want := []string{"apool/.system", "apool/ix-apps", "zpool/ix-apps"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("order = %v, want %v", got, want)
		}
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

// A pool whose well-known dataset root is not itself mounted leaves several
// same-length children competing for the one finding; map iteration order must
// not decide which one /info reports.
func TestWellKnownFacts_TiedDepthIsStable(t *testing.T) {
	table := map[string]string{
		"/var/db/system/aaa": "pool2/.system/aaa",
		"/var/db/system/bbb": "pool2/.system/bbb",
		"/var/db/system/ccc": "pool2/.system/ccc",
	}
	for i := 0; i < 50; i++ {
		facts := wellKnownFacts(table)
		if len(facts) != 1 {
			t.Fatalf("facts = %+v, want one finding", facts)
		}
		if facts[0].Dataset != "pool2/.system/aaa" {
			t.Fatalf("dataset = %q, want the same child on every collection", facts[0].Dataset)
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
