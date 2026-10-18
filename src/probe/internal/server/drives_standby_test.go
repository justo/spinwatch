package server

import (
	"strings"
	"testing"
)

// The value is passed through verbatim; "30" is the shape disk.query returned
// on the rig after `disk.update {"hddstandby": "30"}` — a string, not a number.
func TestHandleDrives_ServesConfiguredHDDStandby(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda", "/dev/sdb"}
	opts.HDDStandby = func() map[string]string { return map[string]string{"/dev/sda": "30"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var list []Drive
	mustDecodeJSON(t, w, &list)
	got := map[string]string{}
	for _, d := range list {
		got[d.Device] = d.HDDStandby
	}
	if got["/dev/sda"] != "30" {
		t.Errorf("sda hdd_standby = %q, want 30", got["/dev/sda"])
	}
	if got["/dev/sdb"] != "" {
		t.Errorf("sdb hdd_standby = %q, want absent", got["/dev/sdb"])
	}
}

func TestHandleDrives_OmitsUnknownHDDStandby(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	w := doGet(t, buildServer(opts).Handler(), "/drives")
	if strings.Contains(w.Body.String(), "hdd_standby") {
		t.Errorf("body = %s, want no hdd_standby key when unknown", w.Body.String())
	}
}
