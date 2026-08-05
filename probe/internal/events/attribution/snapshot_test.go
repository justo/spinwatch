package attribution

import (
	"testing"
	"time"
)

func TestRedactArgs(t *testing.T) {
	tests := []struct {
		name string
		in   []string
		want []string
	}{
		{
			name: "assignment form",
			in:   []string{"rsync", "--password=hunter2", "/mnt/pool2"},
			want: []string{"rsync", "--password=" + redactedValue, "/mnt/pool2"},
		},
		{
			name: "separate value form",
			in:   []string{"tool", "--api-token", "abc123", "--verbose"},
			want: []string{"tool", "--api-token", redactedValue, "--verbose"},
		},
		{
			name: "sensitive flag that was actually boolean keeps the next flag intact",
			in:   []string{"tool", "--auth", "--port=9000"},
			want: []string{"tool", "--auth", "--port=9000"},
		},
		{
			name: "url userinfo drops only the password half",
			in:   []string{"curl", "https://admin:s3cret@nas.example/api"},
			want: []string{"curl", "https://admin:" + redactedValue + "@nas.example/api"},
		},
		{
			name: "environment-style assignment",
			in:   []string{"env", "API_KEY=zzz", "PATH=/usr/bin"},
			want: []string{"env", "API_KEY=" + redactedValue, "PATH=/usr/bin"},
		},
		{
			name: "ordinary arguments are untouched",
			in:   []string{"/usr/bin/python3", "/usr/local/bin/middlewared"},
			want: []string{"/usr/bin/python3", "/usr/local/bin/middlewared"},
		},
		{
			name: "case insensitive and embedded in a longer option name",
			in:   []string{"app", "--DB-Password=x", "--keyring=y"},
			want: []string{"app", "--DB-Password=" + redactedValue, "--keyring=" + redactedValue},
		},
		{
			name: "empty argv",
			in:   nil,
			want: []string{},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := redactArgs(tt.in)
			if len(got) != len(tt.want) {
				t.Fatalf("redactArgs(%q) = %q, want %q", tt.in, got, tt.want)
			}
			for i := range got {
				if got[i] != tt.want[i] {
					t.Errorf("arg %d = %q, want %q", i, got[i], tt.want[i])
				}
			}
		})
	}
}

func TestSnapshot_ReadsEveryVisiblePID(t *testing.T) {
	root := t.TempDir()
	// A resident daemon with a credential on its command line.
	writeProc(t, root, 500, map[string]string{
		"comm":    "backupd\n",
		"cmdline": "backupd\x00--token\x00sekrit\x00",
		"stat":    "500 (backupd) S 1 500 500 0 -1 ...",
		"status":  "Name:\tbackupd\nUid:\t0\t0\t0\t0\n",
		"cgroup":  "0::/system.slice/backupd.service\n",
	})
	// A kernel thread: no cmdline at all, but it must still be catalogued.
	writeProc(t, root, 77, map[string]string{
		"comm": "txg_sync\n",
		"stat": "77 (txg_sync) S 2 0 0 0 -1 ...",
	})
	// The parent, so ParentProcess resolves.
	writeProc(t, root, 1, map[string]string{"comm": "init\n"})

	a := newAttributor(nil, root)
	facts := a.Snapshot(1, time.Second)

	byComm := make(map[string]ProcessFact, len(facts))
	for _, f := range facts {
		byComm[f.Comm] = f
	}

	daemon, ok := byComm["backupd"]
	if !ok {
		t.Fatalf("backupd missing from snapshot: %+v", facts)
	}
	if daemon.CommandLine != "backupd --token "+redactedValue {
		t.Errorf("CommandLine = %q, want the token redacted", daemon.CommandLine)
	}
	if daemon.ParentProcess != "init" {
		t.Errorf("ParentProcess = %q, want init", daemon.ParentProcess)
	}
	if daemon.CgroupPath != "/system.slice/backupd.service" {
		t.Errorf("CgroupPath = %q", daemon.CgroupPath)
	}
	if daemon.Runtime != "systemd" {
		t.Errorf("Runtime = %q, want systemd", daemon.Runtime)
	}
	if daemon.Seen != 1 {
		t.Errorf("Seen = %d, want 1", daemon.Seen)
	}

	kthread, ok := byComm["txg_sync"]
	if !ok {
		t.Fatal("kernel thread dropped from snapshot — ZFS workers are exactly what we need catalogued")
	}
	if kthread.CommandLine != "" {
		t.Errorf("kernel thread CommandLine = %q, want empty", kthread.CommandLine)
	}
}

func TestSnapshot_UnionsAcrossSamplesAndCountsSightings(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 500, map[string]string{
		"comm":    "resident\n",
		"cmdline": "resident\x00--serve\x00",
		"stat":    "500 (resident) S 1 500 500 0 -1 ...",
	})

	a := newAttributor(nil, root)
	facts := a.Snapshot(3, MinSnapshotInterval)

	if len(facts) != 1 {
		t.Fatalf("got %d facts, want 1 unioned entry: %+v", len(facts), facts)
	}
	if facts[0].Seen != 3 {
		t.Errorf("Seen = %d, want 3 — a process present in every sample is one fact seen thrice", facts[0].Seen)
	}
}

func TestClampSnapshotParams(t *testing.T) {
	tests := []struct {
		samples      int
		interval     time.Duration
		wantSamples  int
		wantInterval time.Duration
	}{
		{0, 0, 1, MinSnapshotInterval},
		{-5, time.Nanosecond, 1, MinSnapshotInterval},
		{999, time.Hour, MaxSnapshotSamples, MaxSnapshotInterval},
		{3, 500 * time.Millisecond, 3, 500 * time.Millisecond},
	}
	for _, tt := range tests {
		gotSamples, gotInterval := ClampSnapshotParams(tt.samples, tt.interval)
		if gotSamples != tt.wantSamples || gotInterval != tt.wantInterval {
			t.Errorf("ClampSnapshotParams(%d, %v) = (%d, %v), want (%d, %v)",
				tt.samples, tt.interval, gotSamples, gotInterval, tt.wantSamples, tt.wantInterval)
		}
	}
}
