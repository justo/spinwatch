# ATA APM levels by drive model

Research collected December 24–25, 2026, for [#745](https://github.com/justo/spinwatch/issues/745).
It backs the `apm_policies` records in
[hdddb.v2.yaml](../src/core/hdddb/data/hdddb.v2.yaml). Page numbers are PDF pages.

## One table covers these HGST and WD drives

The SATA manuals below give the same timing for SET FEATURES 05h (Enable APM).

| Level | Deepest condition | Idle time before reaching it |
| --- | --- | --- |
| 0, 255 | command aborted | none |
| 1–63 | heads unloaded, reduced RPM | 600 s |
| 64–127 | heads unloaded, reduced RPM | 600 + 60 × (level − 64) s, up to 4380 s |
| 128–191 | heads unloaded, full RPM | 120 + 5 × (level − 128) s, up to 435 s |
| 192–254 | normal idle, same as APM disabled | none |

These tables specify reduced speed (85–90% of full RPM) as the deepest APM
condition. A separate standby timer or command can still stop the motor.
The values 0 and 255 refer to the Enable APM command. Utilities can use
255 to request a separate Disable APM command.

Each manual was read and compared separately. The match does not extend to
parts a manual does not name, to SAS models or to newer generations.

| Family | Manual | Parts it names | APM table | EPC rule | In `hdddb.v2.yaml` |
| --- | --- | --- | --- | --- | --- |
| Ultrastar HC310 | [1.92, 30 Sep 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc300-series/product-manual-ultrastar-dc-hc310-sata-oem-spec.pdf) | HUS726T6TALE6L0/1/4, HUS726T4TALE6L0/1/4, HUS726T4TALA6L0/1/4, HUS726T2TALA6L0/4 | p. 263 | p. 110 | yes |
| Ultrastar HC320 | [1.3, 18 Sep 2018](https://web.archive.org/web/20191215000637id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc300-series/product-manual-ultrastar-dc-hc320-sata-oem-spec.pdf) (archived) | HUS728T8TALE6L4, HUS728T8TALN6L4 | p. 253 | p. 103 | yes |
| Ultrastar HC330 | [1.6, 11 Oct 2019](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc300-series/product-manual-ultrastar-dc-hc330-sata-oem-spec.pdf) | WUS721010ALE6L1/4 | p. 257 | p. 104 | no |
| Ultrastar HC530 | [1.4, 26 Feb 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc530-sata-oem-spec.pdf) | WUH721414ALE6L1/4 | p. 268 | p. 110 | yes |
| Ultrastar HC550 | [1.7, 26 Feb 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc550-sata-oem-spec.pdf) | WUH721818/16/14ALE6L1/4 | p. 273 | p. 111 | no |
| Ultrastar HC555 | [2.6, 10 Dec 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc555-sata.pdf) | WUH7220{12,14,16,18,20}{CLE,CLN}{600,601,604,6L0,6L1,6L4}, except WUH722018CLN604, which the type table misprints as WUH721818CLN604 | p. 280 | p. 117 | no |
| Ultrastar HC560 | [2.2, 26 Feb 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc560-sata-oem-spec.pdf) | WUH722020BLE6L1/4 (generation B only) | p. 291 | p. 117 | no |
| Ultrastar HC570 | [1.3, 26 Feb 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc570-sata-oem-spec.pdf) | WUH722222ALE6L1/4 | p. 277 | p. 101 | no |
| Ultrastar HC580 | [2.1, 5 Apr 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc580-sata-oem-spec.pdf) | WUH722422/24ALE6L1/4 | p. 280 | p. 102 | no |
| Ultrastar HC590 | [1.0, 31 Oct 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc590-sata.pdf) | WUH722624/26ALE6L1/4 | p. 290 | p. 103 | no |
| Ultrastar HC650 | [1.3, 19 Nov 2020](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc650-sata-spec.pdf) | WSH722020ALN6L1/4 | p. 273 | p. 112 | no |
| Ultrastar HC670 | [1.1, 19 Jan 2023](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc670-26TB25TB-sata-spec.pdf) | WSH722626{ALE,ALN}{600,601,604,6L0,6L1,6L4}, WSH722625ALE604 | p. 336 | p. 106 | no |
| Ultrastar HC680 | [2.0, 22 Mar 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc680-sata-spec.pdf) | WSH722860/70/80ALN6L1/4 | p. 335 | p. 105 | no |
| Ultrastar HC690 | [1.0, 31 Oct 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc690-sata.pdf) | WSH7232{00,10,20,80}ALN6L1/4. The cover and type table disagree on WSH723220 (ALN6L4 or ALE6L4) | p. 338 | p. 105 | no |
| Ultrastar HC520 / He12 | [1.2, 1 May 2018](https://web.archive.org/web/20200614010841id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc520-sata-oem-spec.pdf) (archived) | HUH721212ALE600/604, HUH721212ALN600/604 | p. 253 | p. 102 | no |
| Ultrastar HC510 / He10 | [2.1, 1 May 2018](https://web.archive.org/web/20200423073626id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-dc-hc510-sata-oem-spec.pdf) (archived) | HUH721010/08{ALE,ALN}600/601/604 | p. 256 | p. 105 | no |
| Ultrastar He8 | [1.6, 11 Mar 2016](https://web.archive.org/web/20210108210145id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-hdd-sas-series/product-manual-ultrastar-he8-sata.pdf) (archived) | HUH728080/60{ALE,ALN}600/601/604 | p. 212 | p. 97 | no |
| Ultrastar He6 | [1.2, 4 Apr 2014](https://web.archive.org/web/20210108210905id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-he6-sata.pdf) (archived) | HUS726060ALA640/641 | p. 221 | p. 99 | no |
| Ultrastar 7K6000 512e/4Kn | [1.3, 2 Apr 2015](https://web.archive.org/web/20190616133603id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-7k6000-sata-oem-spec.pdf) (archived) | HUS7260{60,50,40,20}{ALE,ALN}610/611/614 | p. 217 | p. 102 | no |
| Ultrastar 7K6000 512n | [1.0, 18 Aug 2015](https://web.archive.org/web/20210108210905id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-7k6000-sata-512n-oem-spec.pdf) (archived) | HUS726040/20ALA610/611/614/616 | p. 219 | p. 102 | no |
| Ultrastar 7K4000 512e | [1.4, 21 May 2013](https://web.archive.org/web/20141221022205id_/http://www.hgst.com/tech/techlib.nsf/techdocs/97658A4D8F278E2C882579D7007AAC5B/$file/HGST_US7K4000_512e_OEMSpec_v1.4.pdf) (archived) | HUS724040/30/20ALE640/641 | p. 193 | p. 93 | no |
| Ultrastar 7K4000 512n | [1.3, 21 May 2013](https://web.archive.org/web/20141221022209id_/http://www.hgst.com/tech/techlib.nsf/techdocs/97658A4D8F278E2C882579D7007AAC5B/$file/HGST_US7K4000_512n_OEMSpec_v1.3.pdf) (archived) | HUS724040/30/20ALA640/641 | p. 193 | p. 93 | no |
| Deskstar 7K4000 | [1.1, 1 Apr 2012](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/deskstar-7k-series/product-manual-deskstar-7k4000.pdf) | HDS724040/30ALE640 | p. 187–188 | p. 93 | no |
| MegaScale 4000 | [1.0, 20 Sep 2012](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/megascale-4000-series/product-manual-megascale-4000.pdf) | HMS5C4040ALE640 | p. 186 | p. 92 | no |
| MegaScale DC 4000.B | [1.0, 16 Oct 2013](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/megascale-4000-series/product-manual-megascale-dc-4000-b.pdf) | HMS5C4040BLE640/641 | p. 193 | p. 93 | no |
| Ultrastar HC620 | [1.5, 22 Nov 2018](https://web.archive.org/web/20210108210512id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc620-sata-spec.pdf) (archived) | HSH721414/15{ALE,ALN}6M0/6M4 | p. 247 | p. 107 | no family row |
| Ultrastar Ha10 | [2.1, 31 Mar 2016](https://web.archive.org/web/20210108210907id_/https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-ha10-sata-models.pdf) (archived) | HMH7210A0{ALE,ALN}600/601/604 | p. 254 | p. 108 | no family row |
| Ultrastar HA340 10/12TB | [1.3, 25 Apr 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-ha300-series/product-manual-ultrastar-dc-ha340-10tb-12tb.pdf) | WUS721212/10BLE604/6L4 | p. 218 | p. 100 | no family row |
| Ultrastar HA340 4/6/8TB | [1.1, 31 Jan 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-ha300-series/product-manual-ultrastar-dc-ha340.pdf) | WUS721204/06/08BLE604/6L4 | p. 216 | p. 100 | no family row |

## What the records leave out

- Levels 1–127 unload the heads first, 120–435 s into the idle period. The
  drive keeps an earlier 128–191 setting for that step and otherwise uses
  120 s. The level alone cannot give the time, so the record holds only the
  final step.
- APM and EPC are exclusive, but the last command wins. Enabling APM turns EPC
  off, and enabling EPC turns APM off. `exclusive_with_epc` records only that
  the two cannot be active together.
- A reset can clear the setting, depending on the drive's power-on-defaults
  option. A level read once is not proof of the level now.
- EPC timers are separate. The HC310 manual calls the defaults
  manufacturer-specified and prints no values.

## Interpreting CHECK POWER MODE

With EPC disabled, CHECK POWER MODE returns FFh for idle and 00h for standby on
HC310 (p. 140), HC320 (p. 132), HC330 (p. 134), HC510 (p. 134), HC520 (p. 131),
He8 (p. 109) and 7K6000 512e/4Kn (p. 114). HC530 (p. 142) can also return 80h.
None of them says which code a drive returns while APM holds it at reduced RPM.
HC310 lists that condition among its idle modes (p. 60). A drive capture would
be needed to verify the reply. SpinWatch keeps these timings separate from
reported states and sleep tiers.

## Models without a verified policy

- The **Deskstar NAS HDN724040ALE640** has no verified table. Its [2014–2015 specification
  sheet](https://web.archive.org/web/20150909211728id_/http://www.hgst.com/sites/default/files/resources/DS_NAS_spec.pdf)
  names the model but has no APM table, and no OEM manual turned up. The
  Deskstar 7K4000 table covers HDS724040ALE640, a different part.
- The **IronWolf Pro ST18000NT001**
  [manual](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/204570100a_Ironwolf_Pro_12-14-16-18.pdf)
  (204570100 Rev A) gives conflicting APM support flags. Its log table on
  p. 35 says supported, but IDENTIFY word 83 on p. 30 is `7561H`, with
  bit 3 clear. A [public smartctl report](https://github.com/smartmontools/smartmontools/issues/186)
  for this part shows APM as unavailable. The manual gives no delay by APM
  level. Its EPC defaults on p. 14 describe separate timers.
- The [Exos X20 SATA manual](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x20-channel/en-us/docs/200562700b.pdf)
  has the same conflict on pp. 33 and 38. The
  [ACS-3 draft](https://people.freebsd.org/~imp/asiabsdcon2015/works/d2161r5-ATAATAPI_Command_Set_-_3.pdf)
  (p. 155) describes bit 3 of word 83 as a copy of the log's APM support bit.
  Keep the documented EPC support for both families and leave APM timing
  unspecified.
- Several **Seagate** manuals say APM is unsupported,
  including [ST16000DM001, ST20000DM001 and ST24000DM001](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/Seagate_BarraCuda_SATA_Product_Manual_210203200.pdf)
  (p. 24). The schema has no value for this, so it stays in the notes.
- The **Hitachi** 7K1000.C, 7K1000.D, 7K2000, 5K1000, 5K1000.B
  and the 2TB and smaller 7K3000 and 5K3000 manuals print the
  same table but limit low-RPM idle to "specific drive PN, only" without
  naming them. The 3TB 7K3000 and 5K3000 manuals give two different reduced speeds.
- The **Ultrastar 7K2 / HA210** SATA manual says APM and EPC are exclusive but
  has no level table.
- The public **Toshiba** MG04, MG06, MG07, MG08, MG10, MG11, MN and MD04
  manuals and the longer MA09 specification give no APM levels.
