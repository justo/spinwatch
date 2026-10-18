package placement

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// mountTableFromCapture builds the probe's mountpoint → dataset table out of
// the same `zfs mount -j` output DiscoverDatasets parses, so these facts are
// derived from a real mount table rather than a hand-written one.
func mountTableFromCapture(t *testing.T) map[string]string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "zfs", "mount-j.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var mounted struct {
		Datasets map[string]struct {
			Filesystem string `json:"filesystem"`
			Mountpoint string `json:"mountpoint"`
		} `json:"datasets"`
	}
	if err := json.Unmarshal(body, &mounted); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	table := make(map[string]string, len(mounted.Datasets))
	for _, dataset := range mounted.Datasets {
		table[dataset.Mountpoint] = dataset.Filesystem
	}
	return table
}

// Both canonical mountpoints were cited from middleware source and never
// observed (#281). A miss produces no fact and no log line, so the app's
// highest-value advisory would simply never appear.
func TestCanonicalMountFacts_Captured(t *testing.T) {
	facts := canonicalMountFacts(mountTableFromCapture(t))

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
