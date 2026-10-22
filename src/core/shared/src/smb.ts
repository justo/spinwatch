// The SMB clients Samba held when a wake was detected (#239), from
// GET /api/events/:id/smb. Point-in-time enrichment, not attribution: a client
// that touched a file and disconnected before the sample is absent.
export type WakeSmbSession = {
	session_id: string;
	username: string;
	machine: string;
	// As smbstatus prints them: "ipv4:<ip>:<port>" or "ipv6:<ip>:<port>".
	addresses: string[];
	ips: string[];
};

export type WakeSmbClients = {
	// False when no sample exists: the probe failed or predates /smb/sessions, or
	// the wake was recorded before #239. Only a sampled wake's empty list means
	// nobody was connected.
	sampled: boolean;
	sampled_at: number | null; // unix seconds the probe answered
	error: string | null;
	sessions: WakeSmbSession[];
};

// The client IP out of a smbstatus address, without its family prefix or port.
// Anything not in that form is returned as is, since a bare IPv6 ends in digits too.
export function smbAddressIp(address: string): string {
	const m = /^ipv[46]:(.+):(\d+)$/.exec(address);
	return m ? m[1]! : address;
}
