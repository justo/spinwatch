# SpinWatch examples

These examples use simulated activity on two pools, `archive` and `tank`.

## Frequent wakes

In **Processes**, sort by **Wakes** to see which jobs interrupt sleep most often.
Over 30 days, `rsync` woke `archive` 221 times. Switching to a nightly run
[cut rsync wakes from 76 to 7 per week](images/comparison.png).

![Processes ranked by wakes, with rsync first, followed by Samba and Nextcloud](images/process-wakes.png)

## Early standby

**Sleep inspection** compares the time since the last disk I/O with the
**HDD Standby** timer. On all 21 checks, `archive-1` went to sleep after
28–31 minutes despite a 60-minute timer. Its Advanced Power Management (APM)
setting lets the drive use its own timer.

![SpinWatch flags early standby and suggests trying APM level 128 in TrueNAS](images/early-standby.png)

## Power by drive model

**Drives** shows the wattage for each power state. Each drive in `archive`
uses 7.1 W at idle and 1.0 W in standby. An extra hour asleep instead of idle
saves an estimated 6.1 Wh per drive, or 18.3 Wh across the pool.

![The HGST Ultrastar 7K6000 power table shows 4.6 W at reduced RPM and 1.0 W in standby](images/drive-wattage.png)
