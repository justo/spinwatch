package hostsim_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
	"github.com/justo/spinwatch/src/probe/internal/server"
	"github.com/justo/spinwatch/src/probe/internal/smb"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
	"github.com/justo/spinwatch/src/probe/test/hostsim"
)

// The probe's real server, wired to its real drive/pool functions, served over a
// real Unix socket and driven by a real HTTP client — the same transport the web
// service uses. Together with the preflight tests above, this covers the whole
// probe from exec boundary to socket.

// serveProbe starts the real server on a Unix socket and returns a client bound
// to it. Everything is torn down when the test ends.
func serveProbe(t *testing.T, report preflight.Report) *http.Client {
	t.Helper()
	return serveProbeWith(t, report, func(*server.Config) {})
}

func serveProbeWith(t *testing.T, report preflight.Report, configure func(*server.Config)) *http.Client {
	t.Helper()
	// Transport is read from sysfs; without a fixture tree the runner's own
	// /sys/block would decide whether /dev/sda is even queried.
	if os.Getenv("SPINWATCH_SYS_BLOCK") == "" {
		t.Setenv("SPINWATCH_SYS_BLOCK", t.TempDir())
	}

	// Socket paths are capped near 108 bytes by the kernel; t.TempDir() with a
	// long test name can exceed that, so use a short dir of our own.
	dir, err := os.MkdirTemp("", "sw")
	if err != nil {
		t.Fatalf("tempdir: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socketPath := filepath.Join(dir, "p.sock")

	cfg := server.Config{
		Buffer:      events.NewBuffer(10),
		WatchPaths:  func() []string { return nil },
		MountTable:  func() map[string]string { return nil },
		ZFSActivity: func(string, time.Time, time.Time) []zfs.Activity { return nil },
		TxgActivity: func(string, time.Time, time.Time) []txg.Sample { return nil },
		Journal: func(from, to time.Time) ([]journal.Entry, error) {
			return journal.Query(os.Getpid(), from, to)
		},
		SMB:        smb.Query,
		ATA:        ataReplaying(replayPowerMode(t, "hgst-ff-running.txt", nil), 0),
		Standby:    drives.Standby,
		Pools:      func() map[string]string { return map[string]string{"/dev/sda": "tank"} },
		Rotational: func(string) bool { return true },
		PoolNames:  func() []string { return []string{"tank"} },
		PoolStatus: zfs.NewStatusReader().PoolStatus,
		APIKey:     "", // auth is covered by unit tests
		Log:        slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	configure(&cfg)
	srv := server.New(cfg)
	srv.SetPreflight(report)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.ListenAndServe(ctx, socketPath)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("server did not shut down")
		}
	})

	client := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
			},
		},
		Timeout: 5 * time.Second,
	}

	// Wait for the socket rather than sleeping.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if resp, err := client.Get("http://probe/health"); err == nil {
			resp.Body.Close()
			return client
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("probe socket never came up")
	return nil
}

// replayPowerMode answers every CHECK POWER MODE with one captured reply from
// testdata/sgraw. The register values are the capture's; sg_raw printed fields,
// not bytes, so the sense bytes around them are built to SAT's layout.
func replayPowerMode(t *testing.T, file string, sent *atomic.Int32) drives.PassThroughFn {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("testdata", "sgraw", file))
	if err != nil {
		t.Fatal(err)
	}
	status, driver, sense, err := hostsim.PowerModeReply(string(body))
	if err != nil {
		t.Fatal(err)
	}
	return func(string) (drives.SGIOResult, error) {
		if sent != nil {
			sent.Add(1)
		}
		return drives.SGIOResult{Status: status, DriverStatus: driver, Sense: sense}, nil
	}
}

// ataReplaying is the production ATA with the ioctl replaced; identity runs the
// fake smartctl on PATH, inline so a test sees its result on the same response.
func ataReplaying(passThrough drives.PassThroughFn, wait time.Duration) *drives.ATA {
	return drives.NewATA(drives.ATAConfig{PassThrough: passThrough, Wait: wait, Spawn: func(f func()) { f() }})
}

func identifyCount(t *testing.T, host *hostsim.Host) int {
	t.Helper()
	n := 0
	for _, line := range host.Argv(t) {
		if strings.HasPrefix(line, "smartctl ") && strings.Contains(line, "--info") {
			n++
		}
	}
	return n
}

func getJSON(t *testing.T, c *http.Client, path string, into any) int {
	t.Helper()
	resp, err := c.Get("http://probe" + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	if into != nil {
		if err := json.NewDecoder(resp.Body).Decode(into); err != nil {
			t.Fatalf("decoding %s: %v", path, err)
		}
	}
	return resp.StatusCode
}

// A probe whose host checks out serves normally, and says so on /info.
func TestServer_OverSocket_HealthyHostServesNormally(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	report := preflight.Run(deps())
	if !report.OK {
		t.Fatalf("fixture should be healthy: %v", report.Failures())
	}
	client := serveProbe(t, report)

	// Liveness is a bare 200 with no body since #88.
	if code := getJSON(t, client, "/health", nil); code != http.StatusOK {
		t.Fatalf("/health = %d", code)
	}

	var info struct {
		Compat struct {
			OK   bool `json:"ok"`
			Warn bool `json:"warn"`
		} `json:"compat"`
	}
	if code := getJSON(t, client, "/info", &info); code != http.StatusOK {
		t.Fatalf("/info = %d", code)
	}
	if !info.Compat.OK || info.Compat.Warn {
		t.Errorf("info = %+v, want all-clear", info)
	}

	// /drives goes all the way out to the fake smartctl and back.
	var drivesResp []struct {
		Device string `json:"device"`
		Pool   string `json:"pool"`
		Model  string `json:"model"`
		State  string `json:"state"`
	}
	if code := getJSON(t, client, "/drives", &drivesResp); code != http.StatusOK {
		t.Fatalf("/drives = %d", code)
	}
	if len(drivesResp) != 1 {
		t.Fatalf("got %d drives, want 1", len(drivesResp))
	}
	if drivesResp[0].State != "ACTIVE or IDLE" || drivesResp[0].Model != "FAKE-MODEL" {
		t.Errorf("drive = %+v, want the captured power mode and the fake smartctl's identity", drivesResp[0])
	}
	if drivesResp[0].Pool != "tank" {
		t.Errorf("pool = %q, want tank", drivesResp[0].Pool)
	}
}

// The whole point of diagnostic mode, end to end: a host that cannot run the
// probe produces 503s that name the fault, not empty 200s.
func TestServer_OverSocket_MissingZpoolEntersDiagnosticMode(t *testing.T) {
	v := hostsim.Default()
	v.ZFS = ""
	hostsim.Install(t, hostsim.Options{Versions: v})

	report := preflight.Run(deps())
	if report.OK {
		t.Fatal("fixture should fail preflight")
	}
	client := serveProbe(t, report)

	// Liveness stays up; the verdict does not.
	if code := getJSON(t, client, "/health", nil); code != http.StatusOK {
		t.Error("/health must stay 200 — the container is up and explaining the fault")
	}

	// /info keeps answering in diagnostic mode: the web poll loop stamps contact
	// from it, so a 503 would read as "unreachable" instead of "incompatible".
	var info struct {
		Compat struct {
			OK bool `json:"ok"`
		} `json:"compat"`
	}
	if code := getJSON(t, client, "/info", &info); code != http.StatusOK {
		t.Fatalf("/info = %d, want 200 in diagnostic mode", code)
	}
	if info.Compat.OK {
		t.Error("compat.ok should be false")
	}

	// Every functional endpoint 503s and names the failure.
	for _, path := range []string{"/drives", "/pools", "/events/drain"} {
		var body struct {
			Error        string   `json:"error"`
			FailedChecks []string `json:"failed_checks"`
		}
		code := getJSON(t, client, path, &body)
		if code != http.StatusServiceUnavailable {
			t.Errorf("%s = %d, want 503", path, code)
			continue
		}
		if body.Error != "unmet dependencies" {
			t.Errorf("%s error = %q", path, body.Error)
		}
		if len(body.FailedChecks) == 0 {
			t.Errorf("%s did not name the failed checks", path)
		}
	}

	// …and the full report is there to explain it.
	var diag preflight.Report
	if code := getJSON(t, client, "/diagnostics", &diag); code != http.StatusOK {
		t.Fatalf("/diagnostics = %d", code)
	}
	if diag.OK {
		t.Error("report should be failing")
	}
	var sawZpool bool
	for _, c := range diag.Checks {
		if c.Name == "zpool" {
			sawZpool = true
			if c.Status != preflight.StatusFail {
				t.Errorf("zpool check = %+v", c)
			}
			if c.Detail == "" {
				t.Error("detail is what the UI renders; it must survive the wire")
			}
		}
	}
	if !sawZpool {
		t.Error("no zpool check in the served report")
	}
}

// A deploy without pid:host — the other headline failure. Reported as a deploy
// problem over the wire, not as an empty NAS.
func TestServer_OverSocket_NamespaceDeniedEntersDiagnosticMode(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default(), NamespaceDenied: true})

	report := preflight.Run(deps())
	client := serveProbe(t, report)

	if code := getJSON(t, client, "/drives", nil); code != http.StatusServiceUnavailable {
		t.Errorf("/drives = %d, want 503", code)
	}

	var diag preflight.Report
	getJSON(t, client, "/diagnostics", &diag)
	var pointed bool
	for _, c := range diag.Checks {
		if c.Status == preflight.StatusFail && strings.Contains(c.Detail, "pid: host") {
			pointed = true
		}
	}
	if !pointed {
		t.Errorf("no failing check pointed at the deploy profile: %+v", diag.Checks)
	}
}

// The /diagnostics payload is a cross-language contract: the web service parses
// it into ProbeDiagnostics and the frontend renders the fields verbatim. Pin the
// exact JSON shape so a Go-side rename cannot silently break the TypeScript.
func TestServer_OverSocket_DiagnosticsWireShape(t *testing.T) {
	v := hostsim.Default()
	v.ZFS = ""
	v.Journalctl = ""
	hostsim.Install(t, hostsim.Options{Versions: v})

	client := serveProbe(t, preflight.Run(deps()))

	var raw map[string]any
	getJSON(t, client, "/diagnostics", &raw)

	if _, ok := raw["ok"].(bool); !ok {
		t.Errorf("ok = %v, want bool", raw["ok"])
	}
	checks, ok := raw["checks"].([]any)
	if !ok || len(checks) == 0 {
		t.Fatalf("checks = %v, want a non-empty array", raw["checks"])
	}
	for _, c := range checks {
		obj, ok := c.(map[string]any)
		if !ok {
			t.Fatalf("check = %v, want an object", c)
		}
		for _, field := range []string{"name", "required", "found", "status", "detail"} {
			if _, present := obj[field]; !present {
				t.Errorf("check %v is missing %q — the TypeScript type requires it", obj["name"], field)
			}
			if _, isString := obj[field].(string); !isString {
				t.Errorf("check %v field %q = %v, want a string", obj["name"], field, obj[field])
			}
		}
		switch obj["status"] {
		case "ok", "warn", "fail":
		default:
			t.Errorf("status = %v, outside the union the frontend switches on", obj["status"])
		}
	}
}

// The vdev list has to survive the whole chain — real os/exec into the stub
// host, the `zpool status -LP` parser, and JSON over a real Unix socket. Unit
// tests cover the parser against captured text and the handler against a fake
// status func; this is the only place the two halves are proven to fit (#209).
func TestPools_VdevsSurviveTheRealChain(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	report := preflight.Run(deps())
	if !report.OK {
		t.Fatalf("fixture should be healthy: %v", report.Failures())
	}
	client := serveProbe(t, report)

	var pools []server.Pool
	if code := getJSON(t, client, "/pools", &pools); code != http.StatusOK {
		t.Fatalf("/pools = %d", code)
	}

	var known *server.Pool
	for i := range pools {
		if pools[i].Name == hostsim.KnownPool {
			known = &pools[i]
		}
	}
	if known == nil {
		t.Fatalf("pool %q missing from /pools: %+v", hostsim.KnownPool, pools)
	}
	if known.Health != "ONLINE" {
		t.Errorf("Health = %q, want ONLINE", known.Health)
	}
	if len(known.Vdevs) != 2 {
		t.Fatalf("got %d vdevs, want 2 (the mirror container and pool row must not count): %+v",
			len(known.Vdevs), known.Vdevs)
	}
	for _, v := range known.Vdevs {
		if v.State != "ONLINE" {
			t.Errorf("vdev %s state = %q, want ONLINE", v.Device, v.State)
		}
		if v.Device == "" || v.Device[0] != '/' {
			t.Errorf("vdev device = %q, want an absolute path (-LP resolves these)", v.Device)
		}
	}
	if known.ErrorsText != "No known data errors" {
		t.Errorf("ErrorsText = %q, want %q", known.ErrorsText, "No known data errors")
	}
}

// The EPC read end to end: real sysfs lookup, real nsenter, real argv, real
// parse, real cache — everything but the drive. It arrives on a later poll
// than the one that triggered it, which is the design (#238): the read is off
// the request path because openSeaChest's timeout is longer than the web
// service's whole probe budget.
func TestServer_OverSocket_EPCTimersFromOpenSeaChest(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	hostsim.InstallSysBlock(t, map[string]string{"sda": "sg0"})
	client := serveProbe(t, preflight.Run(deps()))

	type epcTimerJSON struct {
		Enabled bool  `json:"enabled"`
		Ms      int64 `json:"ms"`
	}
	type epcJSON struct {
		IdleA     *epcTimerJSON `json:"idle_a"`
		IdleC     *epcTimerJSON `json:"idle_c"`
		StandbyY  *epcTimerJSON `json:"standby_y"`
		StandbyZ  *epcTimerJSON `json:"standby_z"`
		Supported bool          `json:"supported"`
	}
	var epc *epcJSON
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && epc == nil {
		var drivesResp []struct {
			EPC *epcJSON `json:"epc"`
		}
		if code := getJSON(t, client, "/drives", &drivesResp); code != http.StatusOK {
			t.Fatalf("/drives = %d", code)
		}
		if len(drivesResp) != 1 {
			t.Fatalf("got %d drives, want 1", len(drivesResp))
		}
		epc = drivesResp[0].EPC
		time.Sleep(10 * time.Millisecond)
	}
	if epc == nil {
		t.Fatal("epc never arrived on /drives")
	}
	// The figures the real capture in testdata/epc/no-standby-y.txt carries: the
	// table states its own scale ("100 milliseconds") and its rows are bare
	// counts, so 18000 units is 30 minutes.
	if !epc.Supported {
		t.Error("supported = false, want true")
	}
	if epc.IdleA == nil || !epc.IdleA.Enabled || epc.IdleA.Ms != 100 {
		t.Errorf("idle_a = %+v, want enabled at 100ms", epc.IdleA)
	}
	if epc.StandbyZ == nil || !epc.StandbyZ.Enabled || epc.StandbyZ.Ms != 30*60*1000 {
		t.Errorf("standby_z = %+v, want enabled at 30m", epc.StandbyZ)
	}
	// That drive's table has no Standby Y row at all — nil, not zero.
	if epc.StandbyY != nil {
		t.Errorf("standby_y = %+v, want nil (absent from the table)", epc.StandbyY)
	}
	// Reported but off, beside a non-zero default: reading the wrong column would
	// claim this drive idles down when it does not.
	if epc.IdleC == nil || epc.IdleC.Enabled || epc.IdleC.Ms != 0 {
		t.Errorf("idle_c = %+v, want reported and disabled", epc.IdleC)
	}

	// The character device, not the block one, and via nsenter.
	want := "openSeaChest_PowerControl -d /dev/sg0 --showEPCSettings"
	if !slices.Contains(host.Argv(t), want) {
		t.Errorf("argv log has no %q; got %v", want, host.Argv(t))
	}
}

// A drive without EPC makes openSeaChest exit 4 with one prose line (the
// captured unsupported.txt). That is the drive's answer: served as supported
// false, and never asked again, rather than retried as a failed read.
func TestServer_OverSocket_EPCUnsupportedIsAnAnswer(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default(), EPCCapture: "unsupported.txt", EPCExit: 4})
	hostsim.InstallSysBlock(t, map[string]string{"sda": "sg0"})
	client := serveProbe(t, preflight.Run(deps()))

	type epcJSON struct {
		Status    string `json:"status"`
		ReadAt    int64  `json:"read_at"`
		Supported *bool  `json:"supported"`
	}
	var epc *epcJSON
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && epc == nil {
		var drivesResp []struct {
			EPC *epcJSON `json:"epc"`
		}
		if code := getJSON(t, client, "/drives", &drivesResp); code != http.StatusOK || len(drivesResp) != 1 {
			t.Fatalf("/drives = %d with %d drives", code, len(drivesResp))
		}
		epc = drivesResp[0].EPC
		time.Sleep(10 * time.Millisecond)
	}
	if epc == nil {
		t.Fatal("epc never arrived on /drives for a drive that answered not supported")
	}
	if epc.Supported == nil || *epc.Supported || epc.Status != "ok" || epc.ReadAt == 0 {
		t.Errorf("epc = %+v, want status ok, supported false, a read_at", epc)
	}

	runs := 0
	for _, line := range host.Argv(t) {
		if strings.Contains(line, "--showEPCSettings") {
			runs++
		}
	}
	if runs != 1 {
		t.Errorf("openSeaChest ran %d times, want once", runs)
	}
}

// An NVMe drive has no scsi_generic handle: the read fails at the sysfs
// lookup, so openSeaChest is never run at all.
func TestServer_OverSocket_EPCSkippedWithoutSGHandle(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	hostsim.InstallSysBlock(t, map[string]string{}) // no handles for anything
	client := serveProbe(t, preflight.Run(deps()))

	for range 3 {
		var drivesResp []struct {
			EPC *json.RawMessage `json:"epc"`
		}
		getJSON(t, client, "/drives", &drivesResp)
		if len(drivesResp) == 1 && drivesResp[0].EPC != nil {
			t.Fatal("epc must be absent when the drive has no SCSI generic handle")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, line := range host.Argv(t) {
		if strings.Contains(line, "openSeaChest_PowerControl -d") {
			t.Errorf("openSeaChest must not run without an sg handle; got %q", line)
		}
	}
}

// The rig capture through the whole chain: nsenter, plain `-j`, parse, route.
func TestServer_OverSocket_SMBSessionsFromSmbstatus(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	client := serveProbe(t, preflight.Run(deps()))

	var sessions []smb.Session
	if code := getJSON(t, client, "/smb/sessions", &sessions); code != http.StatusOK {
		t.Fatalf("/smb/sessions = %d", code)
	}
	if len(sessions) != 2 || sessions[1].Addresses[0] != "ipv4:127.0.0.1:52578" {
		t.Fatalf("got %+v, want the capture's two sessions", sessions)
	}
	if !slices.Contains(host.Argv(t), "smbstatus -j") {
		t.Errorf("argv log has no plain `smbstatus -j`; got %v", host.Argv(t))
	}
}

// No smbstatus on the host is a failed sample, never "nobody connected".
func TestServer_OverSocket_SMBSessionsWithoutSmbstatus(t *testing.T) {
	versions := hostsim.Default()
	versions.Smbstatus = ""
	hostsim.Install(t, hostsim.Options{Versions: versions})
	client := serveProbe(t, preflight.Run(deps()))

	if code := getJSON(t, client, "/smb/sessions", nil); code != http.StatusServiceUnavailable {
		t.Fatalf("/smb/sessions = %d, want 503", code)
	}
}

// Transport end to end, from the captured sysfs entries (#356): the virtio-scsi
// disk is UNSUPPORTED and smartctl never sees it, the libata disk is read as
// before, and the scsi disk's serial comes from disk.query instead.
func TestServer_OverSocket_SCSIDriveIsNeverQueried(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	hostsim.InstallSysfsCaptures(t, map[string]string{"sda": "scsi-virtio", "sdo": "ata-ahci"})
	client := serveProbeWith(t, preflight.Run(deps()), func(cfg *server.Config) {
		cfg.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank", "/dev/sdo": "tank"} }
		cfg.Identity = func() map[string]platform.DiskIdentity {
			return map[string]platform.DiskIdentity{"/dev/sda": {Model: "QEMU_HARDDISK", Serial: "VDEV0001"}}
		}
	})

	var drivesResp []struct {
		Device    string `json:"device"`
		Serial    string `json:"serial"`
		State     string `json:"state"`
		Transport string `json:"transport"`
	}
	if code := getJSON(t, client, "/drives", &drivesResp); code != http.StatusOK {
		t.Fatalf("/drives = %d", code)
	}
	if len(drivesResp) != 2 {
		t.Fatalf("got %d drives, want 2: %+v", len(drivesResp), drivesResp)
	}
	scsi, ata := drivesResp[0], drivesResp[1]
	if scsi.Device != "/dev/sda" {
		scsi, ata = ata, scsi
	}
	if scsi.State != "UNSUPPORTED" || scsi.Transport != "scsi" || scsi.Serial != "VDEV0001" {
		t.Errorf("sda = %+v, want UNSUPPORTED / scsi / disk.query serial", scsi)
	}
	if ata.State != "ACTIVE or IDLE" || ata.Transport != "ata" || ata.Serial != "SN-FAKE" {
		t.Errorf("sdo = %+v, want the captured power mode and smartctl's identity on an ata transport", ata)
	}

	resp, err := client.Post("http://probe/sleep?device=/dev/sda", "", nil)
	if err != nil {
		t.Fatalf("POST /sleep: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Errorf("POST /sleep on the scsi drive = %d, want 409", resp.StatusCode)
	}

	sawATA := false
	for _, line := range host.Argv(t) {
		if strings.HasSuffix(line, " /dev/sda") {
			t.Errorf("nothing may be run against the scsi drive; got %q", line)
		}
		if strings.HasPrefix(line, "smartctl ") && strings.HasSuffix(line, " /dev/sdo") {
			sawATA = true
		}
	}
	if !sawATA {
		t.Errorf("smartctl never ran against the ata drive; argv = %v", host.Argv(t))
	}
}

// #407 end to end: over many ticks an ATA drive gets one CHECK POWER MODE each,
// and smartctl --info (IDENTIFY DEVICE) only on the first tick it reads 0xff.
func TestServer_OverSocket_OneDriveCommandPerTick(t *testing.T) {
	for _, tc := range []struct {
		file, want string
		identify   int
	}{
		{"hgst-ff-running.txt", "ACTIVE or IDLE", 1},
		{"seagate-81-idle-a.txt", "IDLE_A", 0},
		{"seagate-83-after-idle-c.txt", "IDLE_C", 0},
		{"hgst-00-after-hdparm-y.txt", "STANDBY", 0},
	} {
		t.Run(tc.file, func(t *testing.T) {
			host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
			var sent atomic.Int32
			client := serveProbeWith(t, preflight.Run(deps()), func(cfg *server.Config) {
				cfg.ATA = ataReplaying(replayPowerMode(t, tc.file, &sent), 0)
			})
			const ticks = 5
			for range ticks {
				var drivesResp []struct {
					State     string           `json:"state"`
					ATAStatus *json.RawMessage `json:"ata_status"`
				}
				if code := getJSON(t, client, "/drives", &drivesResp); code != http.StatusOK {
					t.Fatalf("/drives = %d", code)
				}
				if len(drivesResp) != 1 || drivesResp[0].State != tc.want || drivesResp[0].ATAStatus == nil {
					t.Fatalf("drives = %+v, want %s with its registers", drivesResp, tc.want)
				}
			}
			if got := sent.Load(); got != ticks {
				t.Errorf("CHECK POWER MODE sent %d times, want %d", got, ticks)
			}
			if got := identifyCount(t, host); got != tc.identify {
				t.Errorf("smartctl --info ran %d times over %d ticks, want %d", got, ticks, tc.identify)
			}
		})
	}
}

// A drive that does not answer, and a probe the kernel refuses, both list the
// drive UNREADABLE with no registers, and neither is sent smartctl.
func TestServer_OverSocket_UnansweredPowerModeIsUnreadable(t *testing.T) {
	stuck := make(chan struct{})
	t.Cleanup(func() { close(stuck) })
	for name, passThrough := range map[string]drives.PassThroughFn{
		"timed out": func(string) (drives.SGIOResult, error) {
			<-stuck
			return drives.SGIOResult{}, nil
		},
		"denied": func(string) (drives.SGIOResult, error) {
			return drives.SGIOResult{}, drives.ErrPassThroughDenied
		},
	} {
		t.Run(name, func(t *testing.T) {
			host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
			client := serveProbeWith(t, preflight.Run(deps()), func(cfg *server.Config) {
				cfg.ATA = ataReplaying(passThrough, 50*time.Millisecond)
			})
			for range 3 {
				var drivesResp []struct {
					Device    string           `json:"device"`
					State     string           `json:"state"`
					ATAStatus *json.RawMessage `json:"ata_status"`
				}
				if code := getJSON(t, client, "/drives", &drivesResp); code != http.StatusOK {
					t.Fatalf("/drives = %d", code)
				}
				if len(drivesResp) != 1 || drivesResp[0].State != "UNREADABLE" || drivesResp[0].ATAStatus != nil {
					t.Fatalf("drives = %+v, want the drive listed UNREADABLE with no ata_status", drivesResp)
				}
			}
			if got := identifyCount(t, host); got != 0 {
				t.Errorf("smartctl --info ran %d times for an unreadable drive, want 0", got)
			}
		})
	}
}
