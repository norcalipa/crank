<!-- Copyright (c) 2024 Isaac Adams -->
<!-- Licensed under the MIT License. See LICENSE file in the project root for full license information. -->

# Operator Runbook: OpenObserve

**Owner:** CRank maintainers
**Last reviewed:** 2026-12-30
**Version/change process:** Changes follow the [architecture documentation](./readme.md) and must pass CI gates.

## Purpose

Run the self-hosted OpenObserve (open source edition) that receives crank's
telemetry, on the k3s host `fats`. No deploy workflow touches it: everything
here is done by hand.

| What | Where |
|---|---|
| Manifest | [`ops/openobserve/openobserve.yml`](../ops/openobserve/openobserve.yml), namespace `observability` |
| Streams | [`ops/openobserve/streams.yml`](../ops/openobserve/streams.yml) |
| Alerts | the `server_alerts` block of [`monitoring.yaml`](./monitoring.yaml) |
| Data | a 10 GiB filesystem image, `/data/openobserve/volume.img`, mounted at `/data/openobserve/mnt` |
| Web page | `http://192.168.0.10:30580`, local network only |
| Retention | 30 days for logs, 14 days for traces |

Never make it public: no Ingress, no tunnel route, no port forwarding of 30580,
and never `tailscale funnel`. Every user in the open source edition is a full
administrator, so keep the root account as the only account.

Commands marked *sudo* need the owner. The `sync.py` commands need Python 3 with
PyYAML, are run from the repository root, and prompt for the admin email and
password (or read `ZO_ROOT_USER_EMAIL` and `ZO_ROOT_USER_PASSWORD`). Neither is
ever passed as an argument. In each new shell, define:

```sh
oo() { python3 ops/openobserve/sync.py --url http://192.168.0.10:30580 "$@"; }
```

That address is plain HTTP. Once HTTPS on the tailnet is set up (below), use
that address instead.

## Install

### 1. Create the capped volume (*sudo*)

The image file is what limits the disk OpenObserve can use; OpenObserve has no
size limit of its own. **`mkfs` erases the image.** If
`/data/openobserve/volume.img` already exists and holds data you want, skip to
mounting it.

```sh
sudo install -d -m 0700 /data/openobserve
sudo install -d -m 0755 /data/openobserve/mnt
sudo chattr +i /data/openobserve/mnt
sudo fallocate -l 10G /data/openobserve/volume.img
sudo chmod 0600 /data/openobserve/volume.img
sudo mkfs.ext4 -q -m 0 -E nodiscard -L openobserve /data/openobserve/volume.img
sudo cp -a /etc/fstab /etc/fstab.before-openobserve
echo '/data/openobserve/volume.img /data/openobserve/mnt ext4 loop,nofail,nodev,nosuid,noexec,x-systemd.requires-mounts-for=/data 0 0' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload
sudo mount /data/openobserve/mnt
sudo install -d -o 10000 -g 10000 -m 0750 /data/openobserve/mnt/data
df -h /data/openobserve/mnt
```

`df` must show a filesystem of just under 10 GiB that is separate from `/data`.
The empty mount point is immutable, and `mnt/data` exists only inside the image,
so when the image is not mounted the pod does not start and nothing is written
to `/data` by mistake.

Leave `/data/openobserve` out of any backup job that copies `/data`. The image
changes constantly, and only the history cannot be rebuilt.

### 2. Create the admin Secret and install

The file holds two lines, `ZO_ROOT_USER_EMAIL=...` and
`ZO_ROOT_USER_PASSWORD=...`, with a long random password from a password
manager and no quotes around the values.

```sh
umask 077; F="$(mktemp)"; "${EDITOR:-vi}" "$F"
k3s kubectl create namespace observability
k3s kubectl -n observability create secret generic openobserve-root --from-env-file="$F"
shred -u "$F"
k3s kubectl apply -f ops/openobserve/openobserve.yml
k3s kubectl -n observability rollout status deployment/openobserve
```

### 3. Create the tokens and streams

An ingestion token can only write. `crank` is for the application and `vitals`
for the sidecar that reports disk, memory and load every five minutes. Each
command writes a new file that only you can read, and prints no secret.

```sh
oo token crank  --out "$HOME/oo-crank.env"
oo token vitals --out "$HOME/oo-vitals.env"
k3s kubectl -n observability create secret generic openobserve-ingest --from-env-file="$HOME/oo-vitals.env"
k3s kubectl -n observability rollout restart deployment/openobserve
k3s kubectl -n observability rollout status deployment/openobserve
oo apply
oo check
```

`apply` creates the streams. With no alert destination it skips every alert,
says so, and exits 0; `check` lists them as `PENDING SETUP` and also exits 0.
**Until the step [Turn on alerts](#turn-on-alerts-optional-later) is done, no
alert is sent for anything**, including `telemetry-volume-high`. See
[Check disk use by hand](#check-disk-use-by-hand).

Within five minutes the `host_vitals` log stream should have its first row.

### 4. Switch crank on

This needs a crank release whose manifests read the `crank-telemetry` Secret.

```sh
k3s kubectl -n crank create secret generic crank-telemetry --from-env-file="$HOME/oo-crank.env"
shred -u "$HOME/oo-crank.env" "$HOME/oo-vitals.env"
k3s kubectl -n crank rollout restart deployment/crank
k3s kubectl -n crank rollout status deployment/crank --timeout=300s
```

The fastest way to stop crank sending is to delete that Secret and restart the
Deployment. It needs no build.

### HTTPS on the tailnet (optional, *sudo*)

```sh
sudo tailscale serve --bg --https=8443 http://127.0.0.1:30580
```

## Turn on alerts (optional, later)

Do this once crank is sending, or `crank-silent` fires every hour.

1. Sign in to the web page and create an alert destination named exactly
   `owner`, for example a chat webhook. OpenObserve refuses a webhook on a
   private or loopback address. Email also works but needs SMTP settings in the
   manifest.
2. Run `oo apply`, then `oo check`. It should report no difference and nothing
   pending.

| Alert | Fires when | What to do |
|---|---|---|
| `root-disk-low` | under 8% of the root disk is free | free space; k3s evicts pods below 5% |
| `telemetry-volume-high` | the telemetry volume is over 70% full | [A full volume](#a-full-volume) |
| `crank-silent` | no heartbeat for 15 minutes | check the web pods, `/healthz/ready/` and the `crank-telemetry` Secret |
| `crank-errors` | more than 5 error records in 15 minutes | search `crank_app` for `record_type = 'error'` |

After changing `server_alerts` or `streams.yml`, run `oo apply`. `oo check`
exits 1 and names each difference, 0 when there is none (alerts waiting for a
destination do not count), and 2 when it could not ask the server.

OpenObserve cannot report that its own server is down. That is left to
monitoring outside this server.

## Check disk use by hand

While there is no alert destination, do this regularly, for example weekly and
after any unusual traffic:

```sh
df -h / /data/openobserve/mnt
```

Act when the telemetry volume is over 70% used, or the root disk has under 8%
free. The same numbers over time are in the web page under Logs, stream
`host_vitals`.

## Upgrade

The image is pinned by digest, so an upgrade is a pull request that changes the
digest in both containers. Read the release notes first: going back to an older
version can need the database from before the upgrade. After the merge, stop
OpenObserve, copy its database outside the volume, and apply:

```sh
k3s kubectl -n observability scale deployment/openobserve --replicas=0
k3s kubectl -n observability wait --for=delete pod -l app.kubernetes.io/name=openobserve --timeout=120s
sudo cp -a /data/openobserve/mnt/data/db "/data/openobserve/db-before-upgrade-$(date +%F)"
k3s kubectl apply -f ops/openobserve/openobserve.yml
k3s kubectl -n observability rollout status deployment/openobserve
oo check
```

To go back, scale to 0 as above, move `mnt/data/db` aside, copy the saved
directory back to `mnt/data/db` with `sudo cp -a`, and apply the previous
version of the manifest. Delete the copy once the new version has run well.

## A full volume

A full volume looks healthy: OpenObserve keeps answering HTTP 200 and stays
searchable, but **new telemetry is lost**. Nothing else uses that filesystem, so
crank, MySQL and the host are not affected.

1. Confirm with `df -h /data/openobserve/mnt`.
2. In the web page under Streams, find the largest stream. Either shorten its
   data retention in the stream's settings, or delete the stream.
3. Wait a few minutes and run `df` again.
4. After deleting a stream, run `oo apply` to create it again with typed fields.
   Right after a deletion it can answer `HTTP 400`; wait a minute and repeat.
5. Run `oo check`, and confirm that new rows arrive.

If it keeps filling, find what is sending so much (search `crank_app` and
`crank` for the last hour), or delete the `crank-telemetry` Secret and restart
crank while you look.

## Rotate a token

Delete the token in the web page (ingestion tokens), run `oo token <name> --out
<new file>` to make a new one, then recreate the Secret that holds it
(`openobserve-ingest` for `vitals`, `crank-telemetry` for `crank`) and restart
that Deployment.

## Rebuild from nothing

Use this when the image or its database is lost. History cannot be restored;
everything else comes from this repository.

1. Remove what is left (steps 1 to 3 of [Removal](#removal)).
2. Run [Install](#install) from the beginning. The old tokens no longer work, so
   both ingestion Secrets must be created again.
3. Create the alert destination again and run `oo apply`.

## Removal

1. Stop crank sending:

   ```sh
   k3s kubectl -n crank delete secret crank-telemetry --ignore-not-found
   k3s kubectl -n crank rollout restart deployment/crank
   ```

2. Remove OpenObserve. The volume object is kept by its reclaim policy, so it is
   deleted by name:

   ```sh
   k3s kubectl delete namespace observability
   k3s kubectl delete persistentvolume openobserve-data
   ```

3. Unmount and delete the volume (*sudo*). This erases all history.

   ```sh
   sudo umount /data/openobserve/mnt
   sudo cp -a /etc/fstab /etc/fstab.before-openobserve-removal
   sudo sed -i '\#^/data/openobserve/volume\.img #d' /etc/fstab
   sudo systemctl daemon-reload
   sudo chattr -i /data/openobserve/mnt
   sudo rmdir /data/openobserve/mnt
   sudo rm /data/openobserve/volume.img
   ```

4. If tailnet HTTPS was set up: `sudo tailscale serve --https=8443 off`.
