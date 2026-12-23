//go:build 386 || amd64

package ebpf

import (
	"slices"
	"testing"
	"time"
)

func TestDrainKeepsOriginalBindingsAndCountsAcrossCPUs(t *testing.T) {
	f := newFixture(t, true)
	c := f.c
	reads, readSlot := newFakeStream[spinwatchDiskReadKey, perCPU](StreamDiskReads, c.mono)
	syncs, syncSlot := newFakeStream[spinwatchTxgKey, perCPU](StreamTxgSyncs, c.mono)
	writers, writerSlot := newFakeStream[spinwatchTxgWriterKey, perCPU](StreamTxgWriters, c.mono)
	c.diskReads, c.txgSyncs, c.txgWriters = reads, syncs, writers

	const poolID = 7
	c.decode.pools.commitAdd("tank", poolID)
	ds := Dataset{Dev{0, 50}, "tank/media"}
	proc := spinwatchProcess{Tgid: 42, StartNs: 11, CgroupId: 72, Comm: [16]int8{'c', 'p'}}
	counts := perCPU{{Events: 2, Bytes: 12, FirstNs: 30, LastNs: 50}, {}, {Events: 1, Bytes: 8, FirstNs: 10, LastNs: 10}}
	readSlot.live.rows[spinwatchDiskReadKey{Proc: proc, PoolId: poolID}] = counts
	syncSlot.live.rows[spinwatchTxgKey{PoolId: poolID, Txg: 99}] = counts
	f.bytes.live.rows[spinwatchActivityKey{Proc: proc, DatasetId: f.tank, Op: uint32(OpWrite)}] = counts
	writerSlot.live.rows[spinwatchTxgWriterKey{Proc: proc, DatasetId: f.tank, Txg: 99}] = counts

	c.decode.datasets.commitRemove(ds)
	c.decode.datasets.commitAdd(Dataset{ds.Dev, "pool2/data"}, f.tank+1)
	c.decode.pools.commitRemove("tank")
	c.decode.pools.commitAdd("tank", poolID+1)
	at := anchor{mono: 100, wall: time.Unix(1000, 0)}
	snap := c.drainLocked(at)
	first, last := at.wall.Add(-90*time.Nanosecond), at.wall.Add(-50*time.Nanosecond)
	p := Process{TGID: 42, StartBoot: 11, CgroupID: 72, Comm: "cp"}
	wantRead := DiskRead{Process: p, Pool: "tank", PoolID: poolID, Events: 3, First: first, Last: last}
	if !slices.Equal(snap.DiskReads, []DiskRead{wantRead}) {
		t.Errorf("disk reads %+v", snap.DiskReads)
	}
	wantTxgSync := TxgSync{Pool: "tank", PoolID: poolID, Txg: 99, At: first, Mono: 10}
	if !slices.Equal(snap.TxgSyncs, []TxgSync{wantTxgSync}) {
		t.Errorf("syncs %+v", snap.TxgSyncs)
	}
	wantTransfer := Transfer{Process: p, Dataset: ds, DatasetID: f.tank, Op: OpWrite, Calls: 3, Bytes: 20, First: first, Last: last}
	if !slices.Equal(snap.Transfers, []Transfer{wantTransfer}) {
		t.Errorf("transfers %+v", snap.Transfers)
	}
	wantTxgWriter := TxgWriter{Process: p, Dataset: ds, DatasetID: f.tank, Txg: 99, Commits: 3, First: first, Last: last}
	if !slices.Equal(snap.TxgWriters, []TxgWriter{wantTxgWriter}) {
		t.Errorf("writers %+v", snap.TxgWriters)
	}
}

func TestDecodeArgvRespectsBothLengths(t *testing.T) {
	const command = "cp\x00-a\x00"
	const size = uint32(len(command))
	var raw [argvLen]int8
	copy(raw[:], int8s(command+"old-argument\x00"))
	for _, tc := range []struct {
		n, area   uint32
		want      []string
		truncated bool
	}{
		{^uint32(0), size, []string{"cp", "-a"}, false},
		{size, 0, nil, false},
		{0, size, nil, true},
		{size - 1, ^uint32(0), []string{"cp"}, true},
		{size, size - 1, []string{"cp"}, true},
	} {
		args, truncated := decodeArgv(raw[:], tc.n, tc.area)
		if truncated != tc.truncated || !slices.Equal(args, tc.want) {
			t.Errorf("read %d, area %d: got %q, truncated=%v", tc.n, tc.area, args, truncated)
		}
	}
}

func TestDecodeMasksCommandInFirstArgument(t *testing.T) {
	for command, want := range map[string]string{
		"tool --token=fictional\x00-v\x00":               "tool --token=[redacted] -v",
		"tool --token\x00fictional\x00":                  "tool --token [redacted]",
		"tool --token\x00fictional multi word\x00-v\x00": "tool --token [redacted] -v",
	} {
		n := uint32(len(command))
		args, truncated := decodeArgv(int8s(command), n, n)
		if truncated || len(args) != 1 || args[0] != want {
			t.Errorf("unexpected process title %q, truncated=%v", args, truncated)
		}
	}
}

func FuzzDecodeArgvBounds(f *testing.F) {
	f.Add("cp\x00-a\x00", uint32(6), uint32(6))
	f.Add("app\x00--token=fictional\x00", ^uint32(0), uint32(12))
	f.Add("tool\x00", uint32(0), ^uint32(0))
	f.Fuzz(func(t *testing.T, command string, n, area uint32) {
		var raw [argvLen]int8
		for i := 0; i < min(len(command), len(raw)); i++ {
			raw[i] = int8(command[i])
		}
		args, truncated := decodeArgv(raw[:], n, area)
		limit := min(n, area, argvLen)
		for i := limit; i < argvLen; i++ {
			raw[i] = 'x'
		}
		again, cut := decodeArgv(raw[:], n, area)
		if !slices.Equal(again, args) || cut != truncated {
			t.Error("bytes outside the recorded arguments affected the decoded command")
		}
		if want := area > limit || limit > 0 && raw[limit-1] != 0; truncated != want {
			t.Errorf("read %d, area %d: truncated = %v, want %v", n, area, truncated, want)
		}
	})
}
