package ebpf

import (
	"bytes"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/secretmask"
)

// Hook mirrors `enum hook` in bpf/spinwatch.bpf.c: one value per program; 0 is never a hook.
type Hook uint32

const (
	HookRead Hook = iota + 1
	HookWrite
	HookCreate
	HookMkdir
	HookUnlink
	HookRmdir
	HookRename
	HookSetattr
	HookLink
	HookSymlink
	HookMmapWrite
	HookZioRead
	HookSpaSync
	HookExec
	HookReadReturn
	HookWriteReturn
	HookTxCommit
	HookCreateReturn
	HookMkdirReturn
	HookUnlinkReturn
	HookRmdirReturn
	HookRenameReturn
	HookSetattrReturn
	HookLinkReturn
	HookSymlinkReturn
	HookXattr
	HookFallocate
	HookClone
	HookXattrReturn
	HookFallocateReturn
	HookCloneReturn
	HookCopyRange
	HookPosixACL
	HookNFS4ACL
	HookTrustedXattr
	HookCopyRangeReturn
	HookPosixACLReturn
	HookNFS4ACLReturn
	HookTrustedXattrReturn
	hookCount
)

var hookNames = [...]string{
	HookRead: "read", HookWrite: "write", HookCreate: "create", HookMkdir: "mkdir",
	HookUnlink: "unlink", HookRmdir: "rmdir", HookRename: "rename", HookSetattr: "setattr",
	HookLink: "link", HookSymlink: "symlink", HookMmapWrite: "mmap_write",
	HookZioRead: "zio_read", HookSpaSync: "spa_sync", HookExec: "exec",
	HookReadReturn: "read_return", HookWriteReturn: "write_return", HookTxCommit: "tx_commit",
	HookCreateReturn: "create_return", HookMkdirReturn: "mkdir_return", HookUnlinkReturn: "unlink_return",
	HookRmdirReturn: "rmdir_return", HookRenameReturn: "rename_return", HookSetattrReturn: "setattr_return",
	HookLinkReturn: "link_return", HookSymlinkReturn: "symlink_return",
	HookXattr: "xattr", HookFallocate: "fallocate", HookClone: "clone",
	HookXattrReturn: "xattr_return", HookFallocateReturn: "fallocate_return", HookCloneReturn: "clone_return",
	HookCopyRange: "copy_range", HookPosixACL: "posix_acl", HookNFS4ACL: "nfs4_acl", HookTrustedXattr: "trusted_xattr",
	HookCopyRangeReturn: "copy_range_return", HookPosixACLReturn: "posix_acl_return",
	HookNFS4ACLReturn: "nfs4_acl_return", HookTrustedXattrReturn: "trusted_xattr_return",
}

func (h Hook) String() string {
	if h > 0 && h < hookCount {
		return hookNames[h]
	}
	return "hook(" + strconv.Itoa(int(h)) + ")"
}

// Op mirrors `enum op`: what an activity or transfer row counts.
type Op uint32

const (
	OpRead  Op = 1
	OpWrite Op = 2 // writes and every metadata change
)

func (o Op) String() string {
	switch o {
	case OpRead:
		return "read"
	case OpWrite:
		return "write"
	}
	return "op(" + strconv.Itoa(int(o)) + ")"
}

// Drop is why an event was not recorded. Those before dropCount mirror `enum drop`.
type Drop uint32

const (
	DropActivityFull Drop = iota
	DropDiskReadsFull
	DropTxgSyncsFull
	DropExecsFull
	DropBytesFull
	DropTxgWritersFull
	DropNoBuffer
	DropPoolNameTooLong
	DropRWCallUnpaired
	DropMetaCallUnpaired
	DropCallTxgsFull
	DropTxDatasetUnmatched
	dropCount
	// DropProgramSkipped is the kernel's own count: programs it did not run, before any filter.
	DropProgramSkipped
)

var dropNames = [...]string{
	DropActivityFull: "activity_full", DropDiskReadsFull: "disk_reads_full",
	DropTxgSyncsFull: "txg_syncs_full", DropExecsFull: "execs_full",
	DropBytesFull: "bytes_full", DropTxgWritersFull: "txg_writers_full",
	DropNoBuffer: "no_buffer", DropPoolNameTooLong: "pool_name_too_long",
	DropRWCallUnpaired: "rw_call_unpaired", DropMetaCallUnpaired: "meta_call_unpaired",
	DropCallTxgsFull: "call_txgs_full", DropTxDatasetUnmatched: "tx_dataset_unmatched",
	DropProgramSkipped: "program_skipped",
}

func (d Drop) String() string {
	if int(d) < len(dropNames) && dropNames[d] != "" {
		return dropNames[d]
	}
	return "drop(" + strconv.Itoa(int(d)) + ")"
}

// Stream names one double-buffered aggregate.
type Stream string

const (
	StreamActivity   Stream = "activity"
	StreamDiskReads  Stream = "disk_reads"
	StreamTxgSyncs   Stream = "txg_syncs"
	StreamExecs      Stream = "execs"
	StreamBytes      Stream = "bytes"
	StreamTxgWriters Stream = "txg_writers"
)

// StreamCapacity is each stream's inner map max_entries in bpf/spinwatch.bpf.c: keys one buffer holds per drain.
var StreamCapacity = map[Stream]int{
	StreamActivity: 16384, StreamDiskReads: 8192, StreamTxgSyncs: 1024,
	StreamExecs: 8192, StreamBytes: 16384, StreamTxgWriters: 8192,
}

// lostBy maps a drop reason to the streams that lost events to it. A pool name too long to
// watch is not a loss: such a pool can never be watched. For DropProgramSkipped see fedBy.
var lostBy = map[Drop][]Stream{
	DropActivityFull:       {StreamActivity},
	DropDiskReadsFull:      {StreamDiskReads},
	DropTxgSyncsFull:       {StreamTxgSyncs},
	DropExecsFull:          {StreamExecs},
	DropBytesFull:          {StreamBytes},
	DropTxgWritersFull:     {StreamTxgWriters},
	DropRWCallUnpaired:     {StreamBytes, StreamTxgWriters},
	DropMetaCallUnpaired:   {StreamTxgWriters},
	DropCallTxgsFull:       {StreamTxgWriters},
	DropTxDatasetUnmatched: {StreamTxgWriters},
	DropNoBuffer:           {StreamActivity, StreamDiskReads, StreamTxgSyncs, StreamExecs, StreamBytes, StreamTxgWriters},
}

// fedBy lists the streams a hook's program feeds, so what one it did not run for may be missing from.
func fedBy(h Hook) []Stream {
	switch h {
	case HookZioRead:
		return []Stream{StreamDiskReads}
	case HookSpaSync:
		return []Stream{StreamTxgSyncs}
	case HookExec:
		return []Stream{StreamExecs}
	case HookMmapWrite:
		return []Stream{StreamActivity}
	case HookRead, HookWrite:
		return []Stream{StreamActivity, StreamBytes, StreamTxgWriters}
	case HookReadReturn, HookWriteReturn:
		return []Stream{StreamBytes, StreamTxgWriters}
	}
	if slices.Contains(zplHooks, h) {
		return []Stream{StreamActivity, StreamTxgWriters}
	}
	return []Stream{StreamTxgWriters}
}

// Unit is an optional, separately switched part of the sensor set.
type Unit string

const (
	UnitBytes      Unit = "bytes"       // completed bytes per ZPL read/write (kretprobes)
	UnitTxgWriters Unit = "txg_writers" // which txgs each successful watched ZPL call committed into
)

// Dev is a device number as mountinfo prints it (major:minor).
type Dev struct{ Major, Minor uint32 }

// ParseDev reads mountinfo's third field, e.g. "0:57".
func ParseDev(s string) (Dev, error) {
	major, minor, ok := strings.Cut(s, ":")
	if !ok {
		return Dev{}, fmt.Errorf("device %q: want major:minor", s)
	}
	ma, err1 := strconv.ParseUint(major, 10, 12)
	mi, err2 := strconv.ParseUint(minor, 10, 20)
	if err1 != nil || err2 != nil {
		return Dev{}, fmt.Errorf("device %q: want major:minor within the kernel's 12:20 bits", s)
	}
	return Dev{uint32(ma), uint32(mi)}, nil
}

func (d Dev) String() string { return fmt.Sprintf("%d:%d", d.Major, d.Minor) }

// kernel encodes d as the kernel's internal dev_t (super_block.s_dev): MKDEV is major<<20 | minor.
func (d Dev) kernel() uint32 { return d.Major<<20 | d.Minor }

func devFromKernel(v uint32) Dev { return Dev{v >> 20, v & (1<<20 - 1)} }

// Dataset is one mounted ZFS dataset to watch, named as ZFS names it ("tank/media").
type Dataset struct {
	Dev  Dev
	Name string
}

// Pool is the dataset's pool: its name up to the first '/'.
func (d Dataset) Pool() string {
	pool, _, _ := strings.Cut(d.Name, "/")
	return pool
}

// Process is the process an event ran in, captured in the kernel at the event.
type Process struct {
	TGID         uint32
	StartBoot    uint64 // group leader's start, ns since boot (CLOCK_BOOTTIME)
	KernelThread bool
	Comm         string // group leader's name, as /proc/<tgid>/comm
	CgroupID     uint64 // cgroup v2 id of the task at the event
}

// userHZ is USER_HZ, the fixed unit of /proc/<pid>/stat times on every Linux ABI.
const userHZ = 100

// StartTicks is the process start as /proc/<tgid>/stat field 22 reports it, to confirm an instance before enrichment.
func (p Process) StartTicks() uint64 { return p.StartBoot / (uint64(time.Second) / userHZ) }

// Activity is one process's reads or writes on one watched dataset during one drain.
type Activity struct {
	Process
	Dataset     Dataset
	DatasetID   uint32
	Op          Op
	Events      uint64 // ZPL calls; every metadata change counts as one write
	First, Last time.Time
}

// DiskRead is one process's reads that missed ARC on one watched pool during one drain.
type DiskRead struct {
	Process
	Pool        string
	PoolID      uint32
	Events      uint64 // zio_read calls for non-embedded blocks
	First, Last time.Time
}

// TxgSync is a watched pool starting to sync a txg. It does not say the txg wrote anything.
type TxgSync struct {
	Pool   string
	PoolID uint32
	Txg    uint64
	At     time.Time // spa_sync's entry
	Mono   uint64    // the same entry on CLOCK_MONOTONIC, immune to wall-clock steps
}

// Transfer is the bytes one process's completed ZPL reads or writes returned (unit "bytes").
type Transfer struct {
	Process
	Dataset     Dataset
	DatasetID   uint32
	Op          Op
	Calls       uint64 // calls that returned > 0 bytes
	Bytes       uint64
	First, Last time.Time // when those calls returned
}

// TxgWriter is one process's successful ZPL calls on one watched dataset that committed into one
// txg (unit "txg_writers"). Use it for exact attribution only when Verified (README, "Self-checks").
type TxgWriter struct {
	Process
	Dataset     Dataset
	DatasetID   uint32
	Txg         uint64
	Commits     uint64
	First, Last time.Time // when those calls returned
	Verified    bool      // its txg sat in its pool's spa_sync window (TxgCheck)
}

// argvLen is ARGV_LEN in the C source: the bytes of arguments an exec row keeps.
const argvLen = 256

// splitArgv masks the kept part (raw) of an area-byte argument area. A cut-off last argument is
// dropped first: masking needs whole arguments (a URL cut before its '@' keeps its password).
func splitArgv(raw []byte, area uint32) (args []string, truncated bool) {
	truncated = area > uint32(len(raw))
	if len(raw) > 0 && raw[len(raw)-1] != 0 {
		truncated = true
		raw = raw[:bytes.LastIndexByte(raw, 0)+1]
	}
	return secretmask.ProcessArgs(raw), truncated
}

// Exec is a process instance replacing its program; Process and Argv are the last program's.
type Exec struct {
	Process
	Argv          []string // credentials masked (internal/secretmask)
	ArgvTruncated bool     // capture was incomplete; a cut-off last argument is dropped
	Execs         uint64
	First, Last   time.Time
}

type WriterState string

const (
	WriterOff         WriterState = "off"
	WriterOn          WriterState = "on"
	WriterUnsupported WriterState = "unsupported"
	WriterFailed      WriterState = "failed"
)

// Snapshot is what one Drain returns. Times are wall-clock, converted from the kernel's
// CLOCK_MONOTONIC through one anchor taken at the drain.
type Snapshot struct {
	At         time.Time
	Activity   []Activity
	DiskReads  []DiskRead
	TxgSyncs   []TxgSync
	Transfers  []Transfer  // unit "bytes"
	TxgWriters []TxgWriter // unit "txg_writers"
	Execs      []Exec

	// Through is each stream's watermark: every event before it is in this or an earlier
	// snapshot. Rows can run a little past it; those events are never repeated.
	Through map[Stream]time.Time
	// Dropped counts events lost per stream since the previous drain's counter read, i.e. in
	// (DroppedSince, DroppedUntil]. That window is not Through's: a gap may sit in these rows or the next.
	Dropped                    map[Stream]uint64
	DroppedSince, DroppedUntil time.Time
	Drops                      map[Drop]uint64 // the same losses by reason, pool_name_too_long included
	// Errors holds a stream whose swap was deferred (rows wait for the next drain), whose rows
	// could not all be read (lost; the count is unknown), or whose loss counters were unreadable.
	Errors map[Stream]error

	WriterLossFrom, WriterLossTo time.Time // writer rows possibly lost, reaching back to the last watermark
	WritersSettled               time.Time // writer rows are complete for TXGs whose sync began by then, outside gaps

	HookCalls map[Hook]uint64 // since the previous drain, before filtering
	DevSample Dev             // last s_dev any ZPL hook read; see DevCheck
}

// Seconds lists the Unix seconds holding a row's first and last events: the observed endpoints,
// never the seconds between (a drain is about a second long, so there rarely are any).
func Seconds(first, last time.Time) []int64 {
	a, b := first.Unix(), last.Unix()
	if a == b {
		return []int64{a}
	}
	return []int64{a, b}
}
