package iocapture

import (
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

func TestProcessRowsUseEventIdentityAndExecLifetime(t *testing.T) {
	at := time.UnixMilli(5000)
	id := ebpf.Process{TGID: 21, StartBoot: 1234567890123456789, Comm: "worker", CgroupID: 9007199254740999}
	other := id
	other.StartBoot++
	kernel := ebpf.Process{TGID: 22, Comm: "z_rd_int", KernelThread: true}
	lookups := 0
	p := processCache{execs: make(map[ebpf.Process]execInfo), container: func(pid int, ticks uint64, comm string, cgroupID uint64) string {
		lookups++
		if pid != int(id.TGID) || ticks != id.StartTicks() || comm != id.Comm || cgroupID != id.CgroupID {
			t.Fatalf("unexpected process lookup %d, %d, %s", pid, ticks, comm)
		}
		return "app"
	}}
	rows := p.rows(ebpf.Snapshot{
		At:    at.Add(time.Second),
		Execs: []ebpf.Exec{{Process: id, Argv: []string{"worker", "--token", "[redacted]"}, First: at, Last: at}},
		Activity: []ebpf.Activity{{Process: id, Dataset: ebpf.Dataset{Name: "tank/media"}, Op: ebpf.OpWrite,
			First: at.Add(time.Millisecond), Last: at.Add(time.Millisecond), Events: 2}},
		DiskReads: []ebpf.DiskRead{
			{Process: id, Pool: "tank", First: at.Add(-time.Millisecond), Last: at, Events: 1},
			{Process: other, Pool: "tank", First: at.Add(2 * time.Millisecond), Last: at.Add(2 * time.Millisecond), Events: 1},
			{Process: kernel, Pool: "tank", First: at.Add(3 * time.Millisecond), Last: at.Add(3 * time.Millisecond), Events: 1},
		},
		TxgSyncs: []ebpf.TxgSync{{Pool: "tank", Txg: 12, At: at.Add(4 * time.Millisecond)}},
		TxgWriters: []ebpf.TxgWriter{{Process: id, Dataset: ebpf.Dataset{Name: "tank/media"}, Txg: 12, Commits: 2,
			First: at.Add(5 * time.Millisecond), Last: at.Add(5 * time.Millisecond)}},
	})
	if len(rows) != 6 || lookups != 2 {
		t.Fatalf("rows = %d, /proc lookups = %d", len(rows), lookups)
	}
	if rows[0].Proc.Cmdline != "" || rows[2].Proc.Cmdline != "" || !rows[3].Proc.KernelThread {
		t.Errorf("identity from before exec, reused PID or kernel worker was overwritten")
	}
	proc := rows[1].Proc
	if proc.Start != "1234567890123456789" || proc.CgroupID != "9007199254740999" ||
		proc.Comm != "worker" || proc.Cmdline != "worker --token [redacted]" || proc.Container != "app" {
		t.Errorf("activity process = %+v", proc)
	}
	if rows[4].Kind != "txg_sync" || rows[4].Proc != nil ||
		rows[5].Kind != "txg_writer" || rows[5].Txg != rows[4].Txg || rows[5].Verified == nil || *rows[5].Verified {
		t.Errorf("TXG sync/writer rows = %+v", rows[4:])
	}
}
