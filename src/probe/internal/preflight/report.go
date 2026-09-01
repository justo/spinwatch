package preflight

// Check statuses. A fail means the probe cannot do its core job and boots into
// diagnostic mode; a warn degrades one feature but keeps monitoring working.
const (
	StatusOK   = "ok"
	StatusWarn = "warn"
	StatusFail = "fail"
)

// Check is one verified dependency. This shape is serialised onto
// GET /diagnostics and rendered directly by the frontend, so Detail must read
// as an operator-facing sentence with a remediation, not as a Go error string.
type Check struct {
	Name     string `json:"name"`
	Required string `json:"required"`
	Found    string `json:"found"`
	Status   string `json:"status"`
	Detail   string `json:"detail"`
}

// Report is the full preflight result.
//
// OK is false if any check failed, and is deliberately not a liveness signal:
// the probe stays up and serving when OK is false — that is the whole point of
// diagnostic mode — so /health's top-level "ok" must not be derived from it.
type Report struct {
	OK     bool    `json:"ok"`
	Checks []Check `json:"checks"`
}

func (r Report) Failures() []string {
	var names []string
	for _, check := range r.Checks {
		if check.Status == StatusFail {
			names = append(names, check.Name)
		}
	}
	return names
}

// HasWarnings is surfaced alongside OK on /health so the web service knows a
// warn-only report is worth fetching in full. Without it a degraded report
// looks identical to a clean one on the unauthenticated endpoint, and the
// operator never learns that (say) journalctl is missing and wake attribution
// is blind.
func (r Report) HasWarnings() bool {
	for _, check := range r.Checks {
		if check.Status == StatusWarn {
			return true
		}
	}
	return false
}

// Add appends a check and re-derives OK, for results only knowable after Run
// (see NoMonitoredDevicesCheck).
func (r *Report) Add(check Check) {
	r.Checks = append(r.Checks, check)
	if check.Status == StatusFail {
		r.OK = false
	}
}

func failOrWarn(critical bool) string {
	if critical {
		return StatusFail
	}
	return StatusWarn
}
