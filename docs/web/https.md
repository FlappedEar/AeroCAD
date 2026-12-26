# AeroCAD Web: HTTPS

Chrome holds back files that a page without HTTPS offers (CAD-454). This adds HTTPS to the staging page, for the
private network and the VPN. It is one small container next to the installation. It does not change the application,
so it works with every installed version, and HTTP stays open.

```
browser ── https://<address>:8443 ── gmk-aerocad-https (Caddy) ──┐ Compose network of staging
browser ── http://<address>:8796 ────────────────────────────────┴── gmk-aerocad-staging
```

## Why like this

| Way | Why not |
|---|---|
| Public certificate (Let's Encrypt) | Needs a public name for a private address, a DNS account on the server and internet for every renewal. No such name exists here |
| A proxy that is already there | The server has none; its other pages are plain HTTP |
| Self-signed certificate without a CA | Has to be trusted again after every renewal |
| Browser flags, *Keep*, certificate warnings | Switch the protection off instead of meeting it |

The address of the server is the same at home and through the VPN, so no DNS and no router setting is needed.

**The CA is limited to that one address.** Its certificate carries critical name constraints: this IP address and no
DNS name at all. A computer that trusts it refuses whatever it might sign for a web site or for another machine, even if
somebody steals the key. The key stays on the server, readable for the proxy alone.

## Install

Needs an installation on an address of the private network ([deployment](deployment.md)). On the server, from a checked
copy of `deploy/web/https`:

```bash
sudo python3 -I aerocad_https.py install     # --port for another one than 8443; repeat it to update
```

It checks the port, makes the CA, starts the container, and then asks like a browser does: the certificate, the page, a
request from the page and one from another site, which has to be refused. If any of that fails, the configuration and the
CA from before come back, or everything is taken down again.

Then once on every computer that opens the page. On a Mac:

```bash
deploy/web/https/trust-mac.sh <ssh host>     # --remove takes it back
```

The script fetches the CA over SSH, refuses one that could vouch for anything but one address, shows its fingerprint and asks. macOS
asks for the password of the Mac. Restart Chrome and open `https://<address>:8443`. Compare the fingerprint with `status`
when the CA came another way than over SSH. Safari uses the same setting; Firefox does too, unless
`security.enterprise_roots.enabled` was turned off.

On iPhone and iPad: send `root.crt` with AirDrop, install the profile, then turn it on under
*Settings › General › About › Certificate Trust Settings*. Windows: import it into *Trusted Root Certification
Authorities* of the user.

## Renewal

The certificate of the page lasts 14 days, the one that signs it 60. Caddy renews both by itself after about two thirds of
that, without a restart, without internet and without a timer. The CA lasts 10 years. `status` tells
the days that are left and is not `ok` when a renewal is overdue.

## When something is wrong

```bash
sudo python3 -I /srv/apps/aerocad-https/aerocad_https.py status    # exit code 0 only when a browser is served
sudo python3 -I /srv/apps/aerocad-https/aerocad_https.py log
```

| Symptom | Reason and remedy |
|---|---|
| Chrome: `ERR_CERT_AUTHORITY_INVALID` | This computer does not trust the CA: `trust-mac.sh`, then restart Chrome |
| Chrome: `ERR_CERT_NAME_CONSTRAINT_VIOLATION` or `ERR_CERT_INVALID` | The address of the server has changed. `install` again makes a new CA for it, which has to be trusted again |
| HTTP 502 | The application does not run: `status` of the release tool. The proxy finds it again by itself |
| `wrong_origin` in the page | The port or address of staging has changed. `install` again |

## Go back

```bash
sudo python3 -I /srv/apps/aerocad-https/aerocad_https.py remove    # --forget-ca deletes the CA as well
```

The page works over HTTP as before; nothing in `/srv/apps/aerocad-staging` was ever changed. `rollback` of the
application needs no change here.

The CA is not in the backup. After the loss of the server `install` makes a new one, which every computer has to trust once.

## Limits

User 10001, read-only file system, no Docker socket, 256 MB of memory. It listens on one private address. It does not
forward anything to the internet and must not be reachable from there.
