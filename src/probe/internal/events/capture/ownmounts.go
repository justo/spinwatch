package capture

import (
	"bufio"
	"bytes"
	"os"
	"strconv"
	"strings"
)

// OwnZFSMounts is the container's own mountpoint → dataset table, the half of
// poolAccess the host's `zfs mount -j` cannot supply.
func OwnZFSMounts() (map[string]string, error) {
	return readOwnMounts("/proc/self/mountinfo", defaultWatchedFSType)
}

func readOwnMounts(path, fsType string) (map[string]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	mounts := map[string]string{}
	lines := bufio.NewScanner(f)
	lines.Buffer(make([]byte, 32*1024), 32*1024)
	for lines.Scan() {
		line := lines.Bytes()
		if !isFSType(line, fsType) {
			continue
		}
		mountpoint, source, ok := mountpointAndSource(string(line))
		if ok {
			mounts[mountpoint] = source
		}
	}
	return mounts, lines.Err()
}

// mountpointAndSource reads the fifth field and the one after the fs type:
//
//	36 25 0:32 / /mnt/tank rw,relatime shared:1 - zfs tank rw,xattr,posixacl
func mountpointAndSource(line string) (mountpoint, source string, ok bool) {
	head, tail, found := strings.Cut(line, " - ")
	if !found {
		return "", "", false
	}
	fields, after := strings.Fields(head), strings.Fields(tail)
	if len(fields) < 5 || len(after) < 2 {
		return "", "", false
	}
	return unescapeMountinfo(fields[4]), unescapeMountinfo(after[1]), true
}

// unescapeMountinfo undoes the kernel's octal escaping of space, tab, newline
// and backslash, so a dataset mounted at "/mnt/tank/my files" compares equal.
func unescapeMountinfo(field string) string {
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

// isFSType reports whether a mountinfo line mounts fsType — the first field
// after " - ", the only unescaped space in the format.
func isFSType(line []byte, fsType string) bool {
	separator := bytes.Index(line, []byte(" - "))
	if separator < 0 {
		return false
	}
	rest := line[separator+len(" - "):]
	if !bytes.HasPrefix(rest, []byte(fsType)) {
		return false
	}
	return len(rest) == len(fsType) || rest[len(fsType)] == ' '
}
