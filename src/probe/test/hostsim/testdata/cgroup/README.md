# `/proc/<pid>/cgroup`

Captured from the VM rig (#271), TrueNAS 25.10.7, cgroup v2 unified hierarchy.

TrueNAS configures Docker with `native.cgroupdriver=cgroupfs`, so a container
lands at `/docker/<id>` rather than in a `.scope` unit. The three service paths
are the reason this fixture exists: `docker.service` and `containerd.service`
always run on TrueNAS, and a runtime check that matches the substring `docker`
labels the daemon a container (#280).

| File | Process |
|---|---|
| `docker-container.txt` | a running container (busybox) |
| `dockerd-service.txt` | the Docker daemon |
| `containerd-service.txt` | `containerd-shim` under the containerd unit |
| `middlewared-service.txt` | middleware, the control case that was always right |
