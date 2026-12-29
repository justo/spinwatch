package remedies

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"unicode"
	"unicode/utf8"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

// DiskValues are the only fields of disk.update SpinWatch may send. A nil field
// is left alone. Both enums are the same from TrueNAS 24.10 to 27.
type DiskValues struct {
	Description  *string `json:"description,omitempty"`
	HDDStandby   *string `json:"hdd_standby,omitempty"`
	AdvPowerMgmt *string `json:"adv_power_mgmt,omitempty"`
}

var (
	hddStandbyValues   = []string{"ALWAYS ON", "5", "10", "20", "30", "60", "120", "180", "240", "300", "330"}
	advPowerMgmtValues = []string{"DISABLED", "1", "64", "127", "128", "192", "254"}
)

const (
	maxDiskChanges     = 256
	maxDiskDescription = 120 // the width of middleware's column
)

// DiskChange is one drive's edit. Expected is what the operator was looking at,
// so an edit made in TrueNAS meanwhile is refused rather than overwritten.
type DiskChange struct {
	Identifier string     `json:"identifier"`
	Expected   DiskValues `json:"expected"`
	Set        DiskValues `json:"set"`
}

type DisksRequest struct {
	Credential Credential   `json:"credential"`
	Changes    []DiskChange `json:"changes"`
}

const CodeConflict Code = "conflict"

type DiskOutcome struct {
	Identifier string `json:"identifier"`
	Code       Code   `json:"code"`
	Message    string `json:"message"`
}

// DisksResult lists an outcome per requested drive once the session is open.
type DisksResult struct {
	OK      bool          `json:"ok"`
	Code    Code          `json:"code"`
	Message string        `json:"message"`
	Disks   []DiskOutcome `json:"disks"`
}

const diskWriteRole = "DISK_WRITE"

func disksFailed(code Code, msg string) DisksResult {
	return DisksResult{Code: code, Message: msg, Disks: []DiskOutcome{}}
}

// UpdateDisks saves drive settings in TrueNAS. Success means saved: middleware
// discards hdparm's result, so nothing here says the drive took it (#226).
func (r *Runner) UpdateDisks(ctx context.Context, req DisksRequest) DisksResult {
	if !r.mu.TryLock() {
		return disksFailed(CodeBusy, "another change to TrueNAS is running")
	}
	defer r.mu.Unlock()
	if err := validateDiskChanges(req.Changes); err != nil {
		return disksFailed(CodeInvalid, err.Error())
	}
	s, closeFn, failed := r.session(ctx, req.Credential, diskWriteRole, newResult())
	if failed != nil {
		return disksFailed(failed.Code, failed.Message)
	}
	defer closeFn()

	res := DisksResult{Disks: make([]DiskOutcome, 0, len(req.Changes))}
	saved := 0
	for _, c := range req.Changes {
		out := s.updateDisk(ctx, c)
		if out.Code == CodeOK {
			saved++
		}
		// The identifier holds the serial, so it stays out of the log.
		r.log.Info("disk settings", "code", out.Code, "fields", c.Set.names())
		res.Disks = append(res.Disks, out)
	}
	switch saved {
	case len(req.Changes):
		res.OK, res.Code, res.Message = true, CodeOK, "saved"
	case 0:
		res.Code, res.Message = CodeFailed, "nothing was saved"
	default:
		res.Code, res.Message = CodePartial, fmt.Sprintf("%d of %d drives were saved", saved, len(req.Changes))
	}
	return res
}

func (s session) updateDisk(ctx context.Context, c DiskChange) DiskOutcome {
	outcome := func(code Code, msg string) DiskOutcome { return DiskOutcome{c.Identifier, code, msg} }
	now, err := s.disk(ctx, c.Identifier)
	switch {
	case err != nil:
		return outcome(CodeFailed, "could not read the drive's settings: "+err.Error())
	case now == nil:
		return outcome(CodeFailed, "TrueNAS no longer lists this drive")
	case !c.Expected.heldBy(*now):
		return outcome(CodeConflict, "changed in TrueNAS since this page read it")
	}
	err = s.call(ctx, "disk.update", nil, c.Identifier, c.Set.params())
	if err == nil {
		return outcome(CodeOK, "saved")
	}
	// The reply can be lost after the save, so ask rather than report a false failure.
	lookup, cancel := context.WithTimeout(context.WithoutCancel(ctx), lostReplyLookup)
	defer cancel()
	if now, readErr := s.disk(lookup, c.Identifier); readErr == nil && now != nil && c.Set.heldBy(*now) {
		return outcome(CodeOK, "saved")
	}
	return outcome(CodeFailed, err.Error())
}

func (s session) disk(ctx context.Context, identifier string) (*platform.Disk, error) {
	var disks []platform.Disk
	if err := s.call(ctx, "disk.query", &disks, []any{[]any{"identifier", "=", identifier}}); err != nil {
		return nil, err
	}
	i := slices.IndexFunc(disks, func(d platform.Disk) bool { return d.Identifier == identifier })
	if i < 0 {
		return nil, nil
	}
	return &disks[i], nil
}

func (v DiskValues) heldBy(d platform.Disk) bool {
	same := func(want *string, have string) bool { return want == nil || *want == have }
	return same(v.Description, d.Description) && same(v.HDDStandby, d.HDDStandby) &&
		same(v.AdvPowerMgmt, string(d.AdvPowerMgmt))
}

func (v DiskValues) params() map[string]any {
	out := map[string]any{}
	if v.Description != nil {
		out["description"] = *v.Description
	}
	if v.HDDStandby != nil {
		out["hddstandby"] = *v.HDDStandby
	}
	if v.AdvPowerMgmt != nil {
		out["advpowermgmt"] = *v.AdvPowerMgmt
	}
	return out
}

func (v DiskValues) names() []string {
	var names []string
	for name := range v.params() {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func validateDiskChanges(changes []DiskChange) error {
	if len(changes) == 0 || len(changes) > maxDiskChanges {
		return fmt.Errorf("between 1 and %d drives can be changed at once", maxDiskChanges)
	}
	seen := map[string]bool{}
	for _, c := range changes {
		if c.Identifier == "" || seen[c.Identifier] {
			return fmt.Errorf("each drive must be named once")
		}
		seen[c.Identifier] = true
		if len(c.Set.params()) == 0 {
			return fmt.Errorf("a drive has nothing to change")
		}
		if !slices.Equal(c.Set.names(), c.Expected.names()) {
			return fmt.Errorf("every change needs the value it replaces")
		}
		if d := c.Set.Description; d != nil {
			if utf8.RuneCountInString(*d) > maxDiskDescription {
				return fmt.Errorf("a description can be at most %d characters", maxDiskDescription)
			}
			for _, r := range *d {
				if !unicode.IsPrint(r) {
					return fmt.Errorf("a description must be one line of printable text")
				}
			}
		}
		if v := c.Set.HDDStandby; v != nil && !slices.Contains(hddStandbyValues, *v) {
			return fmt.Errorf("HDD Standby cannot be %s", strconv.Quote(*v))
		}
		if v := c.Set.AdvPowerMgmt; v != nil && !slices.Contains(advPowerMgmtValues, *v) {
			return fmt.Errorf("APM cannot be %s", strconv.Quote(*v))
		}
	}
	return nil
}
