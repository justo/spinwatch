// Package ebpf loads SpinWatch's kernel sensors and drains them; see README.md.
package ebpf

// Regenerate with `task probe:bpf-generate` (clang in a pinned container); the outputs are committed.
//go:generate go run github.com/cilium/ebpf/cmd/bpf2go@v0.22.0 -target amd64 -type process -type counts -type activity_key -type disk_read_key -type txg_key -type txg_writer_key -type exec_key -type exec_record -type zpl_call -type hook -type op -type drop spinwatch bpf/spinwatch.bpf.c -- -O2 -g -Wall -Werror -mcpu=v3
