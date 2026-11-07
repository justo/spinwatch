# `/sys/module` from inside the probe container (#439)

Captured from the VM rigs (#271) on 2026-11-07, 25.10.7 and 27.0.0-RC.1, with the probe
deployed by `infra/docker-compose.yml`. Each file is three readings of
`/sys/module/drivetemp` — on the host, inside `spinwatch-probe-1`, and the probe's
own `drivetemp_loaded` on `/info` — before, after `modprobe -r drivetemp` and after
`modprobe drivetemp`, then the container's `/sys` lines from its mountinfo. All
three agreed at every step: the container sees the host's module list.
