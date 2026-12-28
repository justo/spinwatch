<a href="../README.md">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/spinwatch-on-dark.svg">
    <img src="images/spinwatch-on-light.svg" alt="SpinWatch" width="180">
  </picture>
</a>

# HTTPS and a dedicated IP

`core` serves HTTPS itself when it is given a certificate and key. There is no
proxy container. Tracked in #520.

## Use a certificate TrueNAS already manages

TrueNAS writes each certificate under **Credentials → Certificates** to
`/etc/certificates/<identifier>.crt` and `.key` (checked on 25.10.7 and
27.0.0-RC.1; the key is root-only, which `core` is). The identifier is the name shown
in that list. Set:

| Variable | Value |
|---|---|
| `SPINWATCH_CERT_DIR` | `/etc/certificates` |
| `SPINWATCH_CERT_NAME` | the certificate's identifier |

Compose mounts the directory read-only at `/certs` and points `TLS_CERT_FILE` and
`TLS_KEY_FILE` at the pair. The whole directory is mounted, not just the two
files: a renewal that replaces a file would never reach a single-file mount.
Every certificate in it is readable by `core`.

The certificate must name the hostname you browse to. Check its SAN list in
TrueNAS. A wildcard (`*.example.com`) covers any one-level name.

`core` re-reads the files once a day and swaps a changed pair in without
restarting. TrueNAS renews ACME certificates days before they expire, so a daily
check is ample; restart the app to pick one up sooner. A pair whose key does not match its certificate (half
written) is ignored until it does. Open live-update streams keep the old
certificate until they reconnect.

With HTTPS on, the session cookie is marked `Secure` unless `AUTH_COOKIE_SECURE`
says otherwise.

### Custom App

The values are compose variables. With the Custom App YAML that `include`s the
compose file, add an env file to the include:

```yaml
include:
  - path:
      - /mnt/<pool>/spinwatch/docker-compose.yml
    env_file:
      - /mnt/<pool>/spinwatch/spinwatch.env
name: spinwatch
```

```bash
# /mnt/<pool>/spinwatch/spinwatch.env
SPINWATCH_CERT_DIR=/etc/certificates
SPINWATCH_CERT_NAME=mycert
```

## Answer on 443 from its own IP

The TrueNAS web UI listens on 80 and 443 on every address by default. To give
SpinWatch the standard port:

1. **Network → Interfaces →** the LAN interface: turn **DHCP off**, keep the
   NAS's current address as a static alias, and add a second free address on the
   same subnet. TrueNAS ignores aliases on a DHCP interface, and the GUI setting
   below offers only static addresses. Set the default gateway and a nameserver
   under **Network → Global Configuration** first, and test the change when asked:
   TrueNAS rolls it back if you cannot reach it.
2. **System → General → GUI → Web Interface IPv4 Address:** choose only the NAS's
   main address, so the UI stops listening on the alias.
   SpinWatch reached the API on the Docker bridge, which the UI no longer listens on
   for IPv4. On 27 it still gets through over the bridge's IPv6 address; if it cannot,
   Settings → TrueNAS Platform shows an address field: enter the NAS's main address.
3. Set `SPINWATCH_HOST_IP` to the alias and `SPINWATCH_PORT=443`, and redeploy.
   Do this **after** step 2: started while the UI still held 443, the container
   fails to bind, and a plain restart afterwards brings it up with no port at
   all. Recreate it (redeploy the app) if that happened.
4. Point a DNS name the certificate covers at the alias.

`SPINWATCH_HOST_IP` defaults to `0.0.0.0`, all IPv4 addresses.
