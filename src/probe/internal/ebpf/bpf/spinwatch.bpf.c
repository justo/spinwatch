// SPDX-License-Identifier: GPL-2.0
/*
 * SpinWatch kernel sensors.
 *
 *   activity     which process read or wrote which watched ZFS dataset
 *   disk_reads   which process's reads missed ARC and went to a watched pool's vdevs
 *   txg_syncs    when each watched pool started syncing which txg
 *   execs        which process exec'd, with its new name and (bounded) argv
 *   bytes        optional: bytes each ZPL read/write actually returned
 *   txg_writers  optional: which process's successful ZPL calls committed into which txg
 *
 * Every program does the same few things and nothing else: count the call,
 * drop it unless userspace watches its dataset or pool, build a key, add one
 * event to the current buffer of its stream. Reducing per-CPU values, clocks,
 * names, masking and every verdict happen in Go. ../README.md explains the
 * whole design.
 */
#include "kernel.h"

#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>

char LICENSE[] SEC("license") = "GPL";

/*
 * Optional units, fixed when the object is loaded (Go sets them before
 * load; the verifier then drops the dead branches). Their programs are
 * loaded and attached only when the unit is on.
 */
const volatile bool count_bytes = false;

/* Record shapes. bpf2go generates their Go twins; no implicit padding anywhere. */

/* One value per program; hook_calls is indexed by it. 0 is never a hook. */
enum hook {
	HOOK_READ = 1,
	HOOK_WRITE,
	HOOK_CREATE,
	HOOK_MKDIR,
	HOOK_UNLINK,
	HOOK_RMDIR,
	HOOK_RENAME,
	HOOK_SETATTR,
	HOOK_LINK,
	HOOK_SYMLINK,
	HOOK_MMAP_WRITE,
	HOOK_ZIO_READ,
	HOOK_SPA_SYNC,
	HOOK_EXEC,
	HOOK_READ_RETURN,
	HOOK_WRITE_RETURN,
	HOOK_TX_COMMIT,
	HOOK_CREATE_RETURN,
	HOOK_MKDIR_RETURN,
	HOOK_UNLINK_RETURN,
	HOOK_RMDIR_RETURN,
	HOOK_RENAME_RETURN,
	HOOK_SETATTR_RETURN,
	HOOK_LINK_RETURN,
	HOOK_SYMLINK_RETURN,
	HOOK_XATTR,
	HOOK_FALLOCATE,
	HOOK_CLONE,
	HOOK_XATTR_RETURN,
	HOOK_FALLOCATE_RETURN,
	HOOK_CLONE_RETURN,
	HOOK_COPY_RANGE,
	HOOK_POSIX_ACL,
	HOOK_NFS4_ACL,
	HOOK_TRUSTED_XATTR,
	HOOK_COPY_RANGE_RETURN,
	HOOK_POSIX_ACL_RETURN,
	HOOK_NFS4_ACL_RETURN,
	HOOK_TRUSTED_XATTR_RETURN,
	HOOK_COUNT,
};

/* What an activity or bytes row counts. Every ZPL hook but read is a write. */
enum op {
	OP_READ = 1,
	OP_WRITE = 2,
};

/* Why an event that passed the filter was not recorded; drops is indexed by it. */
enum drop {
	DROP_ACTIVITY_FULL,      /* a stream's buffer had no room for a new key */
	DROP_DISK_READS_FULL,
	DROP_TXG_SYNCS_FULL,
	DROP_EXECS_FULL,
	DROP_BYTES_FULL,
	DROP_TXG_WRITERS_FULL,
	DROP_NO_BUFFER,          /* an outer map's slot was empty */
	DROP_POOL_NAME_TOO_LONG, /* spa_name filled the 64-byte buffer: never a watched pool */
	DROP_RW_CALL_UNPAIRED,   /* a watched read/write call never met its return: bytes and txgs lost */
	DROP_META_CALL_UNPAIRED, /* the same for a metadata call: txgs lost */
	DROP_CALL_TXGS_FULL,     /* a successful call exceeded the stash's TXG capacity */
	DROP_TX_DATASET_UNMATCHED, /* a successful change committed only to other datasets */
	DROP_COUNT,
};

#define POOL_NAME_LEN 64
#define ARGV_LEN 256
#define CALL_TXG_WINDOW 64

/* The process an event ran in, as the kernel saw it at the event. */
struct process {
	__u64 start_ns; /* group leader's start_boottime: the instant /proc/<tgid>/stat field 22 reports */
	__u64 cgroup_id; /* separate rows when the actor moves between cgroups */
	__u32 tgid;
	__u32 kthread;  /* 1 for a kernel thread (z_rd_int, txg_sync, ...) */
	char comm[16];  /* group leader's name, = /proc/<tgid>/comm; not the thread's */
};

/* Per-CPU value of every counting stream. Go sums and takes the min/max times. */
struct counts {
	__u64 events;
	__u64 bytes;     /* bytes stream only */
	__u64 first_ns;  /* CLOCK_MONOTONIC, this CPU's first event in this buffer */
	__u64 last_ns;   /* CLOCK_MONOTONIC, this CPU's latest event in this buffer */
};

/* activity and bytes: a process used a watched dataset. */
struct activity_key {
	struct process proc;
	__u32 dataset_id; /* userspace's id for the watched (s_dev, dataset) */
	__u32 op;         /* enum op */
};

/* disk_reads: a process's reads missed ARC on a watched pool. */
struct disk_read_key {
	struct process proc;
	__u32 pool_id;
	__u32 _pad;
};

/* txg_syncs: a watched pool started syncing a txg. */
struct txg_key {
	__u64 txg;
	__u32 pool_id;
	__u32 _pad;
};

/* txg_writers: a process's successful ZPL call on a watched dataset committed into a txg. */
struct txg_writer_key {
	struct process proc;
	__u64 txg;
	__u32 dataset_id;
	__u32 _pad;
};

/* execs: one row per process instance; a second exec overwrites name and argv. */
struct exec_key {
	__u64 start_ns;
	__u32 tgid;
	__u32 _pad;
};

struct exec_record {
	__u64 execs;
	__u64 first_ns;
	__u64 last_ns;
	__u64 cgroup_id;
	__u32 argv_len;      /* bytes of argv read, at most ARGV_LEN */
	__u32 argv_area;     /* bytes of the whole argument area; more than argv_len means cut */
	char comm[16];       /* the new program's name */
	char argv[ARGV_LEN]; /* NUL-separated arguments, cut at ARGV_LEN; never the environment */
};

/* The watched ZPL call a thread is in (see zpl_calls). */
struct zpl_call {
	__u64 start_ns; /* entry time; Go retires entries whose return never came */
	__u64 sb;       /* the dataset's struct super_block, to tell its transactions from others */
	__u32 dataset_id;
	__u32 hook;
	__u64 first_txg;
	__u32 txg_span; /* highest recorded offset + 1; zero until the first commit */
	__u32 txg_overflow;
	__u32 foreign_tx; /* 1 once the call committed a transaction of another dataset */
	__u32 writer_generation;
	__u32 txg_commits[CALL_TXG_WINDOW]; /* zero for every TXG the call skipped */
};

/*
 * Never read or written. bpf2go generates Go twins only for types present
 * in BTF, and nothing else puts the record types there (see BUFFERED_STREAM).
 */
struct record_types {
	struct activity_key activity;
	struct disk_read_key disk_read;
	struct txg_key txg;
	struct txg_writer_key txg_writer;
	struct exec_key exec_key;
	struct exec_record exec;
	struct counts counts;
	struct zpl_call zpl_call;
	enum hook hook;
	enum op op;
	enum drop drop;
} record_types __attribute__((unused));

/*
 * A double-buffered stream. The outer map has one slot holding the inner
 * hash that programs write now. Userspace puts an empty inner hash in the
 * slot; the kernel waits for running programs (synchronize_rcu) before that
 * update returns, so the old inner hash is then complete and quiet, and
 * userspace reads and empties it.
 *
 * Inner maps give sizes, not types: clang 16 writes a type reached only
 * through a map-in-map definition into BTF as an unsized forward declaration.
 *
 * entries is the distinct keys one buffer holds, i.e. per drain (about a
 * second); an event for a new key past it is a *_full drop.
 */
#define BUFFERED_STREAM(name, inner_type, key_type, value_type, entries) \
	struct name##_buffer {                                           \
		__uint(type, inner_type);                                \
		__uint(map_flags, BPF_F_NO_PREALLOC);                    \
		__uint(max_entries, entries);                            \
		__uint(key_size, sizeof(key_type));                      \
		__uint(value_size, sizeof(value_type));                  \
	};                                                               \
	struct {                                                         \
		__uint(type, BPF_MAP_TYPE_ARRAY_OF_MAPS);                \
		__uint(max_entries, 1);                                  \
		__type(key, __u32);                                      \
		__array(values, struct name##_buffer);                   \
	} name SEC(".maps")

/* Counting streams are per-CPU: no atomics, and each CPU's first/last are exact. */
BUFFERED_STREAM(activity, BPF_MAP_TYPE_PERCPU_HASH, struct activity_key, struct counts, 16384);
BUFFERED_STREAM(disk_reads, BPF_MAP_TYPE_PERCPU_HASH, struct disk_read_key, struct counts, 8192);
BUFFERED_STREAM(txg_syncs, BPF_MAP_TYPE_PERCPU_HASH, struct txg_key, struct counts, 1024);
BUFFERED_STREAM(bytes, BPF_MAP_TYPE_PERCPU_HASH, struct activity_key, struct counts, 16384);
BUFFERED_STREAM(txg_writers, BPF_MAP_TYPE_PERCPU_HASH, struct txg_writer_key, struct counts, 8192);
/* An exec record is written by its own process only, so a plain hash is safe. */
BUFFERED_STREAM(execs, BPF_MAP_TYPE_HASH, struct exec_key, struct exec_record, 8192);

/* Filters. Only userspace writes them; BPF_F_RDONLY_PROG makes the verifier enforce it. */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(map_flags, BPF_F_RDONLY_PROG);
	__uint(max_entries, 4096); /* mounted datasets on watched pools */
	__type(key, __u32);        /* super_block.s_dev */
	__type(value, __u32);      /* dataset_id */
} watched_datasets SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(map_flags, BPF_F_RDONLY_PROG);
	__uint(max_entries, 64);
	__type(key, char[POOL_NAME_LEN]); /* spa_name, NUL-padded */
	__type(value, __u32);             /* pool_id */
} watched_pools SEC(".maps");

/*
 * Per-thread stash: the watched ZPL call each thread is in, keyed by thread
 * id. The optional units need it because their hooks run where the dataset
 * is not visible: a kretprobe sees only the return value, and dmu_tx_commit
 * only the transaction. Lifetime (README, "Stash"): opened at a watched
 * entry, filled by dmu_tx_commit, deleted by the paired return. Entries are
 * normally only calls in flight; LRU only bounds what missed returns leave.
 */
struct {
	__uint(type, BPF_MAP_TYPE_LRU_HASH);
	__uint(max_entries, 8192); /* threads inside a watched ZPL call at once */
	__type(key, __u32);
	__type(value, struct zpl_call);
} zpl_calls SEC(".maps");

/* Health counters: monotonic, per CPU, never reset. */
struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
	__uint(max_entries, HOOK_COUNT);
	__type(key, __u32);
	__type(value, __u64);
} hook_calls SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
	__uint(max_entries, DROP_COUNT);
	__type(key, __u32);
	__type(value, __u64);
} drops SEC(".maps");

/* The last s_dev any ZPL hook read, watched or not: the runtime dev check's sample. */
struct {
	__uint(type, BPF_MAP_TYPE_ARRAY);
	__uint(max_entries, 1);
	__type(key, __u32);
	__type(value, __u32);
} dev_sample SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_ARRAY);
	__uint(map_flags, BPF_F_RDONLY_PROG);
	__uint(max_entries, 1);
	__type(key, __u32);
	__type(value, __u32);
} writer_control SEC(".maps");

static __always_inline __u32 writer_generation(void)
{
	__u32 slot = 0;
	__u32 *generation = bpf_map_lookup_elem(&writer_control, &slot);
	return generation ? *generation : 0;
}

static __always_inline void bump(void *counters, __u32 index)
{
	__u64 *n = bpf_map_lookup_elem(counters, &index);

	if (n)
		(*n)++; /* per-CPU slot: no other CPU writes it */
}

static __always_inline void *current_buffer(void *outer)
{
	__u32 slot = 0;
	void *buffer = bpf_map_lookup_elem(outer, &slot);

	if (!buffer)
		bump(&drops, DROP_NO_BUFFER);
	return buffer;
}

static __always_inline __u32 current_tid(void)
{
	return (__u32)bpf_get_current_pid_tgid();
}

/*
 * Fills in the current process. bpf_get_current_task_btf returns a pointer
 * the verifier knows the type of, so the group leader, its start time and
 * its flags are plain loads (CO-RE-relocated; a faulting load reads 0), not
 * one helper call each. comm is a 16-byte array, so it is still copied with
 * one helper read.
 */
static __always_inline void fill_process(struct process *p)
{
	struct task_struct *leader = bpf_get_current_task_btf()->group_leader;

	p->tgid = bpf_get_current_pid_tgid() >> 32;
	p->start_ns = leader->start_boottime;
	p->cgroup_id = bpf_get_current_cgroup_id();
	p->kthread = (leader->flags & PF_KTHREAD) ? 1 : 0;
	bpf_core_read(&p->comm, sizeof(p->comm), &leader->comm);
}

/*
 * Adds events (and nbytes) to key's counts on this CPU. Call only after the
 * buffer lookup: a drain relies on every event that found the new buffer
 * having a timestamp later than the swap's start (README, "Drain").
 */
static __always_inline void add_events(void *buffer, const void *key, __u64 events, __u64 nbytes, enum drop full)
{
	struct counts *c = bpf_map_lookup_elem(buffer, key);
	__u64 now = bpf_ktime_get_ns();

	if (!c) {
		struct counts zero = {};

		/* Another CPU may insert the same key first; either way, look it up again. */
		bpf_map_update_elem(buffer, key, &zero, BPF_NOEXIST);
		c = bpf_map_lookup_elem(buffer, key);
		if (!c) {
			bump(&drops, full);
			return;
		}
	}
	if (c->events == 0)
		c->first_ns = now;
	c->events += events;
	c->bytes += nbytes;
	c->last_ns = now;
}

/* Looks up spa->spa_name in watched_pools; returns the pool id, or 0 when unwatched. */
static __always_inline __u32 watched_pool(const void *spa)
{
	char name[POOL_NAME_LEN];
	__u32 *pool_id;
	long len;

	/*
	 * ZFS has no BTF, so this is a raw read: spa_name is the first member of
	 * spa_t (char[ZFS_MAX_DATASET_NAME_LEN]) in every OpenZFS release. The
	 * helper NUL-terminates but does not pad, hence the memset.
	 */
	__builtin_memset(name, 0, sizeof(name));
	len = bpf_probe_read_kernel_str(name, sizeof(name), spa);
	if (len <= 0)
		return 0;
	if (len == sizeof(name)) {
		/* 63+ characters, possibly cut: never match it against a shorter name. */
		bump(&drops, DROP_POOL_NAME_TOO_LONG);
		return 0;
	}
	pool_id = bpf_map_lookup_elem(&watched_pools, name);
	return pool_id ? *pool_id : 0;
}

static __always_inline enum drop unpaired(__u32 hook)
{
	return hook == HOOK_READ || hook == HOOK_WRITE ? DROP_RW_CALL_UNPAIRED : DROP_META_CALL_UNPAIRED;
}

/*
 * Opens this thread's stash entry for a watched call (dataset_id != 0), or
 * removes it for an unwatched one. Every paired return deletes its entry, so
 * an entry still present here belongs to a call whose return was missed. The
 * one nested case is copy_file_range: when it cannot clone it falls back to
 * zpl_iter_read and zpl_iter_write in this thread, which take the slot over
 * and credit themselves. It has committed nothing by then, so nothing is lost.
 */
static __always_inline void open_call(enum hook hook, __u32 dataset_id, struct super_block *sb)
{
	if (hook == HOOK_MMAP_WRITE)
		return;
	__u32 generation = writer_generation();
	if (!generation && !(count_bytes && (hook == HOOK_READ || hook == HOOK_WRITE)))
		return;
	__u32 tid = current_tid();
	struct zpl_call *stale = bpf_map_lookup_elem(&zpl_calls, &tid);
	if (stale) {
		bool handed_over = stale->hook == HOOK_COPY_RANGE && !stale->txg_span;

		if (!handed_over && (count_bytes || stale->writer_generation == generation))
			bump(&drops, unpaired(stale->hook));
		if (!dataset_id)
			bpf_map_delete_elem(&zpl_calls, &tid);
	}
	if (!dataset_id)
		return;

	struct zpl_call fresh = {
		.start_ns = bpf_ktime_get_ns(),
		.sb = (__u64)sb,
		.dataset_id = dataset_id,
		.hook = hook,
		.writer_generation = generation,
	};
	if (bpf_map_update_elem(&zpl_calls, &tid, &fresh, BPF_ANY))
		bump(&drops, unpaired(hook));
}

/*
 * Counts one ZPL call against the dataset whose superblock is sb, if that
 * dataset is watched. Every ZFS dataset has its own superblock and an
 * anonymous s_dev, the major:minor PID 1's mountinfo shows for its mount.
 */
static __always_inline int on_zpl_call(enum hook hook, struct super_block *sb)
{
	struct activity_key key;
	__u32 slot = 0, dev, *sample, *dataset_id;
	void *buffer;

	bump(&hook_calls, hook);
	dev = BPF_CORE_READ(sb, s_dev);
	sample = bpf_map_lookup_elem(&dev_sample, &slot);
	if (sample)
		*sample = dev;

	dataset_id = bpf_map_lookup_elem(&watched_datasets, &dev);
	open_call(hook, dataset_id ? *dataset_id : 0, sb);
	if (!dataset_id)
		return 0;
	buffer = current_buffer(&activity);
	if (!buffer)
		return 0;

	__builtin_memset(&key, 0, sizeof(key));
	fill_process(&key.proc);
	key.dataset_id = *dataset_id;
	key.op = hook == HOOK_READ ? OP_READ : OP_WRITE;
	add_events(buffer, &key, 1, 0, DROP_ACTIVITY_FULL);
	return 0;
}

/*
 * The ZPL ("ZFS POSIX layer") functions are ZFS's implementations of the
 * kernel's file_operations and inode_operations, so their argument lists are
 * the kernel's VFS prototypes (identical on 6.12 and 6.18): argument
 * positions are kernel ABI, and every struct field is CO-RE-relocated.
 */

/* zpl_iter_read(iocb, to): every read() / pread / readv / io_uring / nfsd / splice read, cached or not. */
SEC("kprobe/zpl_iter_read")
int BPF_KPROBE(zpl_iter_read, struct kiocb *iocb)
{
	return on_zpl_call(HOOK_READ, BPF_CORE_READ(iocb, ki_filp, f_inode, i_sb));
}

/* zpl_iter_write(iocb, from): every buffered or direct write. */
SEC("kprobe/zpl_iter_write")
int BPF_KPROBE(zpl_iter_write, struct kiocb *iocb)
{
	return on_zpl_call(HOOK_WRITE, BPF_CORE_READ(iocb, ki_filp, f_inode, i_sb));
}

/*
 * Metadata writes: each dirties the pool without a read or write call. Since
 * 6.3 create, mkdir, rename, setattr and symlink take the mount's idmap
 * first; unlink, rmdir and link do not. The dataset comes from the parent
 * directory's superblock.
 */

/* zpl_create(idmap, dir, dentry, mode, excl): creat() / open(O_CREAT) of a new file. */
SEC("kprobe/zpl_create")
int BPF_KPROBE(zpl_create, void *idmap, struct inode *dir)
{
	return on_zpl_call(HOOK_CREATE, BPF_CORE_READ(dir, i_sb));
}

/* zpl_mkdir(idmap, dir, dentry, mode). 6.15 changed its return type, not its arguments. */
SEC("kprobe/zpl_mkdir")
int BPF_KPROBE(zpl_mkdir, void *idmap, struct inode *dir)
{
	return on_zpl_call(HOOK_MKDIR, BPF_CORE_READ(dir, i_sb));
}

/* zpl_unlink(dir, dentry). */
SEC("kprobe/zpl_unlink")
int BPF_KPROBE(zpl_unlink, struct inode *dir)
{
	return on_zpl_call(HOOK_UNLINK, BPF_CORE_READ(dir, i_sb));
}

/* zpl_rmdir(dir, dentry). */
SEC("kprobe/zpl_rmdir")
int BPF_KPROBE(zpl_rmdir, struct inode *dir)
{
	return on_zpl_call(HOOK_RMDIR, BPF_CORE_READ(dir, i_sb));
}

/*
 * zpl_rename2 (ZFS 2.3.0, TrueNAS 25.04) or zpl_rename (2.3.9+, 25.10 and
 * 27): (idmap, old_dir, old_dentry, new_dir, new_dentry, flags). The loader
 * attaches this one program to whichever symbol exists, rename2 first.
 */
SEC("kprobe/zpl_rename")
int BPF_KPROBE(zpl_rename, void *idmap, struct inode *old_dir)
{
	return on_zpl_call(HOOK_RENAME, BPF_CORE_READ(old_dir, i_sb));
}

/* zpl_setattr(idmap, dentry, iattr): chmod, chown, truncate, utimes. */
SEC("kprobe/zpl_setattr")
int BPF_KPROBE(zpl_setattr, void *idmap, struct dentry *dentry)
{
	return on_zpl_call(HOOK_SETATTR, BPF_CORE_READ(dentry, d_sb));
}

/* zpl_link(old_dentry, dir, dentry): a hard link. */
SEC("kprobe/zpl_link")
int BPF_KPROBE(zpl_link, struct dentry *old_dentry, struct inode *dir)
{
	return on_zpl_call(HOOK_LINK, BPF_CORE_READ(dir, i_sb));
}

/* zpl_symlink(idmap, dir, dentry, target). */
SEC("kprobe/zpl_symlink")
int BPF_KPROBE(zpl_symlink, void *idmap, struct inode *dir)
{
	return on_zpl_call(HOOK_SYMLINK, BPF_CORE_READ(dir, i_sb));
}

/*
 * Writes that reach neither write_iter nor an inode operation. Each is the
 * callback a kernel ops table points at, so it is never inlined and its
 * arguments are the kernel's prototype. Optional, so a missing one makes the
 * verdict partial instead of failing Open.
 */

/* user.* xattr_handler->set (6.3+): (handler, idmap, dentry, inode, name, value, size, flags). Set and remove. */
SEC("kprobe/zpl_xattr_user_set")
int BPF_KPROBE(zpl_xattr_user_set, void *handler, void *idmap, struct dentry *dentry, struct inode *inode)
{
	return on_zpl_call(HOOK_XATTR, BPF_CORE_READ(inode, i_sb));
}

/* file_operations->fallocate(file, mode, offset, len): preallocate, punch hole, zero range. */
SEC("kprobe/zpl_fallocate")
int BPF_KPROBE(zpl_fallocate, struct file *file)
{
	return on_zpl_call(HOOK_FALLOCATE, BPF_CORE_READ(file, f_inode, i_sb));
}

/* file_operations->remap_file_range(src, src_off, dst, dst_off, len, flags): FICLONE, FICLONERANGE. */
SEC("kprobe/zpl_remap_file_range")
int BPF_KPROBE(zpl_remap_file_range, struct file *src, __s64 src_off, struct file *dst)
{
	return on_zpl_call(HOOK_CLONE, BPF_CORE_READ(dst, f_inode, i_sb));
}

/*
 * file_operations->copy_file_range(src, src_off, dst, dst_off, len, flags).
 * Clones without zpl_remap_file_range, or falls back to a splice through
 * zpl_iter_read and zpl_iter_write (see open_call).
 */
SEC("kprobe/zpl_copy_file_range")
int BPF_KPROBE(zpl_copy_file_range, struct file *src, __s64 src_off, struct file *dst)
{
	return on_zpl_call(HOOK_COPY_RANGE, BPF_CORE_READ(dst, f_inode, i_sb));
}

/* inode_operations->set_acl (6.3+): (idmap, dentry, acl, type). Set and remove, access and default. */
SEC("kprobe/zpl_set_acl")
int BPF_KPROBE(zpl_set_acl, void *idmap, struct dentry *dentry)
{
	return on_zpl_call(HOOK_POSIX_ACL, BPF_CORE_READ(dentry, d_sb));
}

/* TrueNAS's system.nfs4_acl_xdr xattr_handler->set, arguments as zpl_xattr_user_set. */
SEC("kprobe/zpl_xattr_nfs41acl_set")
int BPF_KPROBE(zpl_xattr_nfs41acl_set, void *handler, void *idmap, struct dentry *dentry, struct inode *inode)
{
	return on_zpl_call(HOOK_NFS4_ACL, BPF_CORE_READ(inode, i_sb));
}

/* trusted.* xattr_handler->set, arguments as zpl_xattr_user_set. */
SEC("kprobe/zpl_xattr_trusted_set")
int BPF_KPROBE(zpl_xattr_trusted_set, void *handler, void *idmap, struct dentry *dentry, struct inode *inode)
{
	return on_zpl_call(HOOK_TRUSTED_XATTR, BPF_CORE_READ(inode, i_sb));
}

/*
 * zpl_page_mkwrite(vmf): the first write to a page of an mmap'd ZFS file.
 * Not in upstream OpenZFS 2.3.0, 2.3.9 or 2.4.4: the symbol was observed on
 * the TrueNAS 27 build only. Where it is missing, mmap writes run through
 * generic code with no ZFS symbol and the loader reports partial coverage.
 */
SEC("kprobe/zpl_page_mkwrite")
int BPF_KPROBE(zpl_page_mkwrite, struct vm_fault *vmf)
{
	return on_zpl_call(HOOK_MMAP_WRITE, BPF_CORE_READ(vmf, vma, vm_file, f_inode, i_sb));
}

/*
 * zio_read(pio, spa, bp, data, size, ...) creates the I/O for a block ARC
 * did not have, in the context of the process that wanted it (on 25.04 a
 * prefetch's later blocks are issued from z_rd_int threads). So this is a
 * read that missed ARC and goes to the pool's vdevs. On a pool with an SSD
 * cache or special vdev that need not be a spinning disk.
 *
 * Raw ZFS layout, no BTF; all of it is on-disk format, derived from the
 * OpenZFS 2.3.0, 2.3.9 and 2.4.4 source: a blkptr_t is three 16-byte DVAs,
 * then blk_prop at byte 48; blk_prop bit 39 marks an embedded block pointer,
 * whose data lives in the pointer itself. No disk I/O, so it is skipped.
 */
#define BLKPTR_PROP_OFFSET 48
#define BLKPTR_EMBEDDED_BIT 39

SEC("kprobe/zio_read")
int BPF_KPROBE(zio_read, void *pio, void *spa, const void *bp)
{
	struct disk_read_key key;
	__u64 blk_prop = 0;
	__u32 pool_id;
	void *buffer;

	bump(&hook_calls, HOOK_ZIO_READ);
	if (bpf_probe_read_kernel(&blk_prop, sizeof(blk_prop), bp + BLKPTR_PROP_OFFSET))
		return 0;
	if ((blk_prop >> BLKPTR_EMBEDDED_BIT) & 1)
		return 0;

	pool_id = watched_pool(spa);
	if (!pool_id)
		return 0;
	buffer = current_buffer(&disk_reads);
	if (!buffer)
		return 0;

	__builtin_memset(&key, 0, sizeof(key));
	fill_process(&key.proc);
	key.pool_id = pool_id;
	add_events(buffer, &key, 1, 0, DROP_DISK_READS_FULL);
	return 0;
}

/*
 * spa_sync(spa, txg) runs in the pool's txg_sync thread once per txg, as it
 * starts writing the txg out. It marks the boundary only: it says nothing
 * about which writes the txg carries (txg_writers does).
 */
SEC("kprobe/spa_sync")
int BPF_KPROBE(spa_sync, void *spa, __u64 txg)
{
	struct txg_key key;
	__u32 pool_id;
	void *buffer;

	bump(&hook_calls, HOOK_SPA_SYNC);
	pool_id = watched_pool(spa);
	if (!pool_id)
		return 0;
	buffer = current_buffer(&txg_syncs);
	if (!buffer)
		return 0;

	__builtin_memset(&key, 0, sizeof(key));
	key.txg = txg;
	key.pool_id = pool_id;
	add_events(buffer, &key, 1, 0, DROP_TXG_SYNCS_FULL);
	return 0;
}

/*
 * Fires in the exec'ing task once the new program is loaded, so comm and
 * the argument area already belong to it. A raw tracepoint attaches by name
 * with no tracefs, which the probe container does not mount. Unfiltered:
 * every exec on the host, so a short-lived process keeps its name and argv
 * whatever it touches later.
 *
 * argv is read from the new program's own memory, between mm->arg_start and
 * mm->arg_end and never past it (the environment follows), cut at ARGV_LEN.
 * Go drops a cut-off last argument and masks credentials
 * (internal/secretmask) before anything leaves it.
 */
SEC("raw_tracepoint/sched_process_exec")
int sched_process_exec(void *ctx)
{
	struct task_struct *task = (struct task_struct *)bpf_get_current_task();
	struct task_struct *leader = BPF_CORE_READ(task, group_leader);
	struct exec_record *rec;
	struct exec_key key;
	__u64 arg_start, arg_end, area, len;
	void *buffer;

	bump(&hook_calls, HOOK_EXEC);
	buffer = current_buffer(&execs);
	if (!buffer)
		return 0;

	__builtin_memset(&key, 0, sizeof(key));
	key.tgid = bpf_get_current_pid_tgid() >> 32;
	key.start_ns = BPF_CORE_READ(leader, start_boottime);

	rec = bpf_map_lookup_elem(buffer, &key);
	if (!rec) {
		/* An exec_record is too big for the stack; insert zeros, then fill in place. */
		static const struct exec_record zero;

		bpf_map_update_elem(buffer, &key, &zero, BPF_NOEXIST);
		rec = bpf_map_lookup_elem(buffer, &key);
		if (!rec) {
			bump(&drops, DROP_EXECS_FULL);
			return 0;
		}
		rec->first_ns = bpf_ktime_get_ns();
	}
	rec->execs++;
	rec->last_ns = bpf_ktime_get_ns();
	rec->cgroup_id = bpf_get_current_cgroup_id();
	bpf_core_read(&rec->comm, sizeof(rec->comm), &leader->comm);

	arg_start = BPF_CORE_READ(task, mm, arg_start);
	arg_end = BPF_CORE_READ(task, mm, arg_end);
	area = arg_end > arg_start ? arg_end - arg_start : 0;
	len = area > ARGV_LEN ? ARGV_LEN : area;
	if (bpf_probe_read_user(rec->argv, len, (const void *)arg_start))
		len = 0;
	rec->argv_len = len;
	rec->argv_area = area > 0xffffffff ? 0xffffffff : area;
	return 0;
}

/*
 * dmu_tx_commit(tx) ends every ZFS transaction. When it runs inside a
 * watched ZPL call (same thread, an open stash entry), it records tx_txg in
 * that call's entry; nothing is counted yet. The call's return credits the
 * txgs, and only if the call succeeded (close_call). A commit outside any
 * watched call, or in a call that then fails, is never counted.
 *
 * Neither is a commit to another dataset. A read() into an mmap'd file faults
 * its pages in, and each fault updates that file's mtime from inside the read.
 *
 * Raw ZFS layout, no BTF: struct dmu_tx begins with list_t tx_holds (24
 * bytes on Linux: size_t list_offset + struct list_head), then the
 * tx_objset, tx_dir and tx_pool pointers, so tx_txg is at byte 48 in
 * OpenZFS 2.3.0, 2.3.9 and 2.4.4 (include/sys/dmu_tx.h,
 * include/os/linux/spl/sys/list.h). Go checks every credited txg against the
 * pool's spa_sync txgs and turns the unit off if they disagree. zfsvfs_t
 * begins with the z_vfs, z_sb and z_parent pointers, so z_os is at byte 24 in
 * the same versions (include/os/linux/zfs/sys/zfs_vfsops_os.h).
 */
#define DMU_TX_OBJSET_OFFSET 24
#define ZFSVFS_OS_OFFSET 24

/* struct dmu_tx from tx_objset to tx_txg. */
struct tx_head {
	__u64 objset;
	__u64 dir;
	__u64 pool;
	__u64 txg;
};

/* Read at the commit: a rollback or receive gives a mounted dataset a new objset. */
static __always_inline __u64 call_objset(const struct zpl_call *call)
{
	const struct super_block *sb = (const struct super_block *)call->sb;
	const void *zfsvfs = BPF_CORE_READ(sb, s_fs_info);
	__u64 objset = 0;

	bpf_probe_read_kernel(&objset, sizeof(objset), zfsvfs + ZFSVFS_OS_OFFSET);
	return objset;
}

static __always_inline void remember_txg(struct zpl_call *call, __u64 txg)
{
	if (!call->txg_span)
		call->first_txg = txg;

	__u64 offset = txg - call->first_txg;

	if (txg < call->first_txg || offset >= CALL_TXG_WINDOW ||
	    call->txg_commits[offset] == (__u32)-1) {
		call->txg_overflow = 1;
		return;
	}

	call->txg_commits[offset]++;
	if (offset >= call->txg_span)
		call->txg_span = offset + 1;
}

SEC("kprobe/dmu_tx_commit")
int BPF_KPROBE(dmu_tx_commit, const void *tx)
{
	__u32 tid = current_tid();
	struct zpl_call *call;
	struct tx_head head;
	__u32 generation = writer_generation();

	if (!generation)
		return 0;
	bump(&hook_calls, HOOK_TX_COMMIT);
	call = bpf_map_lookup_elem(&zpl_calls, &tid);
	if (!call || call->writer_generation != generation)
		return 0;
	if (bpf_probe_read_kernel(&head, sizeof(head), tx + DMU_TX_OBJSET_OFFSET))
		return 0;
	if (head.objset != call_objset(call)) {
		call->foreign_tx = 1;
		return 0;
	}

	remember_txg(call, head.txg);
	return 0;
}

/*
 * Closes this thread's stash entry at the return of the call that opened it:
 * a successful call credits its bytes (bytes unit) and the txgs it committed
 * into (txg_writers unit). The entry is deleted either way, so nothing it
 * holds can reach a later call.
 */
static __always_inline int close_call(enum hook entry_hook, enum hook return_hook, bool ok, __u64 nbytes)
{
	union {
		struct txg_writer_key writer;
		struct activity_key activity;
	} key;
	struct zpl_call *open, call;
	__u32 tid = current_tid(), dataset_id;
	void *buffer;
	__u32 generation = writer_generation();

	if (!generation && !count_bytes)
		return 0;
	bump(&hook_calls, return_hook);
	open = bpf_map_lookup_elem(&zpl_calls, &tid);
	if (!open || open->hook != entry_hook)
		return 0;
	dataset_id = open->dataset_id;
	call.txg_span = 0;
	if (ok && generation && open->writer_generation == generation) {
		/*
		 * A successful change commits to its own dataset, so finding only other
		 * datasets' commits means the objset offsets are wrong on this ZFS.
		 */
		if (open->txg_span)
			call = *open;
		else if (open->foreign_tx && entry_hook != HOOK_READ)
			bump(&drops, DROP_TX_DATASET_UNMATCHED);
	}
	bpf_map_delete_elem(&zpl_calls, &tid);
	if (!ok || !((count_bytes && nbytes) || call.txg_span))
		return 0;

	/* Both keys start with the same process, so they can share stack space. */
	__builtin_memset(&key, 0, sizeof(key));
	fill_process(&key.activity.proc);

	if (count_bytes && nbytes) {
		buffer = current_buffer(&bytes);
		if (buffer) {
			key.activity.dataset_id = dataset_id;
			key.activity.op = entry_hook == HOOK_READ ? OP_READ : OP_WRITE;
			add_events(buffer, &key.activity, 1, nbytes, DROP_BYTES_FULL);
		}
	}
	if (!call.txg_span)
		return 0;
	if (call.txg_overflow)
		bump(&drops, DROP_CALL_TXGS_FULL);
	buffer = current_buffer(&txg_writers);
	if (!buffer)
		return 0;
	key.writer.dataset_id = dataset_id;
	/* Keep the verifier's bound independent of the span read from the map. */
#pragma clang loop unroll(disable)
	for (__u32 i = 0; i < CALL_TXG_WINDOW && i < call.txg_span; i++) {
		__u32 commits = call.txg_commits[i];

		if (commits) {
			key.writer.txg = call.first_txg + i;
			add_events(buffer, &key.writer, commits, 0, DROP_TXG_WRITERS_FULL);
		}
	}
	return 0;
}

/*
 * Return probes. A kretprobe sees the return value but no arguments, so the
 * dataset comes from the stash entry the entry probe opened. read and write
 * return ssize_t: bytes transferred, or -errno. The metadata calls return
 * int 0 on success (zpl_mkdir on 6.15+ returns a dentry pointer, NULL on
 * success), so only the low 32 bits are read and 0 means success.
 */
SEC("kretprobe/zpl_iter_read")
int BPF_KRETPROBE(zpl_iter_read_return, long ret)
{
	return close_call(HOOK_READ, HOOK_READ_RETURN, ret > 0, ret > 0 ? ret : 0);
}

SEC("kretprobe/zpl_iter_write")
int BPF_KRETPROBE(zpl_iter_write_return, long ret)
{
	return close_call(HOOK_WRITE, HOOK_WRITE_RETURN, ret > 0, ret > 0 ? ret : 0);
}

#define METADATA_RETURN(name, entry_hook, return_hook)                \
	SEC("kretprobe/" #name)                                       \
	int BPF_KRETPROBE(name##_return, long ret)                    \
	{                                                             \
		return close_call(entry_hook, return_hook, (int)ret == 0, 0); \
	}

METADATA_RETURN(zpl_create, HOOK_CREATE, HOOK_CREATE_RETURN)
METADATA_RETURN(zpl_mkdir, HOOK_MKDIR, HOOK_MKDIR_RETURN)
METADATA_RETURN(zpl_unlink, HOOK_UNLINK, HOOK_UNLINK_RETURN)
METADATA_RETURN(zpl_rmdir, HOOK_RMDIR, HOOK_RMDIR_RETURN)
METADATA_RETURN(zpl_rename, HOOK_RENAME, HOOK_RENAME_RETURN)
METADATA_RETURN(zpl_setattr, HOOK_SETATTR, HOOK_SETATTR_RETURN)
METADATA_RETURN(zpl_link, HOOK_LINK, HOOK_LINK_RETURN)
METADATA_RETURN(zpl_symlink, HOOK_SYMLINK, HOOK_SYMLINK_RETURN)
METADATA_RETURN(zpl_xattr_user_set, HOOK_XATTR, HOOK_XATTR_RETURN)
METADATA_RETURN(zpl_fallocate, HOOK_FALLOCATE, HOOK_FALLOCATE_RETURN)
METADATA_RETURN(zpl_set_acl, HOOK_POSIX_ACL, HOOK_POSIX_ACL_RETURN)
METADATA_RETURN(zpl_xattr_nfs41acl_set, HOOK_NFS4_ACL, HOOK_NFS4_ACL_RETURN)
METADATA_RETURN(zpl_xattr_trusted_set, HOOK_TRUSTED_XATTR, HOOK_TRUSTED_XATTR_RETURN)

/* remap_file_range returns the bytes remapped (loff_t), or -errno. */
SEC("kretprobe/zpl_remap_file_range")
int BPF_KRETPROBE(zpl_remap_file_range_return, long ret)
{
	return close_call(HOOK_CLONE, HOOK_CLONE_RETURN, ret >= 0, 0);
}

/* copy_file_range returns the bytes copied, 0 at EOF, or -errno. After a fallback the entry is already gone. */
SEC("kretprobe/zpl_copy_file_range")
int BPF_KRETPROBE(zpl_copy_file_range_return, long ret)
{
	return close_call(HOOK_COPY_RANGE, HOOK_COPY_RANGE_RETURN, ret > 0, 0);
}
