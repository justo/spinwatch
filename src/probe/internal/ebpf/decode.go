//go:build 386 || amd64

package ebpf

// folded is one key's per-CPU counts reduced: sums, earliest first, latest last and its cgroup.
type folded struct {
	events, bytes uint64
	first, last   uint64
	cgroupID      uint64
}

func fold(perCPU []spinwatchCounts) folded {
	var f folded
	for _, c := range perCPU {
		if c.Events == 0 {
			continue
		}
		f.events += c.Events
		f.bytes += c.Bytes
		if f.first == 0 || c.FirstNs < f.first {
			f.first = c.FirstNs
		}
		if c.LastNs >= f.last {
			f.last = c.LastNs
			f.cgroupID = c.CgroupId
		}
	}
	return f
}

func decodeProcess(p spinwatchProcess, cgroupID uint64) Process {
	return Process{
		TGID:         p.Tgid,
		StartBoot:    p.StartNs,
		KernelThread: p.Kthread != 0,
		Comm:         cString(p.Comm[:]),
		CgroupID:     cgroupID,
	}
}

func cString(b []int8) string {
	out := make([]byte, 0, len(b))
	for _, c := range b {
		if c == 0 {
			break
		}
		out = append(out, byte(c))
	}
	return string(out)
}

// decodeArgv turns the kernel's argument buffer into masked whole arguments (splitArgv).
func decodeArgv(raw []int8, n, area uint32) (args []string, truncated bool) {
	b := make([]byte, min(int(n), len(raw)))
	for i := range b {
		b[i] = byte(raw[i])
	}
	return splitArgv(b, int(area))
}

// decoder turns one drain's rows into records: ids to names through the bindings, kernel times to wall time.
type decoder struct {
	datasets *bindings[Dataset]
	pools    *bindings[string]
	at       anchor
}

func (d decoder) activity(k spinwatchActivityKey, v []spinwatchCounts) (Activity, bool) {
	f := fold(v)
	dataset, _ := d.datasets.lookup(k.DatasetId)
	return Activity{
		Process:   decodeProcess(k.Proc, f.cgroupID),
		Dataset:   dataset,
		DatasetID: k.DatasetId,
		Op:        Op(k.Op),
		Events:    f.events,
		First:     d.at.wallOf(f.first),
		Last:      d.at.wallOf(f.last),
	}, f.events > 0
}

func (d decoder) diskRead(k spinwatchDiskReadKey, v []spinwatchCounts) (DiskRead, bool) {
	f := fold(v)
	pool, _ := d.pools.lookup(k.PoolId)
	return DiskRead{
		Process: decodeProcess(k.Proc, f.cgroupID),
		Pool:    pool,
		PoolID:  k.PoolId,
		Events:  f.events,
		First:   d.at.wallOf(f.first),
		Last:    d.at.wallOf(f.last),
	}, f.events > 0
}

func (d decoder) txgSync(k spinwatchTxgKey, v []spinwatchCounts) (TxgSync, bool) {
	f := fold(v)
	pool, _ := d.pools.lookup(k.PoolId)
	return TxgSync{Pool: pool, PoolID: k.PoolId, Txg: k.Txg, At: d.at.wallOf(f.first)}, f.events > 0
}

func (d decoder) transfer(k spinwatchActivityKey, v []spinwatchCounts) (Transfer, bool) {
	f := fold(v)
	dataset, _ := d.datasets.lookup(k.DatasetId)
	return Transfer{
		Process:   decodeProcess(k.Proc, f.cgroupID),
		Dataset:   dataset,
		DatasetID: k.DatasetId,
		Op:        Op(k.Op),
		Calls:     f.events,
		Bytes:     f.bytes,
		First:     d.at.wallOf(f.first),
		Last:      d.at.wallOf(f.last),
	}, f.events > 0
}

func (d decoder) txgWriter(k spinwatchTxgWriterKey, v []spinwatchCounts) (TxgWriter, bool) {
	f := fold(v)
	dataset, _ := d.datasets.lookup(k.DatasetId)
	return TxgWriter{
		Process:   decodeProcess(k.Proc, f.cgroupID),
		Dataset:   dataset,
		DatasetID: k.DatasetId,
		Txg:       k.Txg,
		Commits:   f.events,
		First:     d.at.wallOf(f.first),
		Last:      d.at.wallOf(f.last),
	}, f.events > 0
}

func (d decoder) exec(k spinwatchExecKey, v spinwatchExecRecord) (Exec, bool) {
	argv, truncated := decodeArgv(v.Argv[:], v.ArgvLen, v.ArgvArea)
	return Exec{
		Process: Process{
			TGID:      k.Tgid,
			StartBoot: k.StartNs,
			Comm:      cString(v.Comm[:]),
			CgroupID:  v.CgroupId,
		},
		Argv:          argv,
		ArgvTruncated: truncated,
		Execs:         v.Execs,
		First:         d.at.wallOf(v.FirstNs),
		Last:          d.at.wallOf(v.LastNs),
	}, v.Execs > 0
}
