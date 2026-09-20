# `blkid -o export`

Captured from the VM rig's TrueNAS SCALE 25.10.7 guest (#271), util-linux
2.38.1, whole output including the devices the parser has to ignore.

What it pins, beyond the `TYPE=zfs_member` + `LABEL=<pool>` shape: **cache and
spare members carry no `LABEL`**, only `UUID_SUB`, while log members carry the
pool's label like any data member. That is what keeps an L2ARC device out of
`pool_memberships`, and nothing else in the tree records it.

The EFI partition (`TYPE=vfat`) and the boot pool are here on purpose — the
parser must skip one and not the other.
