/* SPDX-License-Identifier: GPL-2.0 */
/*
 * The few kernel types and constants spinwatch.bpf.c needs, in place of a
 * multi-megabyte generated vmlinux.h.
 *
 * Struct declarations list only the fields we read. They carry
 * preserve_access_index, so clang records every field access as a CO-RE
 * relocation and the loader rewrites the offset from the running kernel's BTF
 * (/sys/kernel/btf/vmlinux). Declared order and offsets here mean nothing:
 * file.f_inode is at byte 40 on 6.12 and 32 on 6.18, and both work.
 *
 * Constants are stable kernel ABI (UAPI enum values, a PF_ flag) and are
 * copied verbatim.
 */
#ifndef SPINWATCH_KERNEL_H
#define SPINWATCH_KERNEL_H

/*
 * libbpf's bpf_tracing.h names struct pt_regs fields the kernel way (di, si)
 * only when it sees this macro; otherwise it uses the userspace names (rdi).
 * This header plays vmlinux.h's part, so say so.
 */
#define __VMLINUX_H__

typedef unsigned char __u8;
typedef unsigned short __u16;
typedef unsigned int __u32;
typedef unsigned long long __u64;
typedef signed char __s8;
typedef short __s16;
typedef int __s32;
typedef long long __s64;
typedef __u16 __be16;
typedef __u32 __be32;
typedef __u32 __wsum;
typedef __u64 size_t;
typedef _Bool bool;
#define true 1
#define false 0

/* include/uapi/linux/bpf.h */
enum bpf_map_type {
	BPF_MAP_TYPE_HASH = 1,
	BPF_MAP_TYPE_ARRAY = 2,
	BPF_MAP_TYPE_PERCPU_HASH = 5,
	BPF_MAP_TYPE_PERCPU_ARRAY = 6,
	BPF_MAP_TYPE_LRU_HASH = 9,
	BPF_MAP_TYPE_ARRAY_OF_MAPS = 12,
};

enum {
	BPF_ANY = 0,
	BPF_NOEXIST = 1,
};

enum {
	BPF_F_NO_PREALLOC = (1U << 0),
	BPF_F_RDONLY_PROG = (1U << 7),
};

/* include/linux/sched.h: set in task_struct.flags for kernel threads. */
#define PF_KTHREAD 0x00200000

/* x86-64 kprobe context. bpf_tracing.h's PT_REGS_PARMn reads di, si, dx, cx, r8. */
struct pt_regs {
	unsigned long di;
	unsigned long si;
	unsigned long dx;
	unsigned long cx;
	unsigned long r8;
	unsigned long ax;
	unsigned long bp;
	unsigned long sp;
	unsigned long ip;
} __attribute__((preserve_access_index));

struct super_block {
	__u32 s_dev; /* dev_t: (major << 20) | minor, an anonymous device per ZFS dataset */
	void *s_fs_info; /* the dataset's zfsvfs_t */
} __attribute__((preserve_access_index));

struct inode {
	struct super_block *i_sb;
} __attribute__((preserve_access_index));

struct dentry {
	struct super_block *d_sb;
} __attribute__((preserve_access_index));

struct file {
	struct inode *f_inode;
} __attribute__((preserve_access_index));

struct kiocb {
	struct file *ki_filp;
} __attribute__((preserve_access_index));

struct vm_area_struct {
	struct file *vm_file;
} __attribute__((preserve_access_index));

/* vma sits inside an anonymous const struct in the kernel; CO-RE finds it by name. */
struct vm_fault {
	struct vm_area_struct *vma;
} __attribute__((preserve_access_index));

/* The argument area sits inside an anonymous struct in the kernel; CO-RE finds it by name. */
struct mm_struct {
	unsigned long arg_start;
	unsigned long arg_end;
} __attribute__((preserve_access_index));

struct task_struct {
	unsigned int flags;
	struct mm_struct *mm;
	struct task_struct *group_leader;
	__u64 start_boottime; /* ns since boot, suspend included: what /proc/<pid>/stat reports */
	char comm[16];
} __attribute__((preserve_access_index));

#endif /* SPINWATCH_KERNEL_H */
