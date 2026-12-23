// Package remedies makes the TrueNAS changes a managed remedy needs (#430), with
// a write key core lends for one action. See the internal/remedies row in
// src/probe/AGENTS.md.
package remedies

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

const (
	tagPrefix      = platform.TagPrefix
	maxComment     = 255
	maxCommand     = 1024
	maxEntries     = 8
	maxInitTimeout = 600
)

var remedyID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// InitScript is the part of an Init/Shutdown script a plan sets; the rest is
// middleware's default (type COMMAND, enabled).
type InitScript struct {
	Command string `json:"command"`
	When    string `json:"when"`
	Timeout int    `json:"timeout"`
	Comment string `json:"comment"`
}

// CronJob is the part of a cron job a plan sets. Output is always hidden and the
// job always enabled, so neither is a field the plan could get wrong.
type CronJob struct {
	Command     string        `json:"command"`
	Description string        `json:"description"`
	User        string        `json:"user"`
	Schedule    platform.Cron `json:"schedule"`
}

// Plan is what core rendered and the operator confirmed. Field order is the
// fingerprint's canonical form: core builds the same JSON (testdata/fingerprint.json).
type Plan struct {
	Remedy      string       `json:"remedy"`
	InitScripts []InitScript `json:"init_scripts"`
	CronJobs    []CronJob    `json:"cron_jobs"`
	// Indexes into CronJobs run once after apply, so the fix holds without waiting an hour.
	RunAfterApply []int `json:"run_after_apply"`
}

func (p Plan) Tag() string { return tagPrefix + p.Remedy }

// HasTag is core's taggedRemedy (remedies/tag.ts): the tag, then a space or nothing.
func HasTag(field, tag string) bool { return field == tag || strings.HasPrefix(field, tag+" ") }

// Fingerprint is sha256 over the canonical JSON: no HTML escaping, no
// whitespace, and Validate keeps every string printable ASCII so both sides
// encode it byte for byte alike.
func (p Plan) Fingerprint() (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(p.normalised()); err != nil {
		return "", err
	}
	sum := sha256.Sum256(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func (p Plan) normalised() Plan {
	if p.InitScripts == nil {
		p.InitScripts = []InitScript{}
	}
	if p.CronJobs == nil {
		p.CronJobs = []CronJob{}
	}
	if p.RunAfterApply == nil {
		p.RunAfterApply = []int{}
	}
	for i := range p.CronJobs {
		p.CronJobs[i].Schedule.Begin, p.CronJobs[i].Schedule.End = "", ""
	}
	return p
}

var ErrInvalidPlan = errors.New("invalid plan")

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidPlan, fmt.Sprintf(format, args...))
}

func printable(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

// Validate is the probe's own check, whatever core sent: every entry is tagged
// as this remedy's, and nothing could smuggle a second line into a crontab.
func (p Plan) Validate() error {
	if !remedyID.MatchString(p.Remedy) {
		return invalid("remedy id %q", p.Remedy)
	}
	n := len(p.InitScripts) + len(p.CronJobs)
	if n == 0 || n > maxEntries {
		return invalid("%d entries", n)
	}
	tag := p.Tag()
	for i, e := range p.InitScripts {
		switch {
		case !HasTag(e.Comment, tag) || len(e.Comment) > maxComment:
			return invalid("init script %d is not tagged %s", i, tag)
		case !slices.Contains([]string{"PREINIT", "POSTINIT", "SHUTDOWN"}, e.When):
			return invalid("init script %d: when %q", i, e.When)
		case e.Timeout < 0 || e.Timeout > maxInitTimeout:
			return invalid("init script %d: timeout %d", i, e.Timeout)
		case e.Command == "" || len(e.Command) > maxCommand || !printable(e.Command) || !printable(e.Comment):
			return invalid("init script %d: command", i)
		}
	}
	for i, e := range p.CronJobs {
		sch := e.Schedule
		fields := []string{sch.Minute, sch.Hour, sch.Dom, sch.Month, sch.Dow}
		switch {
		case !HasTag(e.Description, tag):
			return invalid("cron job %d is not tagged %s", i, tag)
		case e.User != "root":
			return invalid("cron job %d: user %q", i, e.User)
		case e.Command == "" || len(e.Command) > maxCommand || !printable(e.Command) || !printable(e.Description):
			return invalid("cron job %d: command", i)
		case slices.ContainsFunc(fields, func(f string) bool { return f == "" || !printable(f) || strings.Contains(f, " ") }):
			return invalid("cron job %d: schedule", i)
		}
	}
	var scheduled [maxEntries]bool
	for _, i := range p.RunAfterApply {
		if i < 0 || i >= len(p.CronJobs) {
			return invalid("run_after_apply index %d", i)
		}
		if scheduled[i] {
			return invalid("repeated run_after_apply index %d", i)
		}
		scheduled[i] = true
	}
	return nil
}
