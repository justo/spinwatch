package platform

import (
	"context"
	"errors"
	"strings"
	"unicode"
)

// TagPrefix leads the comment or description of every entry SpinWatch creates:
// core's REMEDY_TAG_PREFIX and the tag internal/remedies writes.
const TagPrefix = "SpinWatch:"

// ErrBadPrefix rejects a tag prefix the query filter should never carry.
var ErrBadPrefix = errors.New(`tag prefix must start with "` + TagPrefix + `" and be at most 64 printable characters`)

const maxTagPrefix = 64

// InitScript is one Init/Shutdown script, decoded from the shape captured on
// 25.10.7 and 27.0.0-RC.1 (testdata/midclt/remedy-initshutdownscript-*.json).
// `comment` is where SpinWatch's tag lives.
type InitScript struct {
	ID      int    `json:"id"`
	Type    string `json:"type"`
	Command string `json:"command"`
	Script  string `json:"script"`
	When    string `json:"when"`
	Enabled bool   `json:"enabled"`
	Timeout int    `json:"timeout"`
	Comment string `json:"comment"`
}

// CronJob is one cron job (testdata/midclt/remedy-cronjob-*.json). Middleware's
// `stdout`/`stderr` true means the output is hidden, so they are renamed here.
type CronJob struct {
	ID           int    `json:"id"`
	Command      string `json:"command"`
	Description  string `json:"description"`
	User         string `json:"user"`
	Enabled      bool   `json:"enabled"`
	StdoutHidden bool   `json:"stdout_hidden"`
	StderrHidden bool   `json:"stderr_hidden"`
	Schedule     Cron   `json:"schedule"`
}

type cronJobWire struct {
	ID          int    `json:"id"`
	Command     string `json:"command"`
	Description string `json:"description"`
	User        string `json:"user"`
	Enabled     bool   `json:"enabled"`
	Stdout      bool   `json:"stdout"`
	Stderr      bool   `json:"stderr"`
	Schedule    Cron   `json:"schedule"`
}

// TaggedEntries is what core turns into a remedy's status (#427). A nil list is
// "could not read" (the method is missing or the key was refused), never "none".
type TaggedEntries struct {
	Version     string       `json:"version,omitempty"`
	InitScripts []InitScript `json:"init_scripts"`
	CronJobs    []CronJob    `json:"cron_jobs"`
}

// The caller chooses the rest, never the lead: any other prefix would return
// someone else's cron command (#498).
func validPrefix(prefix string) bool {
	if !strings.HasPrefix(prefix, TagPrefix) || len(prefix) > maxTagPrefix {
		return false
	}
	return strings.IndexFunc(prefix, func(r rune) bool { return !unicode.IsPrint(r) }) == -1
}

// TaggedEntries reads the init scripts and cron jobs whose tag field starts with
// prefix, server-side filtered, so no other entry's command ever reaches the probe.
func (s *Supervisor) TaggedEntries(ctx context.Context, prefix string) (TaggedEntries, error) {
	if !validPrefix(prefix) {
		return TaggedEntries{}, ErrBadPrefix
	}
	var out TaggedEntries

	// `version` is the bare release, `25.10.7` or `27.0.0`, `27.0.0-RC.1` on the RC (testdata/midclt/system-info-*).
	var info struct {
		Version string `json:"version"`
	}
	if err := s.Call(ctx, "system.info", &info); err != nil {
		if fatalTransport(err) {
			return TaggedEntries{}, err
		}
	} else {
		out.Version = strings.TrimSpace(info.Version)
	}

	var scripts []InitScript
	ok, err := s.readTagged(ctx, "initshutdownscript.query", "comment", prefix, &scripts)
	if err != nil {
		return TaggedEntries{}, err
	}
	if ok {
		out.InitScripts = nonNil(scripts)
	}

	var jobs []cronJobWire
	ok, err = s.readTagged(ctx, "cronjob.query", "description", prefix, &jobs)
	if err != nil {
		return TaggedEntries{}, err
	}
	if ok {
		out.CronJobs = make([]CronJob, 0, len(jobs))
		for _, j := range jobs {
			out.CronJobs = append(out.CronJobs, CronJob{
				ID: j.ID, Command: j.Command, Description: j.Description, User: j.User, Enabled: j.Enabled,
				StdoutHidden: j.Stdout, StderrHidden: j.Stderr, Schedule: j.Schedule,
			})
		}
	}
	return out, nil
}

// readTagged reports false, without an error, for anything that means "this key
// cannot read it here": a method the server lacks, a refused role, a bad answer.
// Only a dead transport is an error, since then nothing could be read at all.
func (s *Supervisor) readTagged(ctx context.Context, method, field, prefix string, out any) (bool, error) {
	if s.Capability(method) == CapUnavailable {
		return false, nil
	}
	filter := [][]any{{field, "^", prefix}}
	if err := s.Call(ctx, method, out, filter); err != nil {
		if fatalTransport(err) {
			return false, err
		}
		s.log.Debug("platform: tagged entries not read", "method", method, "err", err)
		return false, nil
	}
	return true, nil
}

func nonNil[T any](v []T) []T {
	if v == nil {
		return []T{}
	}
	return v
}
