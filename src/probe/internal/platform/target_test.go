package platform

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

// The kernel's layout, abridged; addresses are fictional.
const fibTrie = `Main:
  +-- 0.0.0.0/0 3 0 5
     |-- 0.0.0.0
        /0 universe UNICAST
     +-- 127.0.0.0/8 2 0 2
        +-- 127.0.0.0/31 1 0 0
           |-- 127.0.0.0
              /8 host LOCAL
           |-- 127.0.0.1
              /32 host LOCAL
        |-- 127.255.255.255
           /32 link BROADCAST
     +-- 172.16.0.0/24 2 0 2
        |-- 172.16.0.1
           /32 host LOCAL
     +-- 192.168.1.0/24 2 0 2
        |-- 192.168.1.0
           /24 link UNICAST
        |-- 192.168.1.20
           /32 host LOCAL
        |-- 192.168.1.255
           /32 link BROADCAST
Local:
  +-- 0.0.0.0/0 3 0 5
        |-- 172.16.0.1
           /32 host LOCAL
        |-- 192.168.1.20
           /32 host LOCAL
`

const ifInet6 = `00000000000000000000000000000001 01 80 10 80       lo
fd00000000000000000000000000abcd 02 40 00 80     eth0
fe800000000000000000000000000001 02 40 20 80     eth0
`

func addrs(t *testing.T, ss ...string) []netip.Addr {
	t.Helper()
	out := make([]netip.Addr, len(ss))
	for i, s := range ss {
		out[i] = netip.MustParseAddr(s)
	}
	return out
}

func TestHostAddrsReadsTheKernelTablesWithoutLoopback(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "net"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"fib_trie": fibTrie, "if_inet6": ifInet6} {
		if err := os.WriteFile(filepath.Join(dir, "net", name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := hostAddrs(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := addrs(t, "172.16.0.1", "192.168.1.20", "fd00::abcd", "fe80::1")
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestHostAddrsWithoutIPv6(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "net"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "net", "fib_trie"), []byte(fibTrie), 0o644)
	got, err := hostAddrs(dir)
	if err != nil || len(got) != 2 {
		t.Fatalf("got %v, %v", got, err)
	}
}

func TestHostAddrsFailsClosedWhenUnreadable(t *testing.T) {
	if _, err := hostAddrs(t.TempDir()); err == nil {
		t.Fatal("no fib_trie read as no error")
	}
}

func TestLocalTarget(t *testing.T) {
	mine := func() ([]netip.Addr, error) { return addrs(t, "172.16.0.1", "192.168.1.20", "fd00::abcd"), nil }
	dns := map[string][]netip.Addr{
		"host.docker.internal": addrs(t, "172.16.0.1"),
		"mynas.lan":            addrs(t, "192.168.1.20"),
		"both.lan":             addrs(t, "192.168.1.99", "192.168.1.20"),
		"elsewhere.lan":        addrs(t, "192.168.1.99"),
		"localhost":            addrs(t, "127.0.0.1"),
		"v6.lan":               addrs(t, "fd00::abcd"),
		"dual.lan":             addrs(t, "172.16.0.1", "fd00::abcd"),
	}
	lookup := func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if a, ok := dns[host]; ok {
			return a, nil
		}
		return nil, errors.New("no such host")
	}
	cases := []struct {
		uri      string
		want     []string
		keepName bool
		err      error
	}{
		{uri: "wss://host.docker.internal/api/current", want: []string{"wss://172.16.0.1/api/current"}},
		{uri: "wss://mynas.lan:8443/api/current", want: []string{"wss://192.168.1.20:8443/api/current"}},
		{uri: "wss://both.lan/api/current", want: []string{"wss://192.168.1.20/api/current"}},
		{uri: "wss://dual.lan/api/current", want: []string{"wss://172.16.0.1/api/current", "wss://[fd00::abcd]/api/current"}},
		{uri: "ws://192.168.1.20/api/current", want: []string{"ws://192.168.1.20/api/current"}},
		{uri: "wss://v6.lan:8443/api/current", want: []string{"wss://[fd00::abcd]:8443/api/current"}},
		{uri: "wss://v6.lan/api/current", want: []string{"wss://[fd00::abcd]/api/current"}},
		{uri: "wss://mynas.lan/api/current", keepName: true, want: []string{"wss://mynas.lan/api/current"}},
		{uri: "wss://elsewhere.lan/api/current", err: ErrNotThisNAS},
		{uri: "wss://elsewhere.lan/api/current", keepName: true, err: ErrNotThisNAS},
		{uri: "wss://192.168.1.99/api/current", err: ErrNotThisNAS},
		{uri: "wss://localhost/api/current", err: ErrNotThisNAS},
		{uri: "wss://127.0.0.1/api/current", err: ErrNotThisNAS},
		{uri: "wss://unknown.lan/api/current", err: ErrUnreachable},
		{uri: "wss://both.lan/api/current", keepName: true, err: ErrNotThisNAS},
		{uri: "ws://mynas.lan/api/current", keepName: true, want: []string{"ws://192.168.1.20/api/current"}},
		{uri: "wss://[::ffff:192.168.1.20]/api/current", want: []string{"wss://192.168.1.20/api/current"}},
		{uri: "wss://[::ffff:192.168.1.99]/api/current", err: ErrNotThisNAS},
		{uri: "wss://[fd00::abcd%25eth0]/api/current", err: ErrNotThisNAS},
		{uri: "wss://x@192.168.1.99/api/current", err: ErrNotThisNAS},
		{uri: "wss://0.0.0.0/api/current", err: ErrNotThisNAS},
		{uri: "wss://[::]/api/current", err: ErrNotThisNAS},
	}
	for _, c := range cases {
		got, err := localTarget(context.Background(), c.uri, c.keepName, lookup, mine)
		if c.err != nil {
			if !errors.Is(err, c.err) {
				t.Errorf("%s: got %q, %v; want %v", c.uri, got, err, c.err)
			}
			continue
		}
		if err != nil || !slices.Equal(got, c.want) {
			t.Errorf("%s: got %q, %v; want %q", c.uri, got, err, c.want)
		}
	}
}

func TestLocalTargetNamesWhereTheAddressPoints(t *testing.T) {
	lookup := func(context.Context, string, string) ([]netip.Addr, error) { return addrs(t, "192.168.1.99"), nil }
	mine := func() ([]netip.Addr, error) { return addrs(t, "192.168.1.20"), nil }
	_, err := localTarget(context.Background(), "wss://elsewhere.lan", false, lookup, mine)
	if err == nil || !strings.Contains(err.Error(), "elsewhere.lan (192.168.1.99)") {
		t.Fatalf("got %v", err)
	}
	_, err = localTarget(context.Background(), "wss://192.168.1.99", false, nil, mine)
	if err == nil || err.Error() != "192.168.1.99: not this NAS" {
		t.Fatalf("an address is not repeated: got %v", err)
	}
}

func TestLocalTargetFailsClosedWithoutTheHostAddresses(t *testing.T) {
	mine := func() ([]netip.Addr, error) { return nil, os.ErrPermission }
	if _, err := localTarget(context.Background(), "wss://172.16.0.1", false, nil, mine); !errors.Is(err, ErrUnreachable) {
		t.Fatalf("got %v", err)
	}
}

func TestValidateSaysWhenTheAddressIsNotThisNAS(t *testing.T) {
	s := New(Options{
		Log:    quietLogger(),
		Dial:   func(context.Context, string, *truenas.Options) (Conn, error) { t.Fatal("dialled"); return nil, nil },
		Target: func(context.Context, string, bool) ([]string, error) { return nil, ErrNotThisNAS },
	})
	v := s.Validate(context.Background(), configuredTestConfig())
	if v.OK || v.Code != VerdictNotThisNAS {
		t.Fatalf("got %+v", v)
	}
}

func TestAuthenticateTriesEachAddressUntilOneAnswers(t *testing.T) {
	var tried []string
	refused := errors.New("connection refused")
	s := New(Options{
		Log: quietLogger(),
		Dial: func(_ context.Context, uri string, _ *truenas.Options) (Conn, error) {
			tried = append(tried, uri)
			return nil, refused
		},
		Target: func(context.Context, string, bool) ([]string, error) {
			return []string{"wss://172.16.0.1/api/current", "wss://[fd00::1]/api/current"}, nil
		},
	})
	_, _, err := s.authenticate(context.Background(), configuredTestConfig())
	if !errors.Is(err, ErrUnreachable) || len(tried) != 2 {
		t.Fatalf("got %v after %v", err, tried)
	}
}
