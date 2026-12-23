package secretmask

import (
	"bytes"
	"strings"
)

// ProcessArgs masks a NUL-separated argument list after the caller drops any partial argument.
func ProcessArgs(raw []byte) []string {
	var args []string
	for arg := range bytes.SplitSeq(raw, []byte{0}) {
		if len(arg) > 0 {
			args = append(args, string(arg))
		}
	}
	masked := Argv(args)
	// A process title can contain a whole command in argv[0], with a flag's value in the next slot.
	if len(masked) > 0 && strings.ContainsAny(masked[0], " \t\n") {
		return []string{maskCommand(masked[0], masked[1:])}
	}
	return masked
}
