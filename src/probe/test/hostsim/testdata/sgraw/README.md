# sg_raw: CHECK POWER MODE through ATA PASS-THROUGH(16)

Captured from a live NAS on TrueNAS 25.10 (#407), with `sg_raw` from the host's
sg3_utils:

```sh
sg_raw /dev/sdX 85 06 20 00 00 00 00 00 00 00 00 00 00 00 e5 00
```

That is the probe's own command byte for byte (`checkPowerModeCDB`), with CK_COND
set so the drive's registers come back as an ATA Status Return sense descriptor.
Every field line here was copied verbatim from the operator's sg_raw output, and
each was preceded by `Descriptor type: ATA Status Return: extend=0 error=0x0`.
The record of that is
[#407's provenance comment](https://github.com/justo/spinwatch/issues/407#issuecomment-6566490200).

Two models answered:

- **hgst**: HGST SATA drives, Deskstar NAS 4TB and Ultrastar HC310. They have
  only ever reported 0xff and 0x00. IDLE IMMEDIATE (`e1` in place of `e5`) still
  reads 0xff, so this model does not report plain IDLE (0x80) separately.
- **seagate**: Seagate IronWolf Pro 18TB, an EPC drive. Its EPC table has Idle
  A/B/C and Standby Z and no Standby Y, so STANDBY_Y (0x01) cannot be captured
  on it. States other than its own idle were forced with
  `openSeaChest_PowerControl --transitionPower <state>`.

One file per captured reply, named `<drive>-<count byte>-<condition>.txt`:

| File | Condition | smartctl 7.5 at the same moment |
|---|---|---|
| `hgst-ff-running.txt` | running | `255 ACTIVE or IDLE` |
| `hgst-ff-after-idle-immediate.txt` | IDLE IMMEDIATE, then read four times at 0.25s | not read |
| `hgst-00-after-hdparm-y.txt` | `hdparm -y` | `0 STANDBY` |
| `seagate-ff-running.txt` | running | `255 ACTIVE or IDLE` |
| `seagate-81-idle-a.txt` | idle on its own; **sg_raw's whole output**, verbatim | `129 IDLE_A` |
| `seagate-82-after-idle-b.txt` | `--transitionPower idle_b` | not read: the drive left the state first |
| `seagate-83-after-idle-c.txt` | `--transitionPower idle_c` | not read |
| `seagate-ff-after-idle-c.txt` | 0.25s after the IDLE_C reading | not read |
| `seagate-00-after-standby-z.txt` | `--transitionPower standby_z` | `0 STANDBY` |

**sg_raw prints decoded fields, not bytes.** These files pin register values.
The tests build the sense bytes around them to SAT's descriptor layout
(`hostsim.StatusReturnSense`), and say so. None of them is a byte dump; a raw
hex capture is owed by #415.

No serials or device names appear. Never captured, so still `UNVALIDATED(#415)`
in `drives/powermode.go`: 0x01, 0x80, 0x40 and 0x41, and fixed-format sense.
