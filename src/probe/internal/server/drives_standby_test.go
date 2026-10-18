package server

import (
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

// The value is passed through verbatim; "30" is the shape disk.query returns
// (testdata/midclt/disk-query-hddstandby.json) — a string, not a number.
func TestHandleDrives_ServesConfiguredHDDStandby(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda", "/dev/sdb"}
	opts.Power = func() map[string]platform.PowerConfig {
		return map[string]platform.PowerConfig{"/dev/sda": {HDDStandby: "30", AdvPowerMgmt: "127"}}
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var list []Drive
	mustDecodeJSON(t, w, &list)
	got := map[string]Drive{}
	for _, d := range list {
		got[d.Device] = d
	}
	if got["/dev/sda"].HDDStandby != "30" || got["/dev/sda"].AdvPowerMgmt != "127" {
		t.Errorf("sda = %q/%q, want 30/127", got["/dev/sda"].HDDStandby, got["/dev/sda"].AdvPowerMgmt)
	}
	if got["/dev/sdb"].HDDStandby != "" {
		t.Errorf("sdb hdd_standby = %q, want absent", got["/dev/sdb"].HDDStandby)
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
