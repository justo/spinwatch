// Package smb samples Samba's own view of who is connected, for wakes arriving
// as `smbd` with no usable client identity. Point-in-time: a client that
// disconnected before the sample does not appear (#239). See the Key files row.
package smb

import (
	"bytes"
	"encoding/json"
	"errors"
	"sort"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

var (
	errEmpty      = errors.New("smbstatus printed nothing")
	errNoSessions = errors.New("smbstatus output has no sessions section")
)

// Session is one SMB session, flattened from smbstatus' nested shape.
type Session struct {
	SessionID string `json:"session_id"`
	Username  string `json:"username,omitempty"`
	// Machine is remote_machine, which a client on port 445 sets to its bare IP;
	// Addresses are the channel endpoints, "ipv4:<ip>:<port>" or "ipv6:<ip>:<port>".
	Machine   string   `json:"machine,omitempty"`
	Addresses []string `json:"addresses,omitempty"`
}

// report is the subset of smbstatus -j we read; the shape is pinned by the
// captures in testdata/smbstatus/. Sessions are an object keyed by session id.
type report struct {
	Sessions map[string]rawSession `json:"sessions"`
}

type rawSession struct {
	SessionID     string                `json:"session_id"`
	Username      string                `json:"username"`
	RemoteMachine string                `json:"remote_machine"`
	Hostname      string                `json:"hostname"`
	Channels      map[string]rawChannel `json:"channels"`
}

// rawChannel carries the client address with its port; a multichannel client
// has one session and several of these (#183).
type rawChannel struct {
	RemoteAddress string `json:"remote_address"`
}

// Query samples the host's smbstatus. A stopped Samba still answers JSON with no
// sessions; an error means the sample failed, never that nobody is connected.
func Query() ([]Session, error) {
	out, err := hostcmd.Smbstatus()
	if err != nil {
		return nil, err
	}
	return parse(out)
}

// parse flattens the report. Unknown and missing fields are tolerated: this
// runs against whatever Samba the host ships. Empty output is an error, since
// every captured smbstatus -j, stopped service included, printed an envelope.
func parse(data []byte) ([]Session, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, errEmpty
	}
	var rep report
	if err := json.Unmarshal(data, &rep); err != nil {
		return nil, err
	}
	// A section flag (-L, -S) drops the key entirely; a stopped Samba keeps it as {}.
	if rep.Sessions == nil {
		return nil, errNoSessions
	}

	sessions := make([]Session, 0, len(rep.Sessions))
	for key, raw := range rep.Sessions {
		id := raw.SessionID
		if id == "" {
			id = key
		}
		sessions = append(sessions, Session{
			SessionID: id,
			Username:  raw.Username,
			Machine:   firstNonEmpty(raw.RemoteMachine, raw.Hostname),
			Addresses: channelAddresses(raw.Channels),
		})
	}
	// smbstatus keys sessions by id, so Go's map iteration would reorder them
	// between samples and make two identical readings compare unequal.
	sort.Slice(sessions, func(i, j int) bool { return sessions[i].SessionID < sessions[j].SessionID })
	return sessions, nil
}

func channelAddresses(channels map[string]rawChannel) []string {
	if len(channels) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(channels))
	var addresses []string
	for _, channel := range channels {
		if channel.RemoteAddress == "" || seen[channel.RemoteAddress] {
			continue
		}
		seen[channel.RemoteAddress] = true
		addresses = append(addresses, channel.RemoteAddress)
	}
	sort.Strings(addresses)
	return addresses
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
