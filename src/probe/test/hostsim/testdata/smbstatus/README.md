# `smbstatus -j`

Captured from the VM rigs on 2026-10-22 (#239), with plain `-j`, the invocation the
probe runs. JSON was re-indented when deriving, and nothing else was changed. The user
`smbtest239` was a throwaway created for the capture, and the clients were Samba's own
`smbclient` on the guest, over loopback. TCP forwarding is off in the guest's sshd, so
an off-guest client could not reach port 445.

| File | Release, Samba | State |
|---|---|---|
| `j-two-sessions-25.10.json` | 25.10.7, 4.22.10-truenas | cifs running. One client on `127.0.0.1` (SMB3_11) holds `held239.txt` open, and one on `::1` (SMB2_10) only listed the share |
| `j-service-stopped-25.10.json` | 25.10.7, 4.22.10-truenas | cifs stopped, never started since boot. Exit 0. No `open_files` key, because `locking.tdb` is not initialised, and stderr says so |
| `j-two-sessions-27.json` | 27.0.0-RC.1, 4.24.4-truenas | as the 25.10 file. Same envelope, plus two additive keys: `channels[].transport` (`"tcp"`) and `access_mask.WRITE_OWNER` |
| `j-service-stopped-27.json` | 27.0.0-RC.1, 4.24.4-truenas | as the 25.10 file |

On 25.04.2.6 (Samba 4.21.9-truenas, 2026-11-22, #486), both states gave the same envelope as
25.10, so neither was kept. On 27.0.0 (Samba 4.24.4-truenas, 2026-12-10, #488), both states gave
the same envelope as 27.0.0-RC.1, so the RC.1 files stay. 27.0.1 (Samba 4.24.10-truenas, 2026-12-31) kept every session and
service-stopped key; that run held no file open, so `open_files` was not compared.

What these pin:

- `sessions` and each session's `channels` are objects keyed by id.
- `remote_address` is on the channel and carries the port (`ipv4:<ip>:<port>`,
  `ipv6:<ip>:<port>`).
- `remote_machine` is the bare IP for a client on port 445.
- A stopped service is an envelope with empty `sessions`, not an error.

These are shapes only. Multichannel was off (`smb.config` `multichannel: false`), so
no capture has more than one channel per session. No Windows or macOS client was
connected either, so their `remote_machine` values are not pinned.
