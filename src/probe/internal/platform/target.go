package platform

import (
	"bufio"
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// TargetFunc turns the configured URI into the ones to try in order, or refuses it.
type TargetFunc func(ctx context.Context, uri string, keepName bool) ([]string, error)

// LocalTarget is the production TargetFunc: SpinWatch talks only to the NAS it
// runs on, so a key is never sent anywhere else (#489). See the `target.go` row
// in src/probe/AGENTS.md.
func LocalTarget(ctx context.Context, uri string, keepName bool) ([]string, error) {
	return localTarget(ctx, uri, keepName, net.DefaultResolver.LookupNetIP, func() ([]netip.Addr, error) {
		return hostAddrs(hostProc)
	})
}

// pid 1's view is the host's network namespace: the probe runs with pid:host.
const hostProc = "/proc/1"

type lookupFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)

func localTarget(ctx context.Context, uri string, keepName bool, lookup lookupFunc, own func() ([]netip.Addr, error)) ([]string, error) {
	u, err := url.Parse(uri)
	if err != nil || u.Hostname() == "" {
		return nil, fmt.Errorf("%w: not an address: %q", ErrNotConfigured, uri)
	}
	name := u.Hostname()
	var resolved []netip.Addr
	if ip, err := netip.ParseAddr(name); err == nil {
		resolved = []netip.Addr{ip}
	} else {
		resolved, err = lookup(ctx, "ip", name)
		if err != nil {
			return nil, fmt.Errorf("%w: cannot resolve %s: %w", ErrUnreachable, name, err)
		}
	}
	mine, err := own()
	if err != nil {
		return nil, fmt.Errorf("%w: cannot read this NAS's own addresses: %w", ErrUnreachable, err)
	}
	// Every one of this NAS's addresses the name gives, in order: on 27 the default
	// name gives the bridge's IPv4 and IPv6, and the UI may listen on only one.
	var out []string
	foreign := false
	for _, ip := range resolved {
		ip = ip.Unmap()
		if ip.IsLoopback() || !containsAddr(mine, ip) {
			foreign = true
			continue
		}
		// Dial the address just checked, so a DNS answer cannot change in between.
		v := *u
		if port := u.Port(); port != "" {
			v.Host = net.JoinHostPort(ip.String(), port)
		} else {
			v.Host = hostOnly(ip)
		}
		out = append(out, v.String())
	}
	// A certificate check needs the name, and the dial then resolves it again: only
	// when every address it gives is this NAS's.
	if keepName && u.Scheme == "wss" && len(out) > 0 && !foreign {
		return []string{uri}, nil
	}
	if len(out) == 0 || (keepName && u.Scheme == "wss") {
		if len(resolved) == 1 && resolved[0].Unmap().String() == name {
			return nil, fmt.Errorf("%s: %w", name, ErrNotThisNAS)
		}
		return nil, fmt.Errorf("%s (%s): %w", name, joinAddrs(resolved), ErrNotThisNAS)
	}
	return out, nil
}

func hostOnly(ip netip.Addr) string {
	if ip.Is6() {
		return "[" + ip.String() + "]"
	}
	return ip.String()
}

func containsAddr(list []netip.Addr, ip netip.Addr) bool {
	for _, a := range list {
		if a.Unmap() == ip {
			return true
		}
	}
	return false
}

func joinAddrs(addrs []netip.Addr) string {
	out := make([]string, len(addrs))
	for i, a := range addrs {
		out[i] = a.Unmap().String()
	}
	return strings.Join(out, ", ")
}

// hostAddrs lists the addresses assigned to the host's interfaces, from the
// kernel's own tables under proc (normally /proc/1). Loopback is left out:
// from inside the container it reaches the container, not the NAS.
func hostAddrs(proc string) ([]netip.Addr, error) {
	f, err := os.Open(filepath.Join(proc, "net", "fib_trie"))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	addrs, err := parseFibTrie(f)
	if err != nil {
		return nil, err
	}
	// No IPv6 on the host is not an error.
	if f6, err := os.Open(filepath.Join(proc, "net", "if_inet6")); err == nil {
		defer f6.Close()
		v6, err := parseIfInet6(f6)
		if err != nil {
			return nil, err
		}
		addrs = append(addrs, v6...)
	}
	out := addrs[:0]
	for _, a := range addrs {
		if !a.IsLoopback() {
			out = append(out, a)
		}
	}
	return out, nil
}

// parseFibTrie keeps the leaves marked "/32 host LOCAL": the kernel's list of
// IPv4 addresses that belong to this host.
func parseFibTrie(r io.Reader) ([]netip.Addr, error) {
	var out []netip.Addr
	seen := map[netip.Addr]bool{}
	var last netip.Addr
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if rest, ok := strings.CutPrefix(line, "|-- "); ok {
			last, _ = netip.ParseAddr(rest)
			continue
		}
		if line == "/32 host LOCAL" && last.IsValid() && !seen[last] {
			seen[last] = true
			out = append(out, last)
		}
	}
	return out, sc.Err()
}

// parseIfInet6 reads the first column, 32 hex digits per address.
func parseIfInet6(r io.Reader) ([]netip.Addr, error) {
	var out []netip.Addr
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) == 0 || len(fields[0]) != 32 {
			continue
		}
		raw, err := hex.DecodeString(fields[0])
		if err != nil {
			continue
		}
		out = append(out, netip.AddrFrom16([16]byte(raw)))
	}
	return out, sc.Err()
}
