package drives

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

func fixtureDir(t *testing.T, parts ...string) ([]string, error) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(append([]string{"..", "..", "test", "hostsim", "testdata"}, parts...)...))
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names, err
}

func capture(t *testing.T, parts ...string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(append([]string{"..", "..", "test", "hostsim", "testdata"}, parts...)...))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return body
}

// The same moment on each release: the host's mount table, and what
// `zfs mount -j` listed from it. The table must reproduce every entry the
// command gave; its only extras are second mount paths of a listed dataset.
func TestDatasetsFromMounts_MatchZfsMountCaptured(t *testing.T) {
	for _, release := range []string{"25.04.2.6", "25.10.7", "27.0.0-RC.1", "27.0.0-RC.1-lxc"} {
		t.Run(release, func(t *testing.T) {
			mounts, err := mounttable.Parse(bytes.NewReader(capture(t, "mountinfo", release+".txt")))
			if err != nil {
				t.Fatal(err)
			}
			var listed struct {
				Datasets map[string]struct {
					Mountpoint string `json:"mountpoint"`
				} `json:"datasets"`
			}
			if err := json.Unmarshal(capture(t, "mountinfo", release+"-zfs-mount-j.json"), &listed); err != nil {
				t.Fatal(err)
			}
			monitored := map[string]bool{"boot-pool": true, "pool1": true, "pool2": true, "pool3": true}
			got := datasetsFromMounts(mounts, monitored)

			for dataset, entry := range listed.Datasets {
				if got[entry.Mountpoint] != dataset {
					t.Errorf("table[%q] = %q, want %q as zfs mount listed it", entry.Mountpoint, got[entry.Mountpoint], dataset)
				}
			}
			for mountpoint, dataset := range got {
				if _, found := listed.Datasets[dataset]; !found {
					t.Errorf("table[%q] = %q, a dataset zfs mount did not list", mountpoint, dataset)
				}
			}
		})
	}
}

func TestDatasetsFromMounts_Captured(t *testing.T) {
	mounts, err := mounttable.Parse(bytes.NewReader(capture(t, "mountinfo", "25.10.7.txt")))
	if err != nil {
		t.Fatal(err)
	}
	got := datasetsFromMounts(mounts, map[string]bool{"pool1": true, "pool2": true})
	for mountpoint, dataset := range map[string]string{
		"/mnt/pool1":           "pool1",
		"/mnt/.ix-apps":        "pool1/ix-apps",
		"/mnt/.ix-apps/docker": "pool1/ix-apps/docker",
		// mountpoint=legacy, mounted by middleware: only the mount table knows the path.
		"/var/db/system": "pool1/.system",
		// One dataset, two mounts; `zfs mount -j` keys by dataset and lists one.
		"/var/db/system/cores":      "pool1/.system/cores",
		"/var/lib/systemd/coredump": "pool1/.system/cores",
	} {
		if got[mountpoint] != dataset {
			t.Errorf("datasets[%q] = %q, want %q", mountpoint, got[mountpoint], dataset)
		}
	}
	// boot-pool is not monitored, so its datasets must not become watch paths.
	if dataset, found := got["/"]; found {
		t.Errorf(`datasets["/"] = %q, want absent — boot-pool is not a monitored pool`, dataset)
	}
}

// Made on the rig for #234: two datasets on one mountpoint, a name with
// spaces, and an automounted snapshot. `zfs mount -j` lists both stacked
// datasets at the one path; only the top one may become its watch path.
func TestDatasetsFromMounts_CapturedStack(t *testing.T) {
	mounts, err := mounttable.Parse(bytes.NewReader(capture(t, "mountinfo", "25.10.7-stacked.txt")))
	if err != nil {
		t.Fatal(err)
	}
	got := datasetsFromMounts(mounts, map[string]bool{"pool1": true})

	if dataset := got["/mnt/mnt/pool1/sw234stack"]; dataset != "pool1/sw234b" {
		t.Errorf("stacked mountpoint = %q, want pool1/sw234b, the dataset mounted last", dataset)
	}
	if dataset := got["/mnt/pool1/sw 234 space"]; dataset != "pool1/sw 234 space" {
		t.Errorf(`"/mnt/pool1/sw 234 space" = %q, want the unescaped dataset name`, dataset)
	}
	for mountpoint, dataset := range got {
		if strings.Contains(dataset, "@") || strings.Contains(mountpoint, "/.zfs/") {
			t.Errorf("snapshot automount %q → %q became a watch path", mountpoint, dataset)
		}
	}

	var listed struct {
		Datasets map[string]struct {
			Mountpoint string `json:"mountpoint"`
		} `json:"datasets"`
	}
	if err := json.Unmarshal(capture(t, "mountinfo", "25.10.7-stacked-zfs-mount-j.json"), &listed); err != nil {
		t.Fatal(err)
	}
	if listed.Datasets["pool1/sw234a"].Mountpoint != listed.Datasets["pool1/sw234b"].Mountpoint {
		t.Errorf("zfs mount -j no longer lists both stacked datasets at one path: %+v", listed.Datasets)
	}
}
