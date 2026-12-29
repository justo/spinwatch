package remedies

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func ptr(s string) *string { return &s }

const diskA, diskB = "{serial}SERIAL123", "{serial}SERIAL456"

func diskFake() *fakeMiddleware {
	f := newFake()
	f.roles = []string{"DISK_READ", "DISK_WRITE"}
	f.disks = map[string]platform.Disk{
		diskA: {Identifier: diskA, HDDStandby: "30", AdvPowerMgmt: "127", Description: "old"},
		diskB: {Identifier: diskB, HDDStandby: "ALWAYS ON", AdvPowerMgmt: "DISABLED"},
	}
	return f
}

func apm(id, from, to string) DiskChange {
	return DiskChange{Identifier: id, Expected: DiskValues{AdvPowerMgmt: ptr(from)}, Set: DiskValues{AdvPowerMgmt: ptr(to)}}
}

func update(f *fakeMiddleware, changes ...DiskChange) DisksResult {
	return runner(f).UpdateDisks(context.Background(), DisksRequest{
		Credential: Credential{Host: "mynas", Username: "u", Key: "1-secret"}, Changes: changes,
	})
}

func TestUpdateDisksSendsOnlyTheChangedFields(t *testing.T) {
	f := diskFake()
	res := update(f, apm(diskA, "127", "64"), DiskChange{
		Identifier: diskB,
		Expected:   DiskValues{HDDStandby: ptr("ALWAYS ON"), Description: ptr("")},
		Set:        DiskValues{HDDStandby: ptr("30"), Description: ptr("bay 2")},
	})
	if !res.OK || len(res.Disks) != 2 {
		t.Fatalf("%+v", res)
	}
	var sent []map[string]any
	for _, c := range f.calls {
		if c.method == "disk.update" {
			sent = append(sent, c.params[1].(map[string]any))
		}
	}
	if len(sent) != 2 || len(sent[0]) != 1 || sent[0]["advpowermgmt"] != "64" || len(sent[1]) != 2 {
		t.Fatalf("sent %v", sent)
	}
	if !f.closed {
		t.Error("the session was left open")
	}
}

func TestUpdateDisksKeepsAnEditMadeInTrueNAS(t *testing.T) {
	f := diskFake()
	res := update(f, apm(diskA, "1", "64"), apm(diskB, "DISABLED", "64"))
	if res.OK || res.Code != CodePartial || res.Disks[0].Code != CodeConflict || res.Disks[1].Code != CodeOK {
		t.Fatalf("%+v", res)
	}
	if got := string(f.disks[diskA].AdvPowerMgmt); got != "127" {
		t.Errorf("the other edit was overwritten with %s", got)
	}
}

func TestUpdateDisksReportsFailuresAndLostReplies(t *testing.T) {
	f := diskFake()
	f.failOn["disk.update"] = 1
	if res := update(f, apm(diskA, "127", "64")); res.Code != CodeFailed || res.Disks[0].Code != CodeFailed {
		t.Errorf("failed update: %+v", res)
	}
	f = diskFake()
	f.lostReply["disk.update"] = 1
	if res := update(f, apm(diskA, "127", "64")); !res.OK {
		t.Errorf("a save whose reply was lost: %+v", res)
	}
	if res := update(diskFake(), apm("{serial}GONE", "127", "64")); res.Disks[0].Code != CodeFailed {
		t.Errorf("missing drive: %+v", res)
	}
}

func TestUpdateDisksRefusesBeforeWriting(t *testing.T) {
	set := func(v DiskValues) DiskChange { return DiskChange{Identifier: diskA, Expected: v, Set: v} }
	for name, changes := range map[string][]DiskChange{
		"nothing":               {},
		"same drive twice":      {apm(diskA, "127", "64"), apm(diskA, "127", "1")},
		"no identifier":         {apm("", "127", "64")},
		"no field":              {{Identifier: diskA}},
		"no expected value":     {{Identifier: diskA, Set: DiskValues{AdvPowerMgmt: ptr("64")}}},
		"APM off the list":      {apm(diskA, "127", "63")},
		"standby off the list":  {set(DiskValues{HDDStandby: ptr("31")})},
		"description two lines": {set(DiskValues{Description: ptr("a\nb")})},
		"description too long":  {set(DiskValues{Description: ptr(strings.Repeat("é", maxDiskDescription+1))})},
	} {
		f := diskFake()
		if res := update(f, changes...); res.Code != CodeInvalid || len(f.calls) != 0 {
			t.Errorf("%s: %s, calls %v", name, res.Code, f.calls)
		}
	}
	f := diskFake()
	f.roles = []string{"DISK_READ", writeRole}
	if res := update(f, apm(diskA, "127", "64")); res.Code != CodeMissingRole || f.count("disk.update") != 0 {
		t.Errorf("a cron-only key: %+v", res)
	}
	r := runner(diskFake())
	r.mu.Lock()
	if res := r.UpdateDisks(context.Background(), DisksRequest{}); res.Code != CodeBusy {
		t.Errorf("busy: %+v", res)
	}
}

func TestDiskFieldNamesAreSorted(t *testing.T) {
	v := DiskValues{Description: ptr(""), HDDStandby: ptr(""), AdvPowerMgmt: ptr("")}
	if got := v.names(); !slices.Equal(got, []string{"advpowermgmt", "description", "hddstandby"}) {
		t.Error(got)
	}
}
