# `/sys/module` from inside the probe container (#439)

Captured from the VM rigs (#271) on 2026-11-07, 25.10.7 and 27.0.0-RC.1, with the probe
deployed by `infra/docker-compose.yml`. Each file is three readings of
`/sys/module/drivetemp` — on the host, inside `spinwatch-probe-1`, and the probe's
own `drivetemp_loaded` on `/info` — before, after `modprobe -r drivetemp` and after
`modprobe drivetemp`, then the container's `/sys` lines from its mountinfo. All
three agreed at every step: the container sees the host's module list.

`drivetemp-25.04.txt` is the same reading on 25.04.2.6, 2026-11-22 (#486), in the other
order: 25.04 does not load `drivetemp` at boot (nothing under `modules-load.d` names it, and
middleware reads temperatures through `smartctl`), so it starts unloaded. The probe ran
with a read-only `/sys`, as the compose file now mounts it.
