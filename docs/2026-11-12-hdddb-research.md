# HDD database research sources and interpretation

Research collected November 11–12, 2026, for [issue #413](https://github.com/justo/spinwatch/issues/413).
This is a source record, not a second drive database or a progress checklist.
Exact current scopes, values and explanatory notes live in
[hdddb.curated.yaml](../src/core/hdddb/data/hdddb.curated.yaml); subsequent
corrections should document their evidence and reasoning in the PR and git history.
Sources and observations are equally usable evidence for the exact models they
establish. No citation or confirmation fields are required in runtime entries.

The collection includes NAS, enterprise and desktop research. The latest selection
priority was consumer SATA drives produced around 2016 onward, 3.5-inch, sold in
the US. Historical US manufacturer support records and model-specific retailer
listings establish distribution, not the manufacture date of every unit or US
market share. Earlier research includes older models and a few mobile NAS models;
their presence does not extend the current desktop research scope to laptops.

## SATA operating power, November 24, 2026

For already partially populated 3.5-inch SATA profiles, `ACTIVE` uses either the
manufacturer's model-specific average operating power or the arithmetic mean of
four typical watt totals. The four measurements receive equal weight and cover
random read, random write, sequential read, and sequential write. Use the standard
power mode and round the mean to 0.01 W. The drive notes identify the method and,
for some families, the queue depth.

The Western Digital host-managed SMR manuals use random writes across 128 zones.
Select the average rows at queue depth 1 and use the write-cache-enabled rows for
both write workloads. The HC670 has separate 25TB and 26TB tables. Its 26TB model
codes end in `60[014]` or `6L[014]`. The HC680 power table covers 28TB. The HC690
table covers the listed 28TB, 30TB, 31TB and 32TB codes.

Section 4.8 of the Exos X12 manual scopes the power table to the standard model.
ST12000NM0017 needs separate operating evidence. Its existing idle and standby
estimates also warrant review against measurements for the encrypted model.

| Profiles | Primary source and table |
| --- | --- |
| Exos X12 and X14 | [100828036 Rev C, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-v7/_shared/docs/100828036c.pdf), [100835941 Rev E, tables 6–8](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x-14/en-us/docs/100835941e.pdf) |
| Exos X16 and X18 | [100845789 Rev F, tables 6–8](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/exos-x-16/en-us/docs/100845789f.pdf), [100865854 Rev D, tables 6–10](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x18-channel/_shared/en-us/docs/100865854d.pdf) |
| Exos X20, X22 and X24 | [200562700 Rev B, table 6](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/exos-x20-channel/en-us/docs/200562700b.pdf), [203812000 Rev A, table 5](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x22-channel/en-us/docs/203812000a.pdf), [205194300 Rev C, tables 6–8](https://www.seagate.com/content/dam/seagate/assets/support/internal-hard-drive/enterprise-hard-drives/exos-x24/_shared/files/Seagate_EXOS24_CMR_ISE_SED%2810-12-16-20-24TB%29_Rev-C.pdf) |
| Exos 7E8, models ending in `A` | [100840703 Rev K, tables 5–8](https://www.seagate.com/files/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd-10tb/_shared/docs/100840703k.pdf) |
| Enterprise Capacity v4, v5 helium, and v6 | [100740544 Rev J, tables 2–4](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/constellation-es-4/en-us/docs/100740544j.pdf), [100780701 Rev G, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/constellation-es-4/en-us/docs/100780701g.pdf), [100791104 Rev E, table 2](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100791104e.pdf) |
| Enterprise Capacity v5 air, v5 native-512 and v5.1 | [100788390 Rev F, tables 2–4](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100788390f.pdf), [100793636 Rev F, table 3](https://www.seagate.com/files/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100793636f.pdf), [100805922 Rev D, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100805922d.pdf) |
| IronWolf ST18000VN000, ST16000VN001, ST14000VN0008 and ST12000VN0008 | [202994800 Rev A, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/202994800a.pdf), [100871097 Rev A, tables 2–3](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100871097a.pdf) |
| IronWolf ST10000VN0008, ST12000VN0007, ST10000VN0004 and ST8000VN0004 | [100835908 Rev F, table 3](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100835908f.pdf), [100818527 Rev E, table 2](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100818527e.pdf), [100804010 Rev B, table 2 (manufacturer manual mirror)](https://device.report/m/d3efcc34c9d5a32dce1b611fc041a0b2285ce13dc3927c9d6d8d9a550ec7c15e) |
| IronWolf ST8000VN004 and IronWolf Pro ST20000NE000 | Model-specific average operating power from [DS1904.20](https://www.seagate.com/files/www-content/datasheets/pdfs/ironwolf-18tb-DS1904-20-2111US-en_US.pdf) and [DS1914.19](https://www.seagate.com/www-content/datasheets/pdfs/ironwolf-pro-20tb-DS1914-19-2112US-en_US.pdf). The ST8000VN004 random-write watt total in [100844482 Rev F, table 2](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100844482f.pdf) disagrees with that row's supply currents. |
| IronWolf Pro 8/10TB NE0004, 12TB NE0007, and 10TB NE0008 | The 8/10TB NE0004 pair uses its dedicated generation table. The 12TB NE0007 and 10TB NE0008 each have a matching power table. [100803960 Rev D, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100803960d.pdf), [100818529 Rev C, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100818529c.pdf), [100835984 Rev D, table 3](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100835984d.pdf) |
| IronWolf Pro 12/14TB NE0008, 16/18TB NE000, and 24TB NT002 | The 12/14/16TB NE models share one table. The 18TB NE model uses its own table. ST24000NT002 uses the four workload figures from the corrected 35°C table, which accompanies the 24TB current profile. [100851637 Rev G, table 3](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100851637g.pdf), [100870485 Rev C, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100870485c.pdf), [206815300 Rev B, table 6](https://www.seagate.com/content/dam/seagate/assets/products/nas-drives/ironwolf-pro-hard-drive/files/Seagate_IronWolf_Pro_SATA_Product_Manual_24-20-16-12TB_206815300B.pdf) |
| IronWolf Pro 2/4/6/8TB NE001/NE000 and v6 | ST4000NE001 uses its 9 W catalog average because the manual repeats the 6/8TB operating rows in the 4TB table. The v6 8TB NE0021 uses Rev D. Rev G gives separate tables for ST6000NE0023, ST4000NE0025 and ST2000NE0025. [100844774 Rev J, tables 2–4](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100844774j.pdf), [DS1914-13](https://www.seagate.com/www-content/datasheets/pdfs/ironwolf-pro-16tb-DS1914-13-2005GB-en_AS.pdf), [100803998 Rev D, table 2](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100803998d.pdf), [100803998 Rev G, tables 2–4](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100803998g.pdf) |
| SkyHawk AI VE0004 and VE0008 | The 8/10TB VE0004 pair and the 10/12/14TB VE0008 models use their respective typical workload tables. The 10TB VE0008 operating figures agree across Rev D and G. [100826082 Rev J, table 2](https://www.seagate.com/www-content/product-content/skyhawk/en-us/docs/100826082j.pdf), [100827599 Rev D, table 3](https://www.seagate.com/www-content/product-content/skyhawk/en-us/docs/100827599d.pdf), [100827599 Rev G, table 3](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/skyhawk/en-us/docs/100827599g.pdf) |
| SkyHawk AI ST8000VE001, ST16000VE004, ST20000VE003 and ST24000VE002 | ST8000VE001 uses the 8.73 W catalog average. The ST8000VE001 manual's IDEMA operating watt total disagrees with its supply currents. The manual for the three newer models specifies the IDEMA three-stream workload, and its operating rows agree closely with their supply currents. [DS1960-10C](https://www.seagate.com/files/www-content/about/newsroom/media-kits/_shared/images/skyhawk-ai-DS1960-10C-2008US-en_US.pdf), [200931600 Rev B, §2.5.1](https://www.seagate.com/www-content/product-content/skyhawk/en-us/docs/200931600b.pdf), [206541200 Rev A, §2.5.1](https://www.seagate.com/content/dam/seagate/assets/support/internal-hard-drives/consumer-electronics/skyhawk-ai/_shared/files/SkyHawk_AI_12-16-20-24TB_206541200a.pdf) |
| Samsung SpinPoint F3 | The Samsung specification sheet and 2010 guide agree on typical read/write power of 6.1 W for 320/500GB and 7.4 W for 750GB/1TB. Their power tables cover those four capacities. The alternate sheet's 160–500GB column supplies 5.8 W for the listed 160/250GB models. It also gives lower figures for the capacities that the other two documents cover. [Samsung specification sheet](https://media.dustin.eu/media/d200001002269883/spinpoint-f3-desktop-class-hd502hj-document.pdf), [Samsung 2010 guide, p. 4](https://manualsdump.com/en/manuals/samsung-2010model/168357/4), [alternate Samsung sheet](https://www.manualslib.com/manual/147024/Seagate-Spinpoint-F3-Hd164gj.html) |
| BarraCuda Pro Gen.2, Gen.10, earlier helium, and v6 | [100835983 Rev B, table 6](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100835983b.pdf), [100844557 Rev B, tables 2–4](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100844557b.pdf), [100818004 Rev D, tables 2–3](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100818004d.pdf), [100811076 Rev E, tables 4–5](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100811076e.pdf) |
| Ultrastar DC HC670, HC680 and HC690 | [HC670 table 13](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc670-26TB25TB-sata-spec.pdf), [HC680 power supply current](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc680-sata-spec.pdf), [HC690 table 13](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc600-series/product-manual-ultrastar-dc-hc690-sata.pdf) |

## Reproduce the tally

From the repository root:

```sh
bun src/core/hdddb/scripts/coverage.ts
bun src/core/hdddb/scripts/coverage.ts --json > /tmp/hdddb-coverage.json
```

The command reads checked-out YAML directly and writes only to stdout. It does
not need a generated database, network access or hardware. Counts belong in a PR
snapshot when useful, not in this document. See the [hdddb README](../src/core/hdddb/README.md)
for definitions and the finite-pattern enumeration limits. Temporary downloads,
capture extracts, mutation scripts, logs and session tally history stay outside git.

## Rules that affect interpretation

- Scope evidence by exact model, interface, generation, sector format and security
  suffix. Capacity, brand, enclosure label and a regex match do not establish
  power-table equivalence. Recertified/OEM codes need their own evidence.
- A capability is not its enabled setting. Factory EPC timer values do not prove
  current timers are enabled; “APM disabled” in a capture establishes support.
  Marketing “advanced power management” does not establish ATA APM or EPC.
- Internal active/low-power idle is not automatically generic `IDLE` or an EPC
  condition. Keep explicitly named conditions separate, even when watts coincide.
- `IDLE_C` and `STANDBY_Y` have generation-specific spindle meanings. A precise
  condition table does not establish the physical meaning of a coarse report.
- Keep nominal/reference watts distinct from maximums, upper bounds, workloads
  and temperatures. Do not calculate a replacement watt figure from inconsistent
  rail-current rows or copy standby watts into an unpublished sleep condition.
- A performance-class label or latency is not an exact physical RPM measurement.
  Some WD models report a different nominal speed through IDENTIFY than the
  manufacturer explicitly specifies as their physical spindle speed.
- Prefer cover/model tables and revision history over PDF metadata, filenames,
  search headlines and directory names. Live URLs can be replaced by new revisions.
  Manufacturer-authored reproductions below are identified as such; retailer
  specifications alone were not used as authority for technical database values.
- Public capture links establish only the documented model/firmware claim. Do not
  copy serials, owner identities or host details into the database or tests. Most
  PDF work used extracted/indexed text; no visual table inspection is implied.

## Consumer desktop findings

| Family / exact scope | Evidence and interpretation |
| --- | --- |
| WD Blue desktop | [March 2025 brief](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-blue-hdd/product-brief-western-digital-wd-blue-pc-hdd.pdf) supplies explicit RPM and per-model power tables. [February 2019 A14 reproduction](https://www.alldatasheet.com/html-pdf/1977936/WESTERN/WD10EZEX/693/2/WD10EZEX.html) and [older distribution sheet](https://advdownload.advantech.com/productfile/PIS/96HD1000G-ST-WD7K2/Product%20-%20Datasheet/96HD1000G-ST-WD7K2_datasheet20171214171529.PDF) cover EZRZ models. WD5000AZLX has conflicting power blocks, so only its explicit 7200 RPM is retained. WD40EZRZ retains agreeing 0.4 W standby/sleep; its active/idle blocks conflict. WD50EZRZ has its own 5 TB table. Do not equate the two 8 TB Blue codes or all 2 TB models. |
| WD Black desktop | [March 2024 brief](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-black-hdd/product-brief-western-digital-wd-black-pc-hdd.pdf) covers the listed FZBX/FZWX generations. [2879-771434-A10, August 2016](https://media.distrelec.com/Web/Downloads/_t/ds/WD_Black_eng_tds.pdf) establishes WD6001FZWX, WD5001FZWX, WD4004FZWX and WD3003FZEX watts. WD102FZBX has explicit RPM from the product page but no borrowed WD101FZBX watts. WD5003AZEX retains upstream's historical Caviar Black family label. |
| BarraCuda SMR, 2–8 TB | [US DS17-1-2501](https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/barracuda-3-5-hdd/barracuda-3-5-hdd-DS17-1-2501US-en_US.pdf) explicitly establishes 5400 RPM for ST8000DM004, ST6000DM003, ST4000DM004, ST3000DM007 and ST2000DM005. [100817550 Rev N, March 2023](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100817550n.pdf), pp.9–11, establishes 7200 RPM for ST2000DM008. All documented internal idle modes rotate. Low-power idle watts do not become generic IDLE or EPC IDLE_C. |
| BarraCuda CMR, 0.5–3 TB | [100804187 Rev F, November 2017](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804187f.pdf), pp.12–14/29, separates standard and encrypted models. ST3000DM009 retains RPM/basic states but no standard-model watts or calculated encryption surcharge. Idle2/performance-idle rows have a separate link-power-management condition; no unconditional generic IDLE estimate. The 3-disk table is not assigned to ambiguous 2 TB hardware variants. |
| BarraCuda CMR, 4 TB | [100804656 Rev E, April 2018](https://www.seagate.com/files/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804656e.pdf), pp.10–12, covers ST4000DM005, with 5 W read/write and 0.25 W standby/sleep. Its 3.2 W is low-power idle. No physical RPM is inferred from latency. |
| BarraCuda 16/20/24 TB | [210203200 Rev A, March 2025](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/Seagate_BarraCuda_SATA_Product_Manual_210203200.pdf), pp.8–10/23, covers ST16000DM001, ST20000DM001 and ST24000DM001. Use its coherent 25°C/DIPM-enabled table: read/write 8.958 W, standby/sleep 1.22 W; low-power idle 6.18 W remains unassigned to generic IDLE. APM explicitly unsupported; EPC unknown. All internal idle modes rotate; standby readiness is 30 s typical / 60 s maximum. Catalog establishes physical 7200 RPM. |
| BarraCuda Pro | [100818004 Rev D](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100818004d.pdf) / [100804071 Rev E](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804071e.pdf) cover helium ST12000DM0007, ST10000DM0004 and ST8000DM0004. [v6 100811076 Rev E](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100811076e.pdf), pp.9–15, limits its PowerChoice claim to 4/6/8 TB; the 2 TB ST2000DM009's numeric A/B/C rows do not establish EPC. ST8000DM005/ST6000DM004 overlap [Gen1 100804841 Rev D](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804841d.pdf) with conflicting watts and generation-dependent EPC: retain RPM/basic states, no single watt block. |
| FireCuda HDD, 4/8 TB | [203193700 Rev A, October 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/support-content/internal-products/desktop%20hard/firecuda-hdd/_shared/files/203193700a.pdf), pp.8–13, covers ST4000DX005/ST8000DX001. EPC A/B full RPM, C reduced, Z stopped, Y reserved. Use detailed normal/A/B/C/standby measurements at 35°C, not rounded catalog aggregates or an arbitrary average of four operating workloads. No inferred sleep watts or coarse-state confidence. |
| FireCuda SSHD, 1/2 TB | [100804185 Rev E](https://www.seagate.com/www-content/product-content/firecuda-family/firecuda/en-us/docs/100804185e.pdf), pp.9–12, and original Rev A cover ST1000DX002/ST2000DX002, despite a historical URL directory mentioning laptops. The actual dimensions/model table establish 3.5-inch and 7200 RPM. Basic idle rotates; standby/sleep stop. Conditional Idle2/link-power-management watts are not unconditional idle estimates. Do not borrow newer HDD EPC capability. |
| Toshiba P300 | [detailed P300 PDF](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/pdf/P300_Data_Sheet.pdf), pp.1–3, supplies exact HDWD110/120/130/220/240/260 RPM, operating, Idle-A and standby rows. Idle-A stays separate from generic IDLE; no sleep watts or APM/EPC inference. [US support document 4015414, December 2016](https://support.dynabook.com/support/viewContentDetail?contentId=4015414) independently documents HDWD105 base/bulk/US retail codes at 7200 RPM; no larger-model watts are copied. |
| Toshiba X300 | [detailed X300 PDF](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/pdf/X300_Data_Sheet.pdf), pp.1–6, plus older HTML and [US HDD-XSENC, 2025](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/HDD-XSENC.pdf) establish exact-generation tables. Idle-A is not generic IDLE; no coarse physical-state confidence or sleep-watt inference. HDWR31E has no borrowed HDWR51E standby value. Older HDWE140 has differently named idle conditions; retain RPM/operating data only. [US support table](https://support.dynabook.com/support/viewContentDetail?contentId=4015414) and [2017 brochure reproduction](https://manuzoid.com/manuals/ErXRn-Toshiba%20HDWE140XZSTA%20User%20manual) cover HDWE150/160 and HDWF180 at 7200 RPM / 11.3 W read/write. Ambiguous bulk-code spellings are excluded. |
| Toshiba DT02 | [Desktop DT02 Rev 01, August 2020](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/DT02_Product_Manual_r1.pdf) covers 5400 RPM DT02ABA600/400/200; [DT02 Rev 00, May 2022](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/DT02_product_manual_7200rpm.pdf) covers 7200 RPM DT02ACA200. Independently sourced operating/standby tables; active-idle labels do not establish a specific ATA/EPC report. No surveillance-V aliases, P300 equivalence, sleep watts or physical-state-map inference. The first PDF's search title/copied mechanical headings mention surveillance; its actual desktop specification table establishes the non-V scope. |

## NAS findings

| Family / source set | Model boundaries and reasons for gaps |
| --- | --- |
| IronWolf | Catalogs DS1904-9/-15 supply physical RPM removed from some manuals; ST6000VN001 is 5400 RPM, distinct from 7200 RPM ST6000VN0033. Dedicated manuals [100844482 F](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100844482f.pdf), [100871097 A](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100871097a.pdf), [100835908 F](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100835908f.pdf), [100818527 E](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100818527e.pdf) and [200332900 B](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/200332900b.pdf) establish separate EPC generations. [100807039 U](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100807039u.pdf), [100856098 A](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100856098a.pdf) and later catalogs distinguish newer basic-mode 5400 RPM models. Full/low-power internal idle must not be assigned an EPC meaning by name alone. |
| NAS HDD predecessors | [100724684 Rev M](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/nas-fam/nas-hdd/en-us/docs/100724684m.pdf) and [100799399 Rev J](https://www.seagate.com/files/www-content/product-content/nas-fam/nas-hdd/en-us/docs/100799399j.pdf) reuse ST3000VN000/ST4000VN000 across different disk-count designs; omit conflicting watts, retain basic states. DS1789-5 idle conflicts with the manual for ST6000VN0021/ST8000VN0002; standby/sleep agree. ST4000VN003 has its own three-disk table. No RPM from latency. |
| Enterprise NAS | [standard 100762258 H](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/en-us/docs/100762258h.pdf) / [Rescue 100771866 H](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/en-us/docs/100771866h.pdf) and DS1841 establish Gen2 scopes. [v3 100780707 E](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/en-us/docs/100780707e.pdf) establishes ST8000NE0001 EPC. Shared base identifiers and standard/Rescue suffixes do not select generations automatically. Explicitly repeated manufacturer watt totals are retained instead of calculating different values from rounded current columns. |
| IronWolf Pro | Dedicated NE manuals 100844774 J, 100803998 G, 100803960 D, 100870485 C, 100851637 G, 100835984 D, 200403800 B and 100818529 C establish exact generations and EPC. v6 2 TB is excluded from the explicit 4/6/8 TB PowerChoice claim; supported C/Z timers can ship disabled. [206815300 Rev B, July 2025](https://www.seagate.com/content/dam/seagate/assets/products/nas-drives/ironwolf-pro-hard-drive/files/Seagate_IronWolf_Pro_SATA_Product_Manual_24-20-16-12TB_206815300B.pdf) corrects the older NT model power table; [204502000 A](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/204502000a_Ironwolf_Pro_2-4-6-8-10.pdf) covers smaller NT001 models. [204482900 B](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/204482900b.pdf) distinguishes 20/22 TB, and [207967700 B](https://www.seagate.com/content/dam/seagate/assets/products/nas-drives/ironwolf-pro-hard-drive/files/Seagate_IronWolf_Pro_SATA_Product_Manual_32-30-28-24TB_207967700B.pdf) covers the exact HAMR generation. Factory timers never establish current enablement. |
| WD Red / Plus / Pro | Exact suffixes and catalog revisions matter. Red Plus AA06 footnote explicitly establishes physical 7200 RPM for selected models that may IDENTIFY as 5400. WD80EFZX watt tables conflict across Red A05/A07 and Plus AA06: retain physical RPM/basic states only. WD8001FFWX conflicts across Pro A05/A10, including RPM class; notes-only explanation is excluded from research counts. WD101KFBX and WD102KFBX are distinct. The older source index includes two 2.5-inch NAS models researched before the desktop-only priority; do not generalize them to 3.5-inch models. |
| Deskstar NAS | R5/R6 distinguish HDN724040ALE640 from HDN726040ALE614 and their 6.9/7.3 W idle values. APM capability for two exact models is established by linked operator submissions, not a family-wide inference; “disabled” establishes available capability. Do not extend captures to newly covered models or copy owner/host information. |
| Toshiba N300 / MN | [full N300 PDF](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/pdf/N300_Data_Sheet.pdf) adds operating/Idle-A/standby rows missing from short summaries. HDWG740 uses UZSVC, not UZSVA; Pro UZSVB and unmatched new generations do not inherit data. MN air filename r7 has a Rev 08 cover; MN helium, HDD-MNENF and the N300 May 2026 leaflet establish separate MN04/MN06/MN07/MN08/MN10 scopes. No command capability from marketing or nearby capacities. |
| Synology HAT3300 | Product specifications list exact capacities/RPM/watts. Upstream classifies these models under IronWolf; preserve model-specific data without inferring an underlying OEM mechanism, EPC capability or family-wide equivalence. |

## Enterprise and refurbished-drive findings

| Family / source set | Interpretation retained |
| --- | --- |
| Exos / Enterprise Capacity | Exact SATA cover/model tables control scope even where upstream groups SAS together. Standard, SED/FIPS and PowerBalance variants stay separate. Encryption adds controller draw; do not copy or arithmetically adjust standard-model watts. EPC A/B full speed, C reduced, Z stopped and Y reserved are established per manual, not universally by branding. |
| Exos X12/X14/X18/X22 | 100828036 C, 100835941 E, 100865854 D and 203812000 A establish separate generation tables. The X22 SAS manual is exclusion evidence, not a SATA power source. Use later dedicated tables where a coherent model-specific block supersedes catalog aggregates. |
| Exos X24 | [205194300 Rev C, November 2023](https://www.seagate.com/content/dam/seagate/assets/support/internal-hard-drive/enterprise-hard-drives/exos-x24/_shared/files/Seagate_EXOS24_CMR_ISE_SED%2810-12-16-20-24TB%29_Rev-C.pdf), tables 6–8, is final rather than the initial draft. 12 TB Idle_A and 16 TB standby have inconsistent watt/current columns: omit those values instead of choosing which column is wrong. SED numerical scopes are excluded despite earlier shared headings. |
| Exos 7E10 / v4/v5/v6 / 7E2/7E8 | Manuals listed below identify distinct air/helium, native-512, security and PowerBalance scopes. Corrected v5 Idle_C/6 TB tables and v5.1 advanced-idle rows matter. Factory C timers differ across sizes/generations; no universal 4-minute default. Neither SED nor PowerBalance inherits ordinary standard-model watts. |
| Exos M | [210048100 Rev E, December 2025](https://www.seagate.com/content/dam/seagate/assets/support/internal-hard-drives/enterprise-hard-drives/exos-m/_shared/files/Seagate_Exos_SATA_Product_Manual_32-30-28-24TB_210048100E.pdf) gives separate capacity/security applicability. Inconsistent idle rows remain omitted. Unsupported original-generation assumptions are not used for recertified identifiers. |
| Exos recertified …C | [expanded five-page catalog](https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/exos-recertified/exos-recertified-1--en_US.pdf), pp.2–4, establishes exact reachable 16/20/22/24/26/28 TB C codes, 7200 RPM and 7.2 W Idle_A. The 10.5 W random-read figure is a maximum, not typical ACTIVE. No generic IDLE, command-capability or original Exos-generation inference. Required upstream -3..103 suffix is preserved. |
| SkyHawk AI | 100827599 D/G and 100855892 E establish overlapping exact models. ST10000VE0008/ST12000VE0008 have conflicting 1.05–1.17 W standby values; preserve coherent idle/EPC rows without selecting a standby/sleep value. Ordinary SkyHawk SMR internal low-power idle does not prove reduced-RPM EPC. |
| Constellation CS / Terascale | 100695091 D plus DS1767 establishes 1–3 TB CS at 7200 RPM. 100724268 E plus DS1793 establishes the exact 4 TB Terascale pair at 5900 RPM despite upstream's CS label. Both document EPC but no advanced watt totals are calculated from rail currents. Constellation ES.3 separately excludes SED power sharing. |
| Archive / Exos 5E8 / Desktop HDD.15 | Archive generations and 5E8 retain their own scope and basic/EPC evidence. Upper-bound standby/sleep figures are not point estimates. ST4000DM000 overlaps 100710254 G and 100799391 E with conflicting power blocks; retain basic states without an arbitrary watt block or inferred RPM. |
| HGST/WD modern Ultrastar | [HC310](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc300-series/product-manual-ultrastar-dc-hc310-sata-oem-spec.pdf), HC320/330/530/550/555/560-B/570/580 and He8/He10/He12 manuals establish exact security/pin/sector variants. APM and EPC are mutually exclusive, not simultaneously active. APM can permit reduced RPM while a coarse report says active/idle: precise A/B/C/Y/Z mappings do not promote coarse ACTIVE/IDLE confidence. Y can rotate while Z stops. Background work may pause timers; CHECK POWER MODE itself does not universally reset them. See [ATA APM levels by drive model](2026-12-25-ata-apm-research.md) for the level tables. |
| HC560 A/B and newer HC power | HC560 catalog distinguishes A and B. Its A generation remains catalog-only; Idle_A is not generic IDLE. B-generation table 12 supplies deeper-state watts; operating rows with suspect text transcription are not substituted for the independent catalog workload. HC570/580 normal Idle_0 and Idle_A are independently documented even when equal. Different active workloads are not averaged. |
| OEM Ultrastar …601/604 | Manufacturer platform compatibility matrices confirm exact HC520/530/550/560/570 codes. Those receive documented RPM only; legacy-pin/manual watts and command capabilities are not copied. A nomenclature decoder alone does not prove a model exists. Older matrix reproductions are needed where a rolling manufacturer URL now contains a different inventory. |
| 7K3000 / 7K4000 / MegaScale | Older manuals make IDLE_C full-speed low-power idle, unlike newer HC reduced-RPM C. MegaScale normal spindle is explicitly 5700 RPM, reduced Y 4920 RPM; A is unsupported. Coarse standby remains unverified where the manual only documents coarse command returns. 7K3000 has conflicting example feature bits and numerical reduced-speed descriptions: retain the supported semantics, not invented RPM/EPC conclusions. |
| HA210 / 7K2 / 7K6000 | Exact SATA models have their own format/security tables. HA210 C and Y differ in allowed recovery current. 7K6000 512n watts differ from 512e/4Kn even at equal capacity. Sleep watts are not inferred where absent, and precise mode evidence does not resolve coarse report ambiguity. |
| Toshiba MG / MD04 | MG03 maximum 11.3 W and MD04 typical 11.3 W are different kinds of measurement. Unnamed low-power idle is not generic IDLE. MG SATA/SAS, A/E/Y suffixes and successive MG08/MG09/MG10 generations need their own tables; storage-page headings/metadata sometimes name unrelated products. N suffixes, sanitization options and supported sizes follow the exact source, not generic suffix decoding. |
| WD Re / Se / Gold / He6 | Catalog-only values do not establish APM/EPC or precise state maps. Preserve exact model/capacity tables; He6 5 W is explicitly Idle_A, not generic IDLE, and SAS watts differ. Gold catalog revisions and Red/Gold/Ultrastar branding do not establish cross-family equivalence. |

## Matching and remaining uncertainty

The curated `matches` list now addresses the documented gaps from
[issue #511](https://github.com/justo/spinwatch/issues/511). It precedes upstream
without rewriting the imported YAML. Overlays still intersect each selected
family regex; unlisted models preserve upstream order and defaults. The build
and portable tally use the same merge function. Matching tests cover exact
identifiers, supported prefix/packaging forms and neighbouring interface,
security and generation exclusions. Remove a local correction only after an
upstream refresh provides the same recognition and precedence.

- WD Blue WD80EAAZ now precedes the legacy Caviar prefix collision; WD100EAGZ
  and WD120EAGZ receive their separate March 2025 catalog rows. Numeric power
  does not establish APM/EPC or precise state mappings.
- Detailed X300 tables now apply to HDWR62C/62A/51G/51E/51C/51A/71A/780/760/740/160,
  including their documented UZSVA part numbers. Operating, Idle-A and standby
  remain separate; no generic IDLE, sleep or capability claim is added. The
  detailed PDF supplies a coherent workload table where older HTML/US platform
  rows differ; those values are not averaged or transferred across model codes.
- HDWD320 uses its own P300 SMR 7200 RPM row, distinct from 5400 RPM HDWD220.
  ST1000DM014 uses the shared exact-model table in 100817550 Rev N alongside
  ST2000DM008; internal low-power idle is still not generic IDLE or EPC IDLE_C.
- Previously unreachable HDWG460, WD11PURZ and Exos ST6000NM023A/027A profiles
  become reachable. The Exos SED code keeps RPM/state information without
  non-SED watts. HDWG51A gets its own detailed N300 row, not HDWG71A's table.

Additional primary-source decisions for the NAS and Pro matching additions:

| Scope | Source and interpretation |
| --- | --- |
| ST18000VN000 | [202994800 Rev A, December 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/202994800a.pdf), pp.5, 10, 12–13: 7200 RPM; normal idle and distinct EPC rows; A/B full RPM, C reduced and Z stopped. Factory timer values describe the defaults. The operating estimate uses the four typical rows in table 2. |
| MN09ACA18T/16T/14T/12T | [MN09 manual Rev 01, September 2023](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/cHDD-MN09-Product-Manual_r1.pdf), p.1: 18/16 TB share the merged 7.48 W operating / 4.14 W active-idle columns; 14 TB uses 7.38/3.77 and 12 TB 6.85/3.30. All 7200 RPM. Active-idle labels and supported ATA command names alone do not establish precise report mappings or APM/EPC. |
| MN11ACA22TS | [N300 EMEA April 2026](https://www.toshiba-storage.com/wp/wp-content/uploads/2024/11/TOSHIBA_Datasheet_N300_EN_2026-04_accessible.pdf), p.2, explicitly identifies this bulk code with 7200 RPM and 7.62 W operating / 4.35 W active idle. Do not substitute HDWG62C operating watts or invent a suffixless MN11 alias. |
| HDN724040ALE640 | [TweakTown 4 TB review](https://www.tweaktown.com/reviews/6267/hgst-deskstar-nas-4tb-3-5-inch-consumer-hdd-review/index.html) reports 8.8 W for random I/O and 9.2 W for sequential I/O, sampled once per second for three minutes per workload. Use the random workload for ACTIVE and retain the manufacturer’s 6.9 W idle figure. Standby and sleep remain unverified. |
| HDN721010ALE604 | [Deskstar NAS R6, June 2017](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/deskstar-nas/data-sheet-deskstar-nas-internal-drive-kit.pdf), p.2: exact 10 TB code, 7200 RPM and 5.1 W average idle. No transferred owner observation, active/standby watts or APM capability. |
| Gold WD242/203/202/142/122/103KRYZ | [January 2025 brief](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-gold/product-brief-wd-gold-hdd.pdf), pp.2–3: separate 7200 RPM model rows. Neither capacity nor branding supplies missing capabilities. Normal/Idle-A catalog values remain separate from unverified physical-state maps. |
| HC570 WUH722222ALE6L1 | [Rev 1.3, February 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc570-sata-oem-spec.pdf) explicitly covers L1 and L4 on its cover; table 12 and the operating-mode sections apply to both. Security, interface and OEM ALE604 codes retain separate scopes. Coarse idle remains ambiguous despite precise C/Y reduced-RPM data. |
| BarraCuda Pro Gen.10 ST8000DM008/6000DM006/4000DM008/2000DM012 | [100844557 Rev B, April 2020](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100844557b.pdf), pp.5, 10–12, 15–16, 27: exact standard SATA codes, 7200 RPM and EPC A/B full RPM, C reduced, Z stopped. Separate power rows for 8/6, 4 and 2 TB. The 2 TB normal-idle watts conflict with printed supply currents, so omit that point estimate; retain named advanced rows. The typical operating measurements are in tables 2–4. |
| BarraCuda Pro Gen.2 ST14000DM001/12000DM001/10000DM001 | [100835983 Rev B, April 2020](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100835983b.pdf), pp.5, 12, 14–16: all three exact models share a 7200 RPM EPC generation and reference table. Sleep is independently 1.35 W versus 1.17 W standby. Table 6 provides the four typical operating measurements. Older DM0004/DM0007 profiles use separate tables. |

Unresolved revision conflicts still need an applicability discriminator or real
observation, with reasoning in the PR. Manufacturer data never substitutes for
a captured hardware-output fixture.

## Source index

Sources below were consulted during this collection, including older revisions,
corroborating catalogs, exclusion documents and manufacturer-authored mirrors.
Earlier evidence also remains in [PR #494](https://github.com/justo/spinwatch/pull/494)
and git history; this index records the sources retained in the research notebook.
They are not all interchangeable authority for current values. Revision-specific
decisions above and the YAML model scopes take precedence over a catalog heading.
Follow a document's actual cover/revision if its live URL changes. Where an
undated document was read, November 2026 is an access date, not a publication date.

### Seagate

- [DS1904-9, July 2017 sheet](https://www.seagate.com/www-content/datasheets/pdfs/ironwolf-12tbDS1904-9-1707US-en_US.pdf)
- [DS1904-15, April 2020 sheet](https://www.seagate.com/www-content/datasheets/pdfs/ironwolf-16tb-DS1904-15-2004US-en_US.pdf)
- [100865854 Rev D](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x18-channel/_shared/en-us/docs/100865854d.pdf)
- [dedicated ST8000VN004 manual 100844482 Rev F, March 2021](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100844482f.pdf)
- [100871097 Rev A, December 2020](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100871097a.pdf)
- [100835908 Rev F, March 2021](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100835908f.pdf)
- [100818527 Rev E, April 2020](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100818527e.pdf)
- [ST6000VN001 manual 100856098 Rev A, July 2019](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100856098a.pdf)
- [Exos X22 SATA manual 203812000 Rev A, September 2022](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x22-channel/en-us/docs/203812000a.pdf)
- [The separate SAS manual 203811900 Rev A](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x22-channel/en-us/docs/203811900a.pdf)
- [SkyHawk AI manual 100827599 Rev D, November 2019](https://www.seagate.com/www-content/product-content/skyhawk/en-us/docs/100827599d.pdf)
- [Rev G, March 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/skyhawk/en-us/docs/100827599g.pdf)
- [100855892 Rev E, March 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/skyhawk/en-us/docs/100855892e.pdf)
- [205194300 Rev C, November 2023](https://www.seagate.com/content/dam/seagate/assets/support/internal-hard-drive/enterprise-hard-drives/exos-x24/_shared/files/Seagate_EXOS24_CMR_ISE_SED%2810-12-16-20-24TB%29_Rev-C.pdf)
- [Seagate NAS HDD manual 100724684 Rev M, May 2019](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/nas-fam/nas-hdd/en-us/docs/100724684m.pdf)
- [NAS and NAS +Rescue manual 100799399 Rev J, May 2019](https://www.seagate.com/files/www-content/product-content/nas-fam/nas-hdd/en-us/docs/100799399j.pdf)
- [Seagate NAS HDD catalog DS1789-5, October 2015](https://www.seagate.com/files/www-content/datasheets/pdfs/nas-hdd-8tb-ds1789-5-1510DS1789-5-1510CA-en_CA.pdf)
- [IronWolf Pro 100844774 Rev J, October 2022](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100844774j.pdf)
- [100762258 Rev H, February 2016](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/en-us/docs/100762258h.pdf)
- [100771866 Rev H, February 2016](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/en-us/docs/100771866h.pdf)
- [DS1841.2-1501GB, January 2015](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/_shared/docs/enterprise-nas-hdd-ds1841-2-1501gb.pdf)
- [Enterprise NAS v3 100780707 Rev E, November 2017](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprisenas-hdd/en-us/docs/100780707e.pdf)
- [100803998 Rev D, November 2016](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100803998d.pdf)
- [100803960 Rev D, October 2017](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100803960d.pdf)
- [100870485 Rev C, March 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100870485c.pdf)
- [100851637 Rev G, March 2021](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/100851637g.pdf)
- [100835984 Rev D, March 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100835984d.pdf)
- [206815300 Rev A, December 2023](https://www.seagate.com/content/dam/seagate/assets/products/nas-drives/ironwolf-pro-hard-drive/files/206815300a_Ironwolf_Pro_12-16-20-24.pdf)
- [206815300 Rev B, July 2025](https://www.seagate.com/content/dam/seagate/assets/products/nas-drives/ironwolf-pro-hard-drive/files/Seagate_IronWolf_Pro_SATA_Product_Manual_24-20-16-12TB_206815300B.pdf)
- [207967700 Rev B, May 2025](https://www.seagate.com/content/dam/seagate/assets/products/nas-drives/ironwolf-pro-hard-drive/files/Seagate_IronWolf_Pro_SATA_Product_Manual_32-30-28-24TB_207967700B.pdf)
- [204482900 Rev B, January 2023](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/204482900b.pdf)
- [100803998 Rev G, February 2018](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100803998g.pdf)
- [DS1914-7, July 2018](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/datasheets/pdfs/ironwolf-pro-14tb-DS1914-7-1807US-en_US.pdf)
- [DS1914-9, April 2019](https://www.seagate.com/www-content/datasheets/pdfs/ironwolf-pro-14tb-DS1914-9-1904US-en_US.pdf)
- [200403800 Rev B, March 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/200403800b.pdf)
- [100818529 Rev C, December 2017](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100818529c.pdf)
- [204502000 Rev A, September 2022](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/204502000a_Ironwolf_Pro_2-4-6-8-10.pdf)
- [DS2129.4-2311US, November 2023](https://www.seagate.com/content/dam/seagate/en_au/content-fragments/products/datasheets/ironwolf-pro-12tb/ironwolf-pro-20tb-DS2129-4-2311US-en_AU.pdf)
- [100807039 Rev U, March 2023](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100807039u.pdf)
- [DS1904.21-2207US, July 2022, Canadian English](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/datasheets/pdfs/ironwolf-18tb-DS1904-21-2207US-en_CA.pdf)
- [DS1904.23-2509US, September 2025](https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/ironwolf-12tb/ironwolf-16tb-DS1904-23-2509US-en_US.pdf)
- [200332900 Rev B, March 2021](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/200332900b.pdf)
- [Exos X12 100828036 Rev C, April 2020](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-v7/_shared/docs/100828036c.pdf)
- [Exos X14 100835941 Rev E, April 2020](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x-14/en-us/docs/100835941e.pdf)
- [IronWolf DS1904.4-1608US, August 2016](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/files/ironwolf-ds1904-4-1608us.pdf)
- [100807039 Rev C, December 2016](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/100807039c.pdf)
- [200440800 Rev F, April2022](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-7e10/_shared/docs/200440800f.pdf)
- [201473600 Rev E, January2022](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-7e10/_shared/docs/201473600e.pdf)
- [100818004 RevD, April2020](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100818004d.pdf)
- [100804071 RevE, January2018](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804071e.pdf)
- [100811076 RevE, November2017, v6](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100811076e.pdf)
- [100804841 RevD, May2019, Gen1](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804841d.pdf)
- [Canada supportpage](https://www.seagate.com/ca/en/support/internal-hard-drives/desktop-hard-drives/barracuda-pro-3-5/)
- [Enterprise Capacity v4 SATA 100740544 Rev J](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/constellation-es-4/en-us/docs/100740544j.pdf)
- [Enterprise Capacity v6 SATA 100791104 Rev E](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100791104e.pdf)
- [Exos security-type power audit — supersedes earlier shared SED numeric scopes — exos-x24-DS2080-2307US-en_US.pdf](https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/exos-x24/exos-x24-DS2080-2307US-en_US.pdf)
- [Exos M SATA 210048100 Rev E, December 2025](https://www.seagate.com/content/dam/seagate/assets/support/internal-hard-drives/enterprise-hard-drives/exos-m/_shared/files/Seagate_Exos_SATA_Product_Manual_32-30-28-24TB_210048100E.pdf)
- [Constellation ES.3 100671511 Rev F](https://www.seagate.com/files/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/constellation-es-3/en-us/docs/100671511f.pdf)
- [Enterprise Capacity v5 100780701 Rev G, November 2017](https://www.seagate.com/files/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/constellation-es-4/en-us/docs/100780701g.pdf)
- [Enterprise Capacity v5 air 100788390 Rev F, April 2018](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100788390f.pdf)
- [Exos 7E8 100827323 Rev B, October 2017](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100827323b.pdf)
- [Enterprise Capacity v5.1 100805922 Rev D, February 2018](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100805922d.pdf)
- [Exos 7E2 100827316 Rev B, October 2017](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd/enterprise-capacity-3-5-hdd/en-us/docs/100827316b.pdf)
- [Exos 5E8 100827317 Rev B](https://www.seagate.com/www-content/product-content/hdd-fam/seagate-archive-hdd/en-us/docs/100827317b.pdf)
- [Archive generations and Exos 5E8 — exos-5e8DS1954-2-1712US-en_US.pdf](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/datasheets/pdfs/exos-5e8DS1954-2-1712US-en_US.pdf)
- [Archive HDD 100757960 Rev J](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/hdd-fam/seagate-archive-hdd/en-us/docs/100757960j.pdf)
- [Archive generations and Exos 5E8 — archive-hdd-ds1834-5c-1508us.pdf](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/hdd-fam/seagate-archive-hdd/en-us/docs/archive-hdd-ds1834-5c-1508us.pdf)
- [Constellation CS 100695091 Rev D, May 2013](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/constellation-cs/en-us/docs/100695091d.pdf)
- [Constellation CS, Terascale and Desktop HDD.15 — constellation-cs-data-sheet-ds1767-1-1210us.pdf](https://www.seagate.com/files/www-content/product-content/constellation-fam/constellation-cs/en-us/docs/constellation-cs-data-sheet-ds1767-1-1210us.pdf)
- [Terascale HDD 100724268 Rev E, August 2014](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/terascale-hdd/en-us/docs/100724268e.pdf)
- [Constellation CS, Terascale and Desktop HDD.15 — terascale-hdd-data-sheet-ds1793-1-1306us.pdf](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/constellation-fam/constellation-cs/en-us/docs/terascale-hdd-data-sheet-ds1793-1-1306us.pdf)
- [Constellation CS, Terascale and Desktop HDD.15 — ](https://www.seagate.com/support/internal-hard-drives/enterprise-hard-drives/terascale-hdd/)
- [Desktop HDD.15 100710254 Rev G, January 2015](https://www.seagate.com/www-content/product-content/desktop-hdd-fam/en-us/docs/100710254g.pdf)
- [Desktop HDD.15 100799391 Rev E, May 2019](https://www.seagate.com/files/www-content/product-content/desktop-hdd-fam/en-us/docs/100799391e.pdf)
- [Exos recertified expanded catalog, five pages (undated)](https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/exos-recertified/exos-recertified-1--en_US.pdf)
- [203193700RevA, October2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/support-content/internal-products/desktop%20hard/firecuda-hdd/_shared/files/203193700a.pdf)
- [DS2089-1-2112US catalog](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/datasheets/pdfs/firecuda-hdd-DS2089-1-2112US-en_US.pdf)
- [100804185RevE, coverMay2019](https://www.seagate.com/www-content/product-content/firecuda-family/firecuda/en-us/docs/100804185e.pdf)
- [RevA July2016](https://www.seagate.com/files/www-content/support-content/internal-products/laptop-hard-drives/firecuda-2-5/100804185a.pdf)
- [100817550RevN, March2023](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100817550n.pdf)
- [210203200 RevA, March2025](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/Seagate_BarraCuda_SATA_Product_Manual_210203200.pdf)
- [US support inventory](https://www.seagate.com/support/internal-hard-drives/desktop-hard-drives/barracuda-3-5/)
- [DS17-1-2501US](https://www.seagate.com/content/dam/seagate/en/content-fragments/products/datasheets/barracuda-3-5-hdd/barracuda-3-5-hdd-DS17-1-2501US-en_US.pdf)
- [100804656 RevE, April2018](https://www.seagate.com/files/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804656e.pdf)
- [100804187 RevF, November2017](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804187f.pdf)

### WD / HGST / Hitachi

- [HGST 2014 Deskstar NAS sheet, reproduced by Newegg](https://promotions.neweggbusiness.com/b2b/HGST/15-1756/images/ds_nas_spec.pdf)
- [HGST Deskstar NAS R5, December 2016, reproduced sheet](https://gzhls.at/blob/ldb/8/a/d/0/4c0d3fca373326915cef371b2f1ca16806f0.pdf)
- [WD-hosted Deskstar NAS R6, June 2017](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/deskstar-nas/data-sheet-deskstar-nas-internal-drive-kit.pdf)
- [HC310 revision 1.92, 2025-09-30](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc300-series/product-manual-ultrastar-dc-hc310-sata-oem-spec.pdf). Tables 15–17 cover the 6 TB and 4 TB 4K designs and the shared 2 TB and 4 TB 512n design. Use Table 17's explicit 5.2 W Idle_0 for both 512n capacities. The 2 TB efficiency row on the following page repeats the 4 TB watts per GB and would give a different result.
- [HC320 revision 1.3, 2018-09-18](https://gzhls.at/blob/ldb/e/1/d/6/d7a170da6d9cba304e6ebda5b734cbb110c9.pdf). Table 14 covers the 8 TB SATA 4K design including HUS728T8TALN6L4. The [2018 data sheet](https://bluechip.de/media/b7/85/d2/1742891736/Datenblatt_77242.pdf) also lists this 4Kn part. Both links are mirrors.
- [HC330 revision 1.6, 2019-10-11](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc300-series/product-manual-ultrastar-dc-hc330-sata-oem-spec.pdf)
- [HC530 revision 1.4, 2024-02-26](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc530-sata-oem-spec.pdf). Both cover models use Table 14, including the distinction between Idle_0 (5.4 W) and Idle_A (5.5 W).
- [HC550 revision 1.7, 2024-02-26](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc550-sata-oem-spec.pdf)
- [Hitachi Ultrastar/Deskstar 7K3000 SATA OEM specification, revision 1.3, 2011-08-24, reproduced manufacturer manual](https://ftp.hydata.com/Downloads/scsitools/scsitools.DRT/Resources/LOD_FactoryMadeLOD-Files/HGST/Ultrastar7K3000-HUS7230/Ultrastar-7k3000-SATA-Product-Manual.pdf)
- [HGST Ultrastar 7K4000 SATA OEM specification revision 1.1, 2012-04-01, reproduced manufacturer manual](https://ftp.hydata.com/Downloads/scsitools/scsitools.DRT/Resources/LOD_FactoryMadeLOD-Files/HGST/Ultrastar7K4000-HUS7240/Ultrastar-7k4000-SATA-Product-Manual.pdf)
- [Toshiba N300 Data Sheet, seven-page PDF](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/pdf/N300_Data_Sheet.pdf)
- [SATA OEM manual, Rev 2.2, 26 February 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc560-sata-oem-spec.pdf)
- [HC560 data sheet D018-000383-AA02, July 2022](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/data-sheet-ultrastar-dc-hc560.pdf)
- [HC570 Rev 1.3, 26 February 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc570-sata-oem-spec.pdf)
- [HC580 Rev 2.1, 5 April 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc580-sata-oem-spec.pdf)
- [HC570 D018-000537-AA01, August 2022](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/data-sheet-ultrastar-dc-hc570.pdf)
- [HC580 sheet, July 2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/data-sheet-ultrastar-dc-hc580.pdf)
- [WD Gold product brief, January 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-gold/product-brief-wd-gold-hdd.pdf)
- [HGST He8 SATA OEM specification Rev1.6, 11March2016, Geizhals PDF mirror](https://gzhls.at/blob/ldb/2/a/e/0/b7208c5e64172ff9d1c0863edb746e5a0f55.pdf)
- [the manufacturer's original copy](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-he8-sata.pdf)
- [WD HC510/He10 SATA OEM specification Rev2.1, 1May2018, Geizhals PDF mirror](https://gzhls.at/blob/ldb/a/d/8/8/fad84340ce8e8019e5c1e6e1b649a9dad9d3.pdf)
- [HGST He10 data sheet DS42-EN-US-0216-02, February2016, Manuals+ reproduction](https://manuals.plus/m/270e9128a2561feaf87fd30da0d87a5c95765168b237f4e9ba0135c13fd74064)
- [WD HC520/He12 SATA OEM specification Rev1.2, 1May2018, Manuals+ PDF reproduction](https://manuals.plus/m/b57b2c7f3bc7f5b2b38ff848c902a855b355479b6bd8502ffc392f44ca0f3156.pdf)
- [Red Plus D018-000323-AA06, August 2022 (Hypertec reproduction)](https://www.hypertec.co.uk/documents/mmo_101630121_1664211426_1067_3170.pdf)
- [Red Plus D018-000323-AA06, August 2022 (second Hypertec copy)](https://www.hypertec.co.uk/documents/mmo_101630114_1664210059_6757_27230.pdf)
- [Red Pro 2879-800022-A02, July 2015 (manufacturer-authored reproduction)](https://www.unikeyic.com/media/datasheet/1a/3e/861d/1a/78e66a60f92c5145f388460e3b641461.pdf)
- [Red Pro 2879-800022-A05, October 2016 (manufacturer-authored reproduction)](https://www.bhphotovideo.com/lit_files/305638.pdf)
- [Red Pro 2879-800022-A10, November 2018 (manufacturer-authored reproduction)](https://docs.rs-online.com/552e/0900766b816b6aa7.pdf)
- [Red Pro 2879-800022-A01, 2014 (manufacturer-authored reproduction)](https://device.report/m/e41a6dea790bde215bf939c6d9e54da0ec68d9a99cf59d35937a547b75d6f419)
- [HC320 SATA OEM Rev 1.3, September 2018 (manufacturer-authored reproduction)](https://gzhls.at/blob/ldb/e/1/d/6/d7a170da6d9cba304e6ebda5b734cbb110c9.pdf)
- [Red 2879-800002-A05, March 2016 (manufacturer-authored reproduction)](https://www.computershopping.com.ar/PDF/Productos/HD-WD-RED.pdf)
- [Red 2879-800002-A07, May 2017 (manufacturer-authored reproduction)](https://images-na.ssl-images-amazon.com/images/I/91k53VhXX6S.pdf)
- [HC555 SATA OEM Rev 2.6, December 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/product-manual-ultrastar-dc-hc555-sata.pdf)
- [Further continuation — HC555, HC330 and HC530 — brochure-dc-enterprise-storage-solutions.pdf](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/collateral/brochure/brochure-dc-enterprise-storage-solutions.pdf)
- [7K6000 512e/4Kn OEM Rev 1.3, April 2015 (manufacturer-authored reproduction)](https://datasheet.datasheetarchive.com/originals/crawler/hgst.com/530abefedc0f60825673958998ee78bc.pdf)
- [Further enterprise research — Exos M, Constellation ES.3 and 7K6000 — product-manual-ultrastar-7k6000-sata-oem-spec.pdf](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sata-series/product-manual-ultrastar-7k6000-sata-oem-spec.pdf)
- [7K6000 512n OEM Rev 1.0, August 2015 (manufacturer-authored reproduction)](https://gzhls.at/blob/ldb/4/f/c/1/420c4f94c8f49eca495149ef25a68eb8e454.pdf)
- [He6 DSUSHE6013EN-06, August 2015 (manufacturer-authored reproduction)](https://gzhls.at/blob/ldb/6/a/b/7/940374d2a77feddcb09f93036010848a4a87.pdf)
- [WD Re and Se enterprise NAS models — data-sheet-wd-re.pdf](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/wd/product/internal-storage/wd-re/data-sheet-wd-re.pdf)
- [WD Re and Se enterprise NAS models — wd-se-specsheet.pdf](https://cdn.blueally.com/datastoreworks/datasheets/hard-drives/wd-se-specsheet.pdf)
- [WD Re and Se enterprise NAS models — Western_Digital-1473223787-SpecSheet_FRA_2879-800042.pdf](https://media.flixcar.com/f360cdn/Western_Digital-1473223787-SpecSheet_FRA_2879-800042.pdf)
- [HA210/7K2 SATA technical reference Rev 1.2, May 2018](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-sas-series/product-manual-ultrastar-dc-ha210.pdf)
- [MegaScale 4000 OEM Rev 1.0, September 2012](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/megascale-4000-series/product-manual-megascale-4000.pdf)
- [MegaScale DC 4000.B OEM Rev 1.0, October 2013](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/hgst/megascale-4000-series/product-manual-megascale-dc-4000-b.pdf)
- [Data102 compatibility matrix D018-000234-000 Rev 05, March 2022](https://icecat-content.ingrammicro.com/inishop/objects/mmo_89801497_1671091287_0335_9377.pdf)
- [Data102 3000 compatibility matrix D018-000824-000 Rev 05 (reproduction)](https://manuals.plus/m/39e8cbf44e6ae596dbef1e4da325246b977ee31c8deaab1a16acb157f392d364.pdf)
- [Data60 user guide D018-000227-000 Rev 08, November 2023 (reproduction)](https://manuals.plus/m/4b2426a0857266f68c8e53efef9c7e75e98b1a86a1a8a91776109c1ef67e43da)
- [target actual refurb-market model identifiers — data-sheet-ultrastar-dc-hc550.pdf](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/data-sheet-ultrastar-dc-hc550.pdf)
- [target actual refurb-market model identifiers — data-sheet-ultrastar-dc-hc530.pdf](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/data-sheet-ultrastar-dc-hc530.pdf)
- [target actual refurb-market model identifiers — data-sheet-ultrastar-dc-hc520.pdf](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/data-center-drives/ultrastar-dc-hc500-series/data-sheet-ultrastar-dc-hc520.pdf)
- [WD Blue 3.5-inch product brief, March 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-blue-hdd/product-brief-western-digital-wd-blue-pc-hdd.pdf)
- [WD Blue 2879-771436-A14, February 2019](https://www.alldatasheet.com/html-pdf/1977936/WESTERN/WD10EZEX/693/2/WD10EZEX.html)
- [WD_BLACK 3.5-inch Gaming HDD product brief, March2024](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-black-hdd/product-brief-western-digital-wd-black-pc-hdd.pdf)
- [desktop Black page](https://www.westerndigital.com/products/internal-drives/wd-black-desktop-sata-hdd?sku=WD8002FZBX)
- [2879-771434-A10,August2016](https://media.distrelec.com/Web/Downloads/_t/ds/WD_Black_eng_tds.pdf)
- [USretailerlisting](https://www.bhphotovideo.com/c/product/1159883-REG/wd_wd6001fzwx_6tb_wd_caviar_black.html/accessories)
- [Blue distribution sheet](https://advdownload.advantech.com/productfile/PIS/96HD1000G-ST-WD7K2/Product%20-%20Datasheet/96HD1000G-ST-WD7K2_datasheet20171214171529.PDF)
- [USretailerhistory](https://www.bhphotovideo.com/c/product/1196559-REG/wd_wd50ezrz_5tb_blue_3_5_hard.html)

### Toshiba

- [MG09 SATA product specification 440082104, revision 01, 2021-12-07](https://storage.toshiba.com/docs/enterprise-hdd-documents/spec-mg09aca18t_10tx-mg09acp18t_10tx-e01.pdf?Status=Master)
- [MG08 product manual revision 03, July 2021](https://storage.toshiba.com/docs/enterprise-hdd-documents/ehdd_mg08_product-manual_rev-3.pdf)
- [Toshiba MN conventional-air manual Rev 08, June 2021](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/cHDD-MN-Air-Product-Manual_r7.pdf)
- [MN helium manual Rev 01, August 2019](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/cHDD-MN-He-Product-Manual.pdf)
- [Toshiba MN leaflet HDD-MNENF, April 2023](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/HDD-MNENF.pdf)
- [Toshiba N300 EMEA data sheet, May 2026](https://www.toshiba-storage.com/wp/wp-content/uploads/2024/11/TOSHIBA-Datasheet-2026-N300-barrierfree-EN_180526.pdf)
- [manufacturer product page](https://www.toshiba-storage.com/products/toshiba-internal-hard-drives-n300/)
- [WD Gold 2579-810192-A00, September 2019](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/wd/product/internal-storage/wd-gold/data-sheet-wd-gold-hdd.pdf)
- [WD Discover Your Drive Q3 2023](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/mywd/download/discover-your-drive-en.pdf)
- [Toshiba MG07ACA Product Manual Rev02, November2020](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/eHDD-MG07ACA-Product-Manual_r2.pdf)
- [Toshiba MG08-D Product Manual](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/eHDD-MG08-D_Product-Manual_r0.pdf)
- [Toshiba MG10F Product Manual Rev00, November2023](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/MG10F-Product-Manual_rev.0.pdf)
- [MG10F product page](https://toshiba.semicon-storage.com/eu/storage/product/data-center-enterprise/cloud-scale-capacity/articles/mg10f-series.html)
- [MG04ACA Product Manual Rev0, copyright2015](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/eHDD-MG04ACA-Product-Manual.pdf)
- [MG04ACAxxxN Product Overview Rev01, January2018](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/eHDD-MG04ACAxxxN_product-overview.pdf)
- [MG05ACA800x Product Overview Rev00, copyright2017, manufacturer EOL copy](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product-archive/eHDD-MG05ACAxxx_product-overview_EOL.pdf)
- [MG06ACA Product Manual Rev02, September2017](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/eHDD-MG06ACA-Product-Manual.pdf)
- [MG10-D Product Manual Rev00, May2024](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/MG10D-Product-Manual_rev.0.pdf)
- [current model table](https://toshiba.semicon-storage.com/eu/storage/product/data-center-enterprise/enterprise-capacity/articles/mg10-d-series.html)
- [MG03ACA product overview Rev 01, copyright 2018](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product-archive/eHDD-MG03ACAxxx-Product-Overview.pdf)
- [MD04ACA product overview Rev 00, copyright 2016](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/cHDD_MD04ACAxxx_product-overview.pdf)
- [P300 Data Sheet](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/pdf/P300_Data_Sheet.pdf)
- [P300 manufacturer HTML table](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/p300.htm)
- [June2025 European P300 brief](https://www.toshiba-storage.com/wp/wp-content/uploads/2025/05/TOSHIBA-Datasheet-P300-barrierfree-EN.pdf)
- [X300 Data Sheet](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/pdf/X300_Data_Sheet.pdf)
- [X300 manufacturer HTML inventory](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/x300.htm)
- [X300 US product page](https://toshiba.semicon-storage.com/us/storage/product/internal-specialty/pc/articles/x300.html)
- [HDD-XSENC,2025](https://toshiba.semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/HDD-XSENC.pdf)
- [US support document 4015414, December 6, 2016](https://support.dynabook.com/support/viewContentDetail?contentId=4015414)
- [X300 2017 brochure reproduction](https://manuzoid.com/manuals/ErXRn-Toshiba%20HDWE140XZSTA%20User%20manual)
- [Desktop DT02 Rev 01, August 2020](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/DT02_Product_Manual_r1.pdf)
- [DT02 7200 RPM Rev 00, May 2022](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/internal-specialty/DT02_product_manual_7200rpm.pdf)
- [DT02 US desktop model inventory](https://storage.toshiba.com/internal-specialty-hdd/pc/dt02-series)
- [DT02 older US desktop product page](https://toshiba.semicon-storage.com/us/storage/product/internal-specialty/pc/articles/dt02aca-series.html)
- [DT02 7200 RPM US desktop product page](https://toshiba.semicon-storage.com/us/storage/product/internal-specialty/pc/articles/dt02aca7200rpm-series.html)

### Synology and public observations

- [HDN724040ALE640, MJAOA5E0, smartmontools submission, 2014-11-21](https://sourceforge.net/p/smartmontools/mailman/message/33072290/)
- [iXBT Deskstar NAS review, 2015-09-23](https://www.ixbt.com/storage/nashdd-hgstdeskstarnas.shtml). For HDN724040ALE640 the drive-only rail measurements labelled “Сон” give 151 mA at 5 V and 0 mA at 12 V, or 0.76 W. The motor appears stopped. The review supplies neither an ATA command nor a power-mode reply. Keep that number in the notes, outside automatic Standby and Sleep pricing. The published 6.9 W idle figure does not specify Idle A.
- [HDN726060ALE614, APGNW7JH, smartmontools submission, May 2017](https://www.mail-archive.com/smartmontools-database%40lists.sourceforge.net/msg01413.html)
- [SourceForge submission](https://sourceforge.net/p/smartmontools/mailman/message/35827805/)
- [HAT3300-2T Japanese product specification, April 23, 2026](https://global.download.synology.com/download/Document/Hardware/ProductSpec/Hard%20Drives/24-year/HAT3300-2T/jpn/Product_Spec_HAT3300-2T_jpn.pdf)
- [HAT3300-4T English product specification, April 23, 2026](https://global.download.synology.com/download/Document/Hardware/ProductSpec/Hard%20Drives/23-year/HAT3300-4T/enu/Product_Spec_HAT3300-4T_enu.pdf)
- [HAT3300-6T English product specification, April 23, 2026](https://global.download.synology.com/download/Document/Hardware/ProductSpec/Hard%20Drives/23-year/HAT3300-6T/enu/Product_Spec_HAT3300-6T_enu.pdf)
- [HAT3300-12T English product specification, January 10, 2024](https://global.download.synology.com/download/Document/Hardware/ProductSpec/Hard%20Drives/23-year/HAT3300-12T/enu/Product_Spec_HAT3300-12T_enu.pdf)

### Earlier PR source references

These initial references were retained from the PR source inventory when the
research record was consolidated. Later model-specific corrections above still
apply; an earlier shared table does not override a later security/generation audit.

- [WD Red Plus data sheet, September 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-red-plus-hdd/data-sheet-western-digital-wd-red-plus-hdd.pdf)
- [WD Red NAS data sheet, French edition, 2019](https://documents.westerndigital.com/content/dam/doc-library/fr_fr/assets/public/wd/product/internal-storage/wd-red/data-sheet-wd-red.pdf)
- [WD Red product brief, September 2023](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-red-hdd/product-brief-western-digital-wd-red-hdd.pdf)
- [WD Red Pro data sheet, January 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-red-pro-hdd/data-sheet-wd-red-pro-hdd.pdf)
- [WD Purple data sheet, November 2025](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/product/internal-drives/wd-purple-hdd/data-sheet-wd-purple-hdd.pdf)
- [Seagate 100807039 Rev K](https://www.seagate.com/files/www-content/product-content/ironwolf/en-us/docs/100807039k.pdf)
- [Seagate 202989100 Rev A, December 2021](https://www.seagate.com/www-content/product-content/ironwolf/en-us/docs/202989100a.pdf)
- [Seagate 204570100 Rev A, September 2022](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/ironwolf/en-us/docs/204570100a_Ironwolf_Pro_12-14-16-18.pdf). Table 2 gives ST18000NT001 average idle at 5.2 W, operating at 7.5 W and standby and sleep at 1 W. The PowerChoice section names Idle A, B and C without reporting their watts. The ST18000NE000 power table covers a different model.
- [Seagate 100845789 Rev F, September 2019](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/exos-x-16/en-us/docs/100845789f.pdf)
- [Seagate 200562700 Rev B, October 2021](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/enterprise-hdd-fam/exos-x20-channel/en-us/docs/200562700b.pdf)
- [Seagate 100840703 Rev K, November 2020](https://www.seagate.com/www-content/product-content/enterprise-hdd-fam/enterprise-capacity-3-5-hdd-10tb/_shared/docs/100840703k.pdf)
- [Seagate 100870481 Rev A, July 2020](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/skyhawk/en-us/docs/100870481a.pdf)
- [Seagate 100805918 Rev N](https://www.seagate.com/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100805918n.pdf)
- [Seagate 100804187 Rev H, May 2019](https://www.seagate.com/content/dam/seagate/migrated-assets/www-content/product-content/barracuda-fam/barracuda-new/en-us/docs/100804187h.pdf)
- [N300 specifications](https://www.canvio.jp/en/support/download/hdd/ot_ihdd/n300.htm)
- [MG09 manual Rev 01, December 2021](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/MG09_Product_Manual_rev.1.pdf)
- [manufacturer's capacity-labelled table](https://storage.toshiba.com/enterprise-hdd/cloud-scale-capacity/mg09-series)
- [MG10 overview Rev 02, November 2023](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/MG10-Product-Overview_rev.2.pdf)
- [MG11 overview Rev 00, August 2024](https://toshiba-semicon-storage.com/content/dam/toshiba-ss-v3/master/en/storage/product/data-center-enterprise/MG11-Product-Overview_rev.0.pdf)
