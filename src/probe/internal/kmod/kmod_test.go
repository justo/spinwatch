package kmod

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoaded(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "drivetemp"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notadir"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name    string
		want    bool
		wantErr bool
	}{
		{"drivetemp", true, false},
		{"nvme", false, false},
		{"notadir", false, false},
		{"../etc", false, true},
		{"Drivetemp", false, true},
		{"", false, true},
	}
	for _, c := range cases {
		got, err := Loaded(root, c.name)
		if (err != nil) != c.wantErr || got != c.want {
			t.Errorf("Loaded(%q) = %v, %v; want %v, err %v", c.name, got, err, c.want, c.wantErr)
		}
	}
}

func TestLoaded_AnUnreadableRootIsNoAnswer(t *testing.T) {
	root := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(root, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Loaded(root, "drivetemp"); err == nil {
		t.Fatal("want an error when the module directory cannot be stat'd, never 'unloaded'")
	}
}
