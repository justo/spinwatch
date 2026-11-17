package placement

import (
	"path/filepath"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// mountTableFromCapture is the host's mount table as DiscoverDatasets reads
// it, so these facts come from a real table rather than a hand-written one.
func mountTableFromCapture(t *testing.T) map[string]string {
	return mountTableFromRelease(t, "25.10.7")
}

func mountTableFromRelease(t *testing.T, release string) map[string]string {
	t.Helper()
	mounts, err := mounttable.Read(filepath.Join("..", "..", "test", "hostsim", "testdata", "mountinfo", release+".txt"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return mounttable.Visible(mounts, "zfs")
}

// Both canonical mountpoints were cited from middleware source and never
// observed (#281). A miss produces no fact and no log line, so the app's
// highest-value advisory would simply never appear.
func TestCanonicalMountFacts_Captured(t *testing.T) {
	// The -lxc capture has a running 27 container on pool2, which earns no
	// fact: idle, it wrote nothing after its first four minutes (#374).
	for _, release := range []string{"25.04.2.6", "25.10.7", "27.0.0-RC.1", "27.0.0-RC.1-lxc"} {
		t.Run(release, func(t *testing.T) { assertCanonicalFacts(t, canonicalMountFacts(mountTableFromRelease(t, release))) })
	}
}

func assertCanonicalFacts(t *testing.T, facts []Fact) {
	t.Helper()
	want := []Fact{
		{Kind: SystemDataset, Pool: "pool1", Dataset: "pool1/.system", Path: "/var/db/system", Source: SourceMountTable},
		{Kind: AppData, Pool: "pool1", Dataset: "pool1/ix-apps", Path: "/mnt/.ix-apps", Source: SourceMountTable},
		{Kind: DockerRoot, Pool: "pool1", Dataset: "pool1/ix-apps/docker", Path: "/mnt/.ix-apps/docker", Source: SourceMountTable},
	}
	if len(facts) != len(want) {
		t.Fatalf("got %d facts, want %d: %+v", len(facts), len(want), facts)
	}
	for _, expected := range want {
		if !containsFact(facts, expected) {
			t.Errorf("missing %+v, got %+v", expected, facts)
		}
	}
}

// `.system` and `ix-apps` both have children mounted underneath them, and the
// exact-mountpoint match is what collapses those to the one dataset worth
// naming rather than six.
func TestCanonicalMountFacts_CapturedChildrenCollapse(t *testing.T) {
	for _, fact := range canonicalMountFacts(mountTableFromCapture(t)) {
		switch fact.Dataset {
		case "pool1/.system", "pool1/ix-apps", "pool1/ix-apps/docker":
		default:
			t.Errorf("a child dataset produced its own fact: %+v", fact)
		}
	}
}

// The Docker data-root sits one level inside the apps dataset and is a dataset
// of its own, so it is named as that child rather than folded into its parent.
func TestDockerRootFact_Captured(t *testing.T) {
	want := Fact{Kind: DockerRoot, Pool: "pool1", Dataset: "pool1/ix-apps/docker", Path: "/mnt/.ix-apps/docker", Source: SourceMountTable}
	if facts := canonicalMountFacts(mountTableFromCapture(t)); !containsFact(facts, want) {
		t.Errorf("facts = %+v, want %+v", facts, want)
	}
}

func containsFact(facts []Fact, want Fact) bool {
	for _, fact := range facts {
		if fact == want {
			return true
		}
	}
	return false
}
