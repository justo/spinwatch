package platform

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func midcltCapture(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "midclt", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return body
}

// auth.me modelled from middleware source, with the $set wrapper the one part
// already known to have been wrong (#279). This is the first time the envelope
// has been read off a running middlewared.
func TestAuthMe_Captured(t *testing.T) {
	var me authMe
	if err := json.Unmarshal(midcltCapture(t, "auth-me.json"), &me); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if me.PwName == "" {
		t.Error("pw_name decoded empty")
	}
	if len(me.Privilege.Roles) == 0 {
		t.Fatal("roles decoded empty — the $set wrapper is what does this")
	}
	if !slices.Contains(me.Privilege.Roles, "READONLY_ADMIN") {
		t.Errorf("roles missing READONLY_ADMIN: %v", me.Privilege.Roles[:min(5, len(me.Privilege.Roles))])
	}
	// The session behind this capture is root, so the discriminator must fire:
	// an allowlist of {method:*, resource:*} is full admin whatever the labels
	// beside it say.
	if !me.fullAdmin() {
		t.Error("fullAdmin() = false for a root session with a wildcard allowlist")
	}
	if len(me.Privilege.Allowlist) != 1 || me.Privilege.Allowlist[0].Method != "*" {
		t.Errorf("allowlist = %+v, want one wildcard entry", me.Privilege.Allowlist)
	}
}

// Four field names from middleware source; a rename decodes to an empty Pool
// and reports "no pool", which reads exactly like a healthy boot-pool
// placement (#279, #281).
func TestSystemDataset_Captured(t *testing.T) {
	var cfg SystemDataset
	if err := json.Unmarshal(midcltCapture(t, "systemdataset-config.json"), &cfg); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	want := SystemDataset{Pool: "pool1", PoolSet: true, Basename: "pool1/.system", Path: "/var/db/system"}
	if cfg != want {
		t.Errorf("systemdataset.config = %+v, want %+v", cfg, want)
	}
}

// 27 renamed the registry mirror fields beside these two; neither release
// moved pool or dataset, and an unconfigured Apps nulls both (#345).
func TestAppsConfig_Captured(t *testing.T) {
	for _, tc := range []struct {
		file string
		want AppsConfig
	}{
		{"docker-config-25.04.json", AppsConfig{Pool: "pool1", Dataset: "pool1/ix-apps"}},
		{"docker-config-25.10.json", AppsConfig{Pool: "pool1", Dataset: "pool1/ix-apps"}},
		{"docker-config-27.json", AppsConfig{Pool: "pool1", Dataset: "pool1/ix-apps"}},
		{"docker-config-unset-25.04.json", AppsConfig{}},
		{"docker-config-unset-25.10.json", AppsConfig{}},
		{"docker-config-unset-27.json", AppsConfig{}},
	} {
		var cfg AppsConfig
		if err := json.Unmarshal(midcltCapture(t, tc.file), &cfg); err != nil {
			t.Fatalf("%s: unmarshal: %v", tc.file, err)
		}
		if cfg != tc.want {
			t.Errorf("%s = %+v, want %+v", tc.file, cfg, tc.want)
		}
	}
}

// The delegate entry shape was inferred, and an entry that will not decode
// yields no names — which core reads as the operator having deleted their
// shares (#279).
func TestDecodeAttachments_Captured(t *testing.T) {
	var entries []attachmentEntry
	if err := json.Unmarshal(midcltCapture(t, "dataset-attachments.json"), &entries); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	got := decodeAttachments(entries)
	if len(got) != 2 {
		t.Fatalf("got %d attachments, want 2: %+v", len(got), got)
	}
	if got[0].Type != "SMB Share" || got[0].Service != "cifs" || got[0].Names[0] != "foobar" {
		t.Errorf("smb share = %+v", got[0])
	}
	// A Snapshot Task carries `"service": null`, which is why Service is a
	// pointer on the wire and an empty string after decoding.
	if got[1].Type != "Snapshot Task" || got[1].Service != "" {
		t.Errorf("snapshot task = %+v, want an empty service", got[1])
	}
	// Names are plain strings here, not the objects the late decode allows for.
	if got[1].Names[0] != "pool1/foobar" {
		t.Errorf("snapshot task names = %v", got[1].Names)
	}
}

// system.host_id answered the READONLY_ADMIN key on every rig with a bare string (#439).
func TestSystemHostID_Captured(t *testing.T) {
	for _, release := range []string{"25.04", "25.10", "27"} {
		var id string
		if err := json.Unmarshal(midcltCapture(t, "system-host-id-"+release+".json"), &id); err != nil {
			t.Fatalf("%s: unmarshal: %v", release, err)
		}
		if len(id) != 64 {
			t.Errorf("%s: host id %q, want 64 hex characters", release, id)
		}
	}
}
