// Package smb samples Samba's own view of who is connected, for wakes arriving
// as `smbd` with no usable client identity. Point-in-time: a client that
// disconnected before the sample does not appear (#239). See the Key files row.
package smb

import (
	"encoding/json"
	"sort"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// Session is one SMB session, flattened from smbstatus' nested shape.
type Session struct {
	SessionID string `json:"session_id"`
	Username  string `json:"username,omitempty"`
	// Machine is the client's NetBIOS-ish name; Addresses are its channel
	// endpoints. Both are kept because either can be the empty or useless one.
	Machine   string   `json:"machine,omitempty"`
	Addresses []string `json:"addresses,omitempty"`
}

// report is the subset of smbstatus -j we read, per truenas/samba TS-25.10.5
// source3/utils/status_json.c. Sessions are an object keyed by session id, not
// an array — the single most likely thing to get wrong here.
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

// rawChannel carries the client address. status_json.c puts it here and nowhere
// else, so remote_machine alone cannot answer "which client" (#183).
type rawChannel struct {
	RemoteAddress string `json:"remote_address"`
}

// Query samples the host's smbstatus. A missing binary or a Samba that is not
// running is not an error worth failing a wake over — the caller logs and
// carries on with no sessions.
func Query() ([]Session, error) {
	out, err := hostcmd.Smbstatus()
	if err != nil {
		return nil, err
	}
	return parse(out)
}

// parse flattens the report. Unknown and missing fields are tolerated: this
// runs against whatever Samba the host ships, and a shape we do not recognise
// should cost the enrichment, never the wake.
func parse(data []byte) ([]Session, error) {
	if len(data) == 0 {
		return nil, nil
	}
	var rep report
	if err := json.Unmarshal(data, &rep); err != nil {
		return nil, err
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
