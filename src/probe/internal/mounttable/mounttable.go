// Package mounttable reads a /proc/<pid>/mountinfo file. The probe reads PID
// 1's to learn which datasets the host has mounted, and its own to learn which
// of those reach the container; see the `internal/mounttable/` row in
// src/probe/AGENTS.md.
package mounttable

import (
	"bufio"
	"io"
	"os"
	"strconv"
	"strings"
)

// Mount is one mountinfo line, with its path fields unescaped.
type Mount struct {
	ID         int
	Parent     int
	Device     string // major:minor of the mounted superblock
	Root       string // the directory of the filesystem mounted here; "/" for all of it
	Mountpoint string
	FSType     string
	Source     string
}

// Read parses the mountinfo file at path.
func Read(path string) ([]Mount, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return Parse(f)
}

// Parse skips lines it cannot read rather than failing the whole table.
func Parse(r io.Reader) ([]Mount, error) {
	var mounts []Mount
	lines := bufio.NewScanner(r)
	lines.Buffer(make([]byte, 64*1024), 1024*1024)
	for lines.Scan() {
		if mount, ok := parseLine(lines.Text()); ok {
			mounts = append(mounts, mount)
		}
	}
	return mounts, lines.Err()
}

// parseLine reads the fields the probe needs from a line such as
//
//	36 25 0:32 / /mnt/tank rw,relatime shared:1 - zfs tank rw,xattr,posixacl
//
// " - " is the only unescaped space-dash-space: the kernel escapes spaces in
// paths, and the optional fields before it never contain one.
func parseLine(line string) (Mount, bool) {
	head, tail, found := strings.Cut(line, " - ")
	if !found {
		return Mount{}, false
	}
	fields, after := strings.Fields(head), strings.Fields(tail)
	if len(fields) < 5 || len(after) < 2 {
		return Mount{}, false
	}
	id, idErr := strconv.Atoi(fields[0])
	parent, parentErr := strconv.Atoi(fields[1])
	if idErr != nil || parentErr != nil {
		return Mount{}, false
	}
	return Mount{
		ID:         id,
		Parent:     parent,
		Device:     fields[2],
		Root:       unescape(fields[3]),
		Mountpoint: unescape(fields[4]),
		FSType:     after[0],
		Source:     unescape(after[1]),
	}, true
}

// Visible returns mountpoint → source for the fsType mounts a path lookup
// reaches: nothing is stacked on the mount or on any mount above it, since a
// mount under a covered parent is as unreachable as the parent.
func Visible(mounts []Mount, fsType string) map[string]string {
	table := make(map[string]string)
	for mountpoint, m := range VisibleMounts(mounts, fsType) {
		table[mountpoint] = m.Source
	}
	return table
}

// VisibleMounts retains the root and identity of each reachable mount.
// An empty fsType includes every filesystem type.
func VisibleMounts(mounts []Mount, fsType string) map[string]Mount {
	type place struct {
		parent     int
		mountpoint string
	}
	covered := make(map[place]bool, len(mounts))
	byID := make(map[int]Mount, len(mounts))
	for _, m := range mounts {
		if m.Parent != m.ID {
			covered[place{m.Parent, m.Mountpoint}] = true
		}
		byID[m.ID] = m
	}
	// attached: the dentry m sits on is reachable. A mount stacked on its
	// parent's root covers that parent, so only the parent's own attachment counts.
	attachedByID := make(map[int]bool, len(mounts))
	var attached func(m Mount, depth int) bool
	attached = func(m Mount, depth int) bool {
		if ok, found := attachedByID[m.ID]; found {
			return ok
		}
		ok := true
		if parent, found := byID[m.Parent]; found && m.Parent != m.ID && depth < len(mounts) {
			ok = attached(parent, depth+1)
			if parent.Mountpoint != m.Mountpoint {
				ok = ok && !covered[place{parent.ID, parent.Mountpoint}]
			}
		}
		attachedByID[m.ID] = ok
		return ok
	}
	table := make(map[string]Mount)
	for _, m := range mounts {
		if (fsType == "" || m.FSType == fsType) && !covered[place{m.ID, m.Mountpoint}] && attached(m, 0) {
			table[m.Mountpoint] = m
		}
	}
	return table
}

// unescape undoes the kernel's octal escaping of space, tab, newline and
// backslash, so a dataset mounted at "/mnt/tank/my files" compares equal.
func unescape(field string) string {
	if !strings.Contains(field, `\`) {
		return field
	}
	var out strings.Builder
	for i := 0; i < len(field); i++ {
		if field[i] == '\\' && i+3 < len(field) {
			if code, err := strconv.ParseUint(field[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(code))
				i += 3
				continue
			}
		}
		out.WriteByte(field[i])
	}
	return out.String()
}
