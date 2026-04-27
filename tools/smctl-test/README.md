# smartctl 7.5 Docker Test

Validates that smartctl 7.5 runs correctly inside a container on TrueNAS Scale
and that the `power_mode` JSON field appears in output for active drives.

## Why

TrueNAS Scale ships **smartmontools 7.4.3** and has no planned upgrade. Even
TrueNAS 26 Beta 1 (released 2026-04-07) is still on 7.4.3 — the TrueNAS fork
backports two specific NVMe patches from upstream but does not upgrade. No public
ticket or announcement about a 7.5 upgrade exists.

smartmontools 7.5 (stable, released 2025-05-12) adds `power_mode.{ata_value,name}`
to `smartctl -j -n ... -i` JSON output, giving SpinWatch full EPC sub-state
granularity on ACS-4 drives (Seagate Exos): IDLE_A, IDLE_B, IDLE_C, STANDBY_Y,
STANDBY — vs the binary active/standby from 7.4.

The change is purely userspace — no new kernel interfaces required. Works on
Linux 6.12 (TrueNAS 25.10.x). SpinWatch's daemon container ships smctl 7.5.

## Step 1 — Build the image on your Mac

```bash
cd /Users/justin/repositories/spinwatch
docker build -t spinwatch-smctl:7.5 tools/smctl-test/
```

This takes 3–5 minutes (compiles from source). You should see it end with:

```
Successfully tagged spinwatch-smctl:7.5
```

Quick sanity check:
```bash
docker run --rm spinwatch-smctl:7.5 --version
# Should print: smartctl 7.5 ...
```

## Step 2 — Transfer the image to TrueNAS

Docker Hub is the easiest path if you have an account. Otherwise, save/load:

**Option A — save/load (no Docker Hub needed):**
```bash
# On your Mac:
docker save spinwatch-smctl:7.5 | gzip > /tmp/smctl75.tar.gz
scp /tmp/smctl75.tar.gz <user>@freenas.menking.dev:~/smctl75.tar.gz

# On TrueNAS (SSH):
docker load < ~/smctl75.tar.gz
```

**Option B — Docker Hub:**
```bash
# On your Mac:
docker tag spinwatch-smctl:7.5 <your-dockerhub-user>/spinwatch-smctl:7.5
docker push <your-dockerhub-user>/spinwatch-smctl:7.5

# On TrueNAS (SSH):
docker pull <your-dockerhub-user>/spinwatch-smctl:7.5
docker tag <your-dockerhub-user>/spinwatch-smctl:7.5 spinwatch-smctl:7.5
```

## Step 3 — Copy the validation script to TrueNAS

```bash
scp tools/smctl-test/validate.sh <user>@freenas.menking.dev:~/validate-smctl.sh
```

## Step 4 — Run validation on TrueNAS

SSH into TrueNAS and run as root:

```bash
sudo bash ~/validate-smctl.sh /dev/sdb /dev/sdc /dev/sdd /dev/sde /dev/sdf
```

### What to look for

**Drive is active (spun up):**
```
  Device: /dev/sdb
  exit_code=0  (2 = spun down, 0 = active)
  [PASS] power_mode present: ACTIVE or IDLE
  System smctl: 7.4  |  Container smctl: 7.5
```

**Drive is in standby:**
```
  Device: /dev/sdd
  exit_code=2  (2 = spun down, 0 = active)
  [INFO] power_mode absent — drive is in standby (exit 2).
         This is correct: smctl exits before writing power_mode when spun down.
         Wake the drive and re-run to see the field for an active drive.
```

**The failure case we're watching for:**
```
  [FAIL] power_mode absent and drive appears active (exit 0).
```
This would mean 7.5 is not actually running, or the power_mode field is missing
for a reason we don't understand.

### Manual spot check

You can also run smctl directly against a single drive:

```bash
# Run 7.5 from container:
docker run --rm --device /dev/sdb spinwatch-smctl:7.5 -j -n standby -i /dev/sdb | python3 -m json.tool | grep -A3 power_mode

# Compare with system 7.4 (no power_mode expected):
smartctl -j -n standby -i /dev/sdb | python3 -m json.tool | grep -A3 power_mode
```

The container output should include:
```json
"power_mode": {
    "ata_value": 255,
    "name": "ACTIVE or IDLE"
}
```
The system smctl output will have no `power_mode` key at all.

## What this does NOT test

- fatrace (Phase 2, separate capability requirement)
- Multiple drives simultaneously (the daemon will do this — this is per-drive validation)
- Standby detection edge cases (we need a drive to naturally spin down to capture those)
