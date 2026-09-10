// Package samplers reads the baked-in live-validation scripts (#271). Running
// one is internal/hostcmd's job — os/exec is confined there. See the
// internal/samplers row in src/probe/CLAUDE.md.
package samplers

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Pending samplers answer an open question and are deleted once it is answered;
// kept ones earned a second life (a TrueNAS upgrade, a new drive model) and are
// re-run on demand. Both ship; only Pending is a queue.
const (
	Pending = "pending"
	Kept    = "kept"
)

// idPattern is what a request may name. Kept deliberately narrow: the id is the
// only request-supplied value that reaches the filesystem, and hostcmd composes
// the path from it rather than accepting one.
var idPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// ValidID reports whether id is a syntactically acceptable sampler id. Being in
// the registry is the real check; this is the cheap one that runs first.
func ValidID(id string) bool { return idPattern.MatchString(id) }

// Sampler is one script and the question it exists to answer.
type Sampler struct {
	ID    string `json:"id"`
	Group string `json:"group"` // Pending or Kept
	Title string `json:"title"`
	// Required: a sampler naming no open issue is one nobody is waiting on.
	Issue int `json:"issue"`
	// `smartctl -x` and friends spin an idle disk up — in a disk-sleep monitor
	// that is the thing under study, so the page confirms before running one.
	WakesDrives bool   `json:"wakes_drives"`
	Why         string `json:"why"`
}

// header keys, as written in the script's leading comment block.
const (
	keyTitle = "SAMPLER"
	keyIssue = "ISSUE"
	keyWakes = "WAKES-DRIVES"
	keyWhy   = "WHY"
)

// Discover reads root/pending and root/kept. A malformed script is an error,
// never a silent omission — a sampler lost to a header typo looks exactly like
// one nobody wrote.
func Discover(root string) ([]Sampler, error) {
	var found []Sampler
	for _, group := range []string{Pending, Kept} {
		entries, err := os.ReadDir(filepath.Join(root, group))
		if err != nil {
			if os.IsNotExist(err) {
				continue // a group with no samplers is ordinary
			}
			return nil, fmt.Errorf("reading %s samplers: %w", group, err)
		}
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sh") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".sh")
			if !ValidID(id) {
				return nil, fmt.Errorf("sampler %s/%s: id must match %s", group, entry.Name(), idPattern)
			}
			sampler, err := parse(filepath.Join(root, group, entry.Name()))
			if err != nil {
				return nil, err
			}
			sampler.ID, sampler.Group = id, group
			found = append(found, sampler)
		}
	}
	sort.Slice(found, func(i, j int) bool {
		if found[i].Group != found[j].Group {
			return found[i].Group < found[j].Group
		}
		return found[i].ID < found[j].ID
	})
	return found, nil
}

var headerLine = regexp.MustCompile(`^#\s*([A-Z-]+):\s*(.*)$`)

func parse(path string) (Sampler, error) {
	file, err := os.Open(path)
	if err != nil {
		return Sampler{}, fmt.Errorf("opening %s: %w", path, err)
	}
	defer file.Close() //nolint:errcheck

	var s Sampler
	var sawIssue, sawWakes bool
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		// The header is the leading comment block; the first line of real script
		// ends it, so a `# ISSUE:` in the body cannot redefine anything.
		if line != "" && !strings.HasPrefix(line, "#") {
			break
		}
		m := headerLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		value := strings.TrimSpace(m[2])
		switch m[1] {
		case keyTitle:
			s.Title = value
		case keyIssue:
			n, convErr := strconv.Atoi(value)
			if convErr != nil || n <= 0 {
				return Sampler{}, fmt.Errorf("%s: %s must be a positive issue number, got %q", path, keyIssue, value)
			}
			s.Issue, sawIssue = n, true
		case keyWakes:
			switch strings.ToLower(value) {
			case "yes":
				s.WakesDrives, sawWakes = true, true
			case "no":
				s.WakesDrives, sawWakes = false, true
			default:
				return Sampler{}, fmt.Errorf("%s: %s must be yes or no, got %q", path, keyWakes, value)
			}
		case keyWhy:
			s.Why = value
		}
	}
	if err := scanner.Err(); err != nil {
		return Sampler{}, fmt.Errorf("reading %s: %w", path, err)
	}
	switch {
	case s.Title == "":
		return Sampler{}, fmt.Errorf("%s: missing %s: header", path, keyTitle)
	case !sawIssue:
		return Sampler{}, fmt.Errorf("%s: missing %s: header", path, keyIssue)
	case !sawWakes:
		// No default. Whether a script spins a sleeping disk up is the one thing
		// an author must state out loud, and "unset" would quietly render as the
		// safe answer on a page whose whole job is to warn.
		return Sampler{}, fmt.Errorf("%s: missing %s: header", path, keyWakes)
	}
	return s, nil
}
