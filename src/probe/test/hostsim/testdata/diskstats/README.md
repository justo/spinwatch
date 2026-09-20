# `/proc/diskstats`

Captured from the VM rig (#271), kernel 6.12.105.

Field offsets are documented kernel ABI, so this is here for the devices rather
than the numbers: a phantom `fd0` (qemu's default floppy), eight unused `loop`
devices, and partitions alongside whole disks. Everything the row filter has to
walk past to reach a drive.
