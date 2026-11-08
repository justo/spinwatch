# nsenter failure diagnostics

Captured from the VM rig (#271), util-linux 2.38.1, by running the two failures
deliberately: a target binary that does not exist, and the same call without
the privilege to open the namespace.

These two strings carry opposite remediations — "the host lacks this binary"
versus "the probe lacks `pid:host` and `CAP_SYS_ADMIN`" — and until this capture
both the classifier and hostsim's stub quoted them from the same memory, so the
integration test proved only that the two agreed (#282).

| File | Cause | Exit |
|---|---|---|
| `missing-binary.txt` | `nsenter --target 1 --mount -- nosuchbinary` | 127 |
| `no-namespace.txt` | the same call, unprivileged | 1 |
| `no-ptrace.txt` | the probe's own nsenter, `privileged` dropped without `SYS_PTRACE` and `apparmor:unconfined` — captured on 25.10.7 and 27.0.0-RC.1 (#148) | 1 |
