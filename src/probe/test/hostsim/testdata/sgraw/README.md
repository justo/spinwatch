# sg_raw: CHECK POWER MODE through ATA PASS-THROUGH(16)

Captured from a live NAS on TrueNAS 25.10 (#407), with `sg_raw` from the host's
sg3_utils:

```sh
sg_raw /dev/sdX 85 06 20 00 00 00 00 00 00 00 00 00 00 00 e5 00
```

That is the probe's own command byte for byte (`checkPowerModeCDB`), with CK_COND
set so the drive's registers come back as an ATA Status Return sense descriptor.
Two models answered:

- **hgst**: HGST SATA drives, Deskstar NAS 4TB and Ultrastar HC310. They have
  only ever reported 0xff and 0x00. IDLE IMMEDIATE (`e1` in place of `e5`) still
  reads 0xff, so this model does not report plain IDLE (0x80) separately.
- **seagate**: Seagate IronWolf Pro 18TB, an EPC drive. Its EPC table has Idle
  A/B/C and Standby Z and no Standby Y, so STANDBY_Y (0x01) cannot be captured
  on it. States other than its own idle were forced with
  `openSeaChest_PowerControl --transitionPower <state>`.

| File | What it is |
|---|---|
| `check-power-mode-seagate-idle-a.txt` | sg_raw's whole output for one reply, verbatim. The header lines (descriptor format, Recovered Error, "ATA pass through information available") were the same for both vendors |
| `status-return-fields.txt` | Every captured reply: the `count= lba= device= status=` line exactly as sg_raw printed it, and smartctl 7.5's `power_mode` read at the same moment where one was taken. `-` means smartctl was not run, or the drive left the state first |

**sg_raw prints decoded fields, not bytes.** These files pin the register
values. The tests build the sense bytes from them using SAT's descriptor layout
(`hostsim.StatusReturnSense`), and say so. Neither file is a byte dump.

No serials or device names appear. Never captured, so still `UNVALIDATED(#407)`
in `drives/powermode.go`: 0x01, 0x80, 0x40 and 0x41, and fixed-format sense.
