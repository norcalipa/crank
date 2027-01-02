<!-- Copyright (c) 2024 Isaac Adams -->
<!-- Licensed under the MIT License. See LICENSE file in the project root for full license information. -->

# Operator Runbook: OpenObserve

**Owner:** CRank maintainers
**Last reviewed:** 2027-01-01
**Version/change process:** Changes follow the [architecture documentation](./readme.md) and must pass CI gates.

## Start here: is the volume already made?

If the volume commands have been run on this host before, including the first
version of them, **do not create it again**. Confirm it (*sudo*):

```sh
{
sudo findmnt /data/openobserve/mnt
sudo df -h /data/openobserve/mnt
sudo stat -c '%u:%g %a' /data/openobserve/mnt/data
grep -c '^/data/openobserve/volume\.img ' /etc/fstab
}
```

Paste the whole block, braces included: the shell then reads all of it before
it runs anything, so a password prompt or an editor cannot swallow the lines
still to come.

It is ready when `findmnt` shows one `ext4` line on a `/dev/loop` device, `df`
shows a size of just under 10 GiB, `stat` prints `10000:10000 750` (or
`10000:10000 2770` once OpenObserve has run) and `grep` prints `1`. Then do the
setup under [Purpose](#purpose), and go to
[step 2](#2-create-the-admin-secret-and-install).

- `findmnt` prints nothing, but `sudo ls -l /data/openobserve/volume.img` shows
  the file: use [Mount an existing image](#mount-an-existing-image).
- There is no `volume.img`: start at [Install](#install).

## Purpose

Run the self-hosted OpenObserve (open source edition) that receives crank's
telemetry, on the k3s host `fats`. No deploy workflow touches it: everything
here is done by hand.

| What | Where |
|---|---|
| Manifest | [`ops/openobserve/openobserve.yml`](../ops/openobserve/openobserve.yml), namespace `observability` |
| Streams | [`ops/openobserve/streams.yml`](../ops/openobserve/streams.yml) |
| Alerts | the `server_alerts` and `alerts` blocks of [`monitoring.yaml`](./monitoring.yaml) |
| Data | a 10 GiB filesystem image, `/data/openobserve/volume.img`, mounted at `/data/openobserve/mnt` |
| Web page | `http://192.168.0.10:30580`, local network only |
| Retention | 30 days for logs, 14 days for traces |

Never make it public: no Ingress, no tunnel route, no port forwarding of 30580,
and never `tailscale funnel`. Every user in the open source edition is a full
administrator, so keep the root account as the only account.

Commands marked *sudo* need the owner. Run every command from the root of an
up-to-date checkout of this repository:

```sh
git switch main && git pull --ff-only
python3 -c 'import yaml' || sudo apt install python3-yaml
```

The `sync.py` commands prompt for the admin email and password (or read
`ZO_ROOT_USER_EMAIL` and `ZO_ROOT_USER_PASSWORD`). Neither is ever passed as an
argument. In each new shell, define:

```sh
oo() { python3 ops/openobserve/sync.py --url http://192.168.0.10:30580 "$@"; }
```

That address is plain HTTP. Once HTTPS on the tailnet is set up (below), use
that address instead.

## Install

### 1. Create the capped volume (*sudo*)

The image file is what limits the disk OpenObserve can use; OpenObserve has no
size limit of its own. This is one command: paste all of it, up to the closing
quote. It stops without changing anything if the image already exists.

```sh
sudo sh -euc '
img=/data/openobserve/volume.img
mnt=/data/openobserve/mnt
if [ -e "$img" ]; then
  echo "STOP: $img already exists. Nothing was changed." >&2
  exit 1
fi
install -d -m 0700 /data/openobserve
if [ ! -d "$mnt" ]; then install -d -m 0755 "$mnt"; fi
chattr +i "$mnt"
fallocate -l 10G "$img"
chmod 0600 "$img"
mkfs.ext4 -q -m 0 -E nodiscard -L openobserve "$img"
if [ ! -e /etc/fstab.before-openobserve ]; then cp -a /etc/fstab /etc/fstab.before-openobserve; fi
if ! grep -q "^$img " /etc/fstab; then
  echo "/data/openobserve/volume.img /data/openobserve/mnt ext4 loop,nofail,nodev,nosuid,noexec,x-systemd.requires-mounts-for=/data 0 0" >> /etc/fstab
fi
systemctl daemon-reload
mount "$mnt"
install -d -o 10000 -g 10000 -m 0750 "$mnt/data"
df -h "$mnt"
'
```

It worked when the last lines are a `df` table showing a filesystem of just
under 10 GiB mounted on `/data/openobserve/mnt`. The empty mount point is
immutable, and `mnt/data` exists only inside the image, so when the image is not
mounted the pod does not start and nothing is written to `/data` by mistake.

If it stopped part way, the image now exists. Use
[Mount an existing image](#mount-an-existing-image), which says what to do.

Leave `/data/openobserve` out of any backup job that copies `/data`. The image
changes constantly, and only the history cannot be rebuilt.

#### Mount an existing image

Only for an image that exists and is not mounted. First look at it (*sudo*):

```sh
sudo blkid -p /data/openobserve/volume.img
```

If the output contains `TYPE="ext4"`, mount it. This formats nothing:

```sh
sudo sh -euc '
img=/data/openobserve/volume.img
mnt=/data/openobserve/mnt
if mountpoint -q "$mnt"; then echo "STOP: $mnt is already mounted." >&2; exit 1; fi
if [ "$(blkid -p -s TYPE -o value "$img")" != ext4 ]; then
  echo "STOP: $img holds no ext4 filesystem. Nothing was changed." >&2
  exit 1
fi
if [ ! -d "$mnt" ]; then install -d -m 0755 "$mnt"; fi
chattr +i "$mnt"
if ! grep -q "^$img " /etc/fstab; then
  echo "/data/openobserve/volume.img /data/openobserve/mnt ext4 loop,nofail,nodev,nosuid,noexec,x-systemd.requires-mounts-for=/data 0 0" >> /etc/fstab
fi
systemctl daemon-reload
mount "$mnt"
install -d -o 10000 -g 10000 -m 0750 "$mnt/data"
df -h "$mnt"
'
```

If `blkid` prints nothing, the image was never formatted. Only if it has never
held data, delete it with `sudo rm /data/openobserve/volume.img` and run step 1
again. If it did hold data, stop and get help before changing it.

### 2. Create the admin Secret and install

An editor opens on an empty private file. Type these two lines, with your own
values, no quotes and no spaces, then save and close it:

```text
ZO_ROOT_USER_EMAIL=you@example.com
ZO_ROOT_USER_PASSWORD=...
```

**The password rule:** 8 to 128 characters with at least one lowercase letter,
one uppercase letter, one digit and one special character (such as `-` or `_`).
Use a long random one from a password manager and keep it there. OpenObserve
refuses to start the first time with a password that breaks the rule.

```sh
{
k3s kubectl create namespace observability
umask 077; F="$(mktemp)" && "${EDITOR:-nano}" "$F" && [ -s "$F" ] &&
  k3s kubectl -n observability delete secret openobserve-root --ignore-not-found &&
  k3s kubectl -n observability create secret generic openobserve-root --from-env-file="$F"
made=$?
shred -u "$F"
[ "$made" = 0 ] &&
  k3s kubectl apply -f ops/openobserve/openobserve.yml &&
  k3s kubectl -n observability rollout status deployment/openobserve
}
```

`AlreadyExists` for the namespace is harmless. It worked when the block ends
with `successfully rolled out`. If it does not, fix the error shown and paste
the block again; if you saved nothing in the editor, it stops without a message.
Then this should show `2/2` and `Running`:

```sh
k3s kubectl -n observability get pods
```

The first start downloads two images, so allow a few minutes.

### If the pod does not start

Stop `rollout status` with Ctrl-C and look:

```sh
k3s kubectl -n observability get pods
k3s kubectl -n observability describe pod -l app.kubernetes.io/name=openobserve
k3s kubectl -n observability logs deployment/openobserve -c openobserve --tail=50
k3s kubectl -n observability logs deployment/openobserve -c vitals --tail=50
```

The `Events` at the end of `describe` say why a container was not created.

| `STATUS` | Likely cause | Do |
|---|---|---|
| `Pending` | the volume objects do not match the host | read the events |
| `ContainerCreating` for minutes | the volume is not mounted | see [Start here](#start-here-is-the-volume-already-made) |
| `CreateContainerConfigError` | the `openobserve-root` Secret is missing or a line in it is misnamed | replace the Secret |
| `ImagePullBackOff` | an image could not be downloaded | read the events; Kubernetes retries by itself |
| `CrashLoopBackOff` | a container keeps exiting | read its log |

A log line `ZO_ROOT_USER_PASSWORD is too weak` means the password broke the rule
above. To replace the Secret:

```sh
{
umask 077; F="$(mktemp)" && "${EDITOR:-nano}" "$F" && [ -s "$F" ] &&
  k3s kubectl -n observability delete secret openobserve-root --ignore-not-found &&
  k3s kubectl -n observability create secret generic openobserve-root --from-env-file="$F"
made=$?
shred -u "$F"
[ "$made" = 0 ] &&
  k3s kubectl -n observability rollout restart deployment/openobserve &&
  k3s kubectl -n observability rollout status deployment/openobserve
}
```

The Secret sets the password only on the **first** successful start. After that,
change the password in the web page; editing the Secret does not change it.

### 3. Create the tokens and streams

An ingestion token can only write. `crank` is for the application and `vitals`
for the sidecar that reports disk, memory and load every five minutes. Each
command writes a new file that only you can read, and prints no secret.

```sh
oo token crank --out "$HOME/oo-crank.env" &&
  oo token vitals --out "$HOME/oo-vitals.env" &&
  k3s kubectl -n observability delete secret openobserve-ingest --ignore-not-found &&
  k3s kubectl -n observability create secret generic openobserve-ingest --from-env-file="$HOME/oo-vitals.env" &&
  shred -u "$HOME/oo-vitals.env" &&
  k3s kubectl -n observability rollout restart deployment/openobserve &&
  k3s kubectl -n observability rollout status deployment/openobserve &&
  oo apply &&
  oo check
```

The block stops at the first line that fails. Fix the error and paste it again.
If it then says a file `already exists`, an earlier try left it: run `shred -u`
on that file and paste once more.

`apply` creates the streams. With no alert destination it skips every alert,
says so, and exits 0; `check` lists them as `PENDING SETUP` and also exits 0.
**Until the step [Turn on alerts](#turn-on-alerts-optional-later) is done, no
alert is sent for anything**, including `telemetry-volume-high`. See
[Check disk use by hand](#check-disk-use-by-hand).

Within about six minutes the `host_vitals` log stream should have its first row:
in the web page under Logs, choose the stream `host_vitals`. One
`curl: (7)` line in the `vitals` log just after a start is normal, because the
server was not listening yet. Any line that repeats every five minutes is a
fault; `401` means the token is wrong or disabled.

### 4. Switch crank on

This needs a crank release whose manifests read the `crank-telemetry` Secret.
It uses the token file from step 3. If that file is gone, for example because
sending was stopped, write it again under the name of the token crank uses now
(`crank`, or the latest from [Rotate a token](#rotate-a-token)):

```sh
oo token crank --out "$HOME/oo-crank.env"
```

For an enabled token's name this writes that same token and creates no new one.
A disabled name is refused. Then switch on:

```sh
k3s kubectl -n crank create secret generic crank-telemetry --from-env-file="$HOME/oo-crank.env" &&
  shred -u "$HOME/oo-crank.env" &&
  k3s kubectl -n crank rollout restart deployment/crank &&
  k3s kubectl -n crank rollout status deployment/crank --timeout=300s
```

Then run the two checks under [Rotate a token](#rotate-a-token).

If the block stops after printing `created`, fix the error, run `shred -u` on the
token file if it is still there, and paste only the last two lines. If it stops
before that, run `shred -u` on the token file, which holds a live token.
`AlreadyExists` means the Secret is already there: then paste only the last two
lines, or to change the token follow [Rotate a token](#rotate-a-token). For any
other error, fix it, write the file again as above and paste the block again.

The fastest way to stop crank sending is to delete that Secret and restart the
Deployment. It needs no build.

### HTTPS on the tailnet (optional, *sudo*)

```sh
sudo tailscale serve --bg --https=8443 http://127.0.0.1:30580
```

## Turn on alerts (optional, later)

Do this once crank is sending, or `crank-silent` fires every hour.

1. Sign in to the web page. Under Reliability, Alerts, Notification
   Destinations, create a destination named exactly `owner`, for example a chat
   webhook. OpenObserve refuses a webhook on a
   private or loopback address. Email also works but needs SMTP settings in the
   manifest.
2. Run `oo apply`, then `oo check`. It should report no difference and nothing
   pending.

| Alert | Fires when | What to do |
|---|---|---|
| `root-disk-low` | under 8% of the root disk is free | free space; k3s evicts pods below 5% |
| `telemetry-volume-high` | the telemetry volume is over 70% full | [A full volume](#a-full-volume) |
| `vitals-silent` | no disk reading for 15 minutes, so the two alerts above cannot fire | read the `vitals` log ([If the pod does not start](#if-the-pod-does-not-start)); check [A full volume](#a-full-volume) |
| `crank-silent` | no heartbeat for 15 minutes | check the web pods, `/healthz/ready/` and the `crank-telemetry` Secret |
| `crank-errors` | more than 5 error records in 15 minutes | search `crank_app` for `record_type = 'error'` |

`apply` also creates the 12 application alerts, the `alerts` block. They read
the `crank_operation` stream, and each one's `recovery` text says what to do.
`no-recent-success` is created switched off: no scheduled job is enabled, so it
would fire every hour. When one is, remove its `enabled: false` line from
`monitoring.yaml` and run `oo apply`. Switching it on in the web page does not
last: `oo check` reports it and the next `apply` switches it off again.

After changing `server_alerts`, `alerts` or `streams.yml`, run `oo apply`. `oo check`
exits 1 and names each difference, 0 when there is none (alerts waiting for a
destination do not count), and 2 when it could not ask the server.

`apply` never deletes. An alert that was renamed or removed in the file stays on
the server and keeps sending, so `check` reports every enabled alert that is not
in `monitoring.yaml`. Delete it in the web page (Reliability, Alerts, choose All
states, then Delete in the row's menu). Add alerts you want to keep to
`server_alerts`; a disabled one is listed as `IGNORED` and does not count.

OpenObserve cannot report that its own server is down. That is left to
monitoring outside this server.

## Check disk use by hand

While there is no alert destination, do this regularly, for example weekly and
after any unusual traffic (*sudo*):

```sh
sudo df -h / /data/openobserve/mnt
```

Act when the telemetry volume is over 70% used, or the root disk has under 8%
free. The same numbers over time are in the web page under Logs, stream
`host_vitals`.

## Upgrade

The images are pinned by digest, so an upgrade is a pull request that changes the
digest of the `openobserve` container (the `vitals` container uses a separate
`curlimages/curl` image). Read the release notes first: going back to an older
version can need the database from before the upgrade. After the merge, update
the checkout, stop OpenObserve, copy its database outside the volume (*sudo*),
and apply. The block asks for the `sudo` password first:

```sh
sudo -v &&
  git switch main && git pull --ff-only &&
  k3s kubectl -n observability scale deployment/openobserve --replicas=0 &&
  { k3s kubectl -n observability wait --for=delete pod -l app.kubernetes.io/name=openobserve --field-selector='status.phase!=Failed,status.phase!=Succeeded' --timeout=120s || true; } &&
  pods="$(k3s kubectl -n observability get pods -l app.kubernetes.io/name=openobserve --field-selector='status.phase!=Failed,status.phase!=Succeeded' -o name)" && [ -z "$pods" ] &&
  sudo cp -a /data/openobserve/mnt/data/db "/data/openobserve/db-before-upgrade-$(date +%F-%H%M)" &&
  k3s kubectl apply -f ops/openobserve/openobserve.yml &&
  k3s kubectl -n observability rollout status deployment/openobserve &&
  k3s kubectl -n observability get pods -l app.kubernetes.io/name=openobserve --field-selector='status.phase!=Failed,status.phase!=Succeeded' -o jsonpath='{.items[*].spec.containers[*].image}{"\n"}' &&
  oo check
```

The `get pods` line must show the new digest. `wait` may say there are no
matching resources when the pod is already gone.

The block stops at the first line that fails. If `apply` has not run,
OpenObserve may be left stopped: fix the error and paste the block again, or
start the old version with
`k3s kubectl -n observability scale deployment/openobserve --replicas=1`.
Once `apply` has run, do not paste the block again: it would save a copy of the
upgraded database. Check the server with
`k3s kubectl -n observability rollout status deployment/openobserve` and
`oo check`, or go back.

To go back, stop OpenObserve, put the saved database back, and apply the manifest
from before the upgrade. List the saved copies (*sudo*):

```sh
sudo ls /data/openobserve
```

In the first line of the block below, replace `DATE` with what follows
`db-before-upgrade-` in the saved copy's name, and `COMMIT` with the last commit
before the upgrade, from
`git log --oneline -5 -- ops/openobserve/openobserve.yml`:

```sh
D=DATE C=COMMIT
sudo test -d "/data/openobserve/db-before-upgrade-$D" &&
  sudo test ! -e /data/openobserve/mnt/data/db-failed &&
  sudo test ! -e /data/openobserve/mnt/data/db-restore &&
  git cat-file -e "${C}:ops/openobserve/openobserve.yml" &&
  k3s kubectl -n observability scale deployment/openobserve --replicas=0 &&
  { k3s kubectl -n observability wait --for=delete pod -l app.kubernetes.io/name=openobserve --field-selector='status.phase!=Failed,status.phase!=Succeeded' --timeout=120s || true; } &&
  pods="$(k3s kubectl -n observability get pods -l app.kubernetes.io/name=openobserve --field-selector='status.phase!=Failed,status.phase!=Succeeded' -o name)" && [ -z "$pods" ] &&
  sudo cp -a "/data/openobserve/db-before-upgrade-$D" /data/openobserve/mnt/data/db-restore &&
  sudo mv /data/openobserve/mnt/data/db /data/openobserve/mnt/data/db-failed &&
  sudo mv /data/openobserve/mnt/data/db-restore /data/openobserve/mnt/data/db &&
  git show "${C:?}:ops/openobserve/openobserve.yml" | k3s kubectl apply -f -
```

It worked when the last lines say `configured` or `unchanged`. It changes
nothing if `DATE` or `COMMIT` is wrong, or if `db-failed` or `db-restore` is
left in `/data/openobserve/mnt/data` from an earlier try. A `db-restore` left by
a failed copy can be deleted. If only the last line failed, the database is
already back: run that line again (in a new terminal, set `C` first; without
it the line stops). After any other failure, do not start
OpenObserve until `db` is in that directory: get help if it is not.

Delete `db-failed` and the saved copy once the server has run well.

## A full volume

A full volume looks healthy: OpenObserve keeps answering HTTP 200 and stays
searchable, but **new telemetry is lost**. Nothing else uses that filesystem, so
crank, MySQL and the host are not affected.

1. Confirm with `sudo df -h /data/openobserve/mnt` (*sudo*).
2. In the web page under Data, Streams, find the largest stream (`crank` is on
   the Traces tab) and delete it with the bin icon. Leave **Delete all Pipelines
   and Alerts associated with the stream** unticked.
3. Wait a few minutes and run `df` again.
4. Run `oo apply` to create the stream again with typed fields. Right after a
   deletion it can answer `HTTP 400`; wait a minute and repeat.
5. Run `oo check`, and confirm that new rows arrive.

To keep a stream but hold less of it, open its details, and under Configuration
set **Data Retention (days)**, then Update Settings. This is not for a volume
that is already full: old data is removed about an hour later, and a restart
starts that hour again.

If it keeps filling, find what is sending so much (search `crank_app` and
`crank` for the last hour), or delete the `crank-telemetry` Secret and restart
crank while you look.

## Rotate a token

A token cannot be deleted or given a new value, only disabled. So make one under
a name **not used before** (`vitals-2`, then `vitals-3`), switch to it, then
disable the old one. crank and the sidecar always send the user names `crank` and
`vitals`. That works with a token of any name, because OpenObserve finds an
ingestion token by its value and organization.

For the sidecar:

```sh
oo token vitals-2 --out "$HOME/oo-vitals.env" &&
  k3s kubectl -n observability delete secret openobserve-ingest --ignore-not-found &&
  k3s kubectl -n observability create secret generic openobserve-ingest --from-env-file="$HOME/oo-vitals.env" &&
  shred -u "$HOME/oo-vitals.env" &&
  k3s kubectl -n observability rollout restart deployment/openobserve &&
  k3s kubectl -n observability rollout status deployment/openobserve
```

For crank:

```sh
oo token crank-2 --out "$HOME/oo-crank.env" &&
  k3s kubectl -n crank delete secret crank-telemetry --ignore-not-found &&
  k3s kubectl -n crank create secret generic crank-telemetry --from-env-file="$HOME/oo-crank.env" &&
  shred -u "$HOME/oo-crank.env" &&
  k3s kubectl -n crank rollout restart deployment/crank &&
  k3s kubectl -n crank rollout status deployment/crank --timeout=300s
```

If a block stops part way, fix the error, run `shred -u` on the token file if it
is still there, and paste the block again. Scheduled crank jobs read the new
Secret at their next run.

For crank, then check that telemetry still arrives. A rejected token fails
quietly: readiness stays 200 and jobs succeed. Wait five minutes after the
rollout. In the web page under Logs, the stream `crank_app` must have rows with
`record_type = 'heartbeat'` newer than the restart, and this must print nothing:

```sh
k3s kubectl -n crank logs -l app.kubernetes.io/name=crank --tail=-1 | grep 'telemetry export'
```

Only when the block ends with `successfully rolled out` and, for crank, both
checks pass, disable the old token: in the web page, point at Settings, choose
IAM, then Ingestion Tokens (`/web/iam/ingestionTokens`), and use the pause icon.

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
   k3s kubectl -n crank delete secret crank-telemetry --ignore-not-found &&
     k3s kubectl -n crank rollout restart deployment/crank
   ```

2. Remove OpenObserve. The volume object is kept by its reclaim policy, so it is
   deleted by name:

   ```sh
   k3s kubectl delete namespace observability --ignore-not-found &&
     k3s kubectl delete persistentvolume openobserve-data --ignore-not-found
   ```

3. Unmount and delete the volume (*sudo*). This erases all history. It is one
   command, and it stops if the volume cannot be unmounted:

   ```sh
   sudo sh -euc '
   mnt=/data/openobserve/mnt
   if mountpoint -q "$mnt"; then umount "$mnt"; fi
   cp -a /etc/fstab /etc/fstab.before-openobserve-removal
   sed -i "\#^/data/openobserve/volume\.img #d" /etc/fstab
   systemctl daemon-reload
   if [ -d "$mnt" ]; then chattr -i "$mnt"; rmdir "$mnt"; fi
   rm -f /data/openobserve/volume.img
   '
   ```

4. If tailnet HTTPS was set up: `sudo tailscale serve --https=8443 off`.
