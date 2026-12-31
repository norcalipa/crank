<!-- Copyright (c) 2024 Isaac Adams -->
<!-- Licensed under the MIT License. See LICENSE file in the project root for full license information. -->

# Operator Runbook: Secret Rotation

**Owner:** CRank maintainers
**Last reviewed:** 2026-12-30
**Version/change process:** Changes follow the [architecture documentation](./readme.md) and must pass CI gates.

## Purpose

Rotate LLM API keys, source credentials and the New Relic licence key without downtime. All secrets are environment-backed; none are checked into source control.

## LLM API Key Rotation

1. Replace the key in `crank-capability-secrets` and restart the web
   Deployment by following "Populate or rotate a credential" in
   [capability-config-contract.md](./capability-config-contract.md). That
   procedure changes one key without dropping the others.
2. Wait for the rollout (the procedure ends with `rollout status`).
3. Verify the agent still responds:
   ```sh
   kubectl exec deployment/crank -- python manage.py agent_noop
   ```
4. Revoke the old key in the provider console.

## Source Credential Rotation

Source credentials (e.g., `SCORE_RESOLUTION_SOURCE_KEY`) follow the same pattern:

1. Update the key in `crank-capability-secrets` with the same procedure.
2. Restart the deployment (part of that procedure).
3. Verify source ingestion with a manual run:
   ```sh
   kubectl exec deployment/crank -- python manage.py gather_scores --source <source-name>
   ```
4. Confirm the run succeeded in Django admin (`AgentRun` records).

## New Relic Licence Key

The agent reads the key from `NEW_RELIC_LICENSE_KEY`. In production every web,
migration and CronJob pod gets that variable from the Secret `crank-newrelic`,
key `NEW_RELIC_LICENSE_KEY`. No deploy creates or writes this Secret, and no
manifest for it is in the repository. Never put a `license_key` line in
`newrelic.ini`: it would override the variable, even when empty.

The reference is `optional`. With the Secret missing or the value empty, pods
start and run normally and the agent is not started, so nothing is reported.

### Create or replace the key

1. In New Relic, create a new **ingest licence** key. Keep the old key for now.
2. Write it to a private file. Type it in your editor or paste it from a
   password manager; never put it on a command line or in shell history. The
   file holds one line, with no quotes:
   `NEW_RELIC_LICENSE_KEY=<the key>`

   ```sh
   umask 077
   KEYFILE="$(mktemp)"
   "${EDITOR:-vi}" "$KEYFILE"
   ```

3. Create the Secret, the first time:

   ```sh
   kubectl -n crank create secret generic crank-newrelic --from-env-file="$KEYFILE"
   ```

   Or, if it already exists, replace it:

   ```sh
   kubectl -n crank create secret generic crank-newrelic \
     --from-env-file="$KEYFILE" --dry-run=client -o yaml \
     | kubectl -n crank replace -f -
   ```

4. Delete the file:

   ```sh
   shred -u "$KEYFILE" 2>/dev/null || rm -f "$KEYFILE"
   ```

5. Pods read the variable only when they start. Restart the web Deployment;
   CronJob pods pick the value up on their next run.

   ```sh
   kubectl -n crank rollout restart deployment/crank
   kubectl -n crank rollout status deployment/crank --timeout=300s
   ```

6. Check that the agent connects. Do not print the variable.

   ```sh
   kubectl -n crank logs deployment/crank --since=10m | grep -iE 'newrelic|Reporting to'
   ```

   On a successful connect New Relic normally sends a `Reporting to:` line, and
   new transactions for the application `Crank` appear in APM within a few
   minutes. `incorrect license key` means the value is wrong. No agent lines and
   no data can mean the pod has no key.
7. Only when step 6 succeeds, delete the old key in New Relic. Check first that
   nothing else (another host, agent or CI secret) still uses it.

### HTTP 402 from New Relic

HTTP 402 is "Payment Required". New Relic's agent documentation does not define
it, and agent 10.0.0 has no special handling: it logs `Received a non 200 or
202 HTTP response from the data collector` with `status_code=402` and discards
the data. New Relic's [pricing page](https://newrelic.com/pricing) says that a
Free account over its 100 GB monthly ingest stops ingesting until it is
upgraded or the next month starts, and users on New Relic's
[community forum](https://forum.newrelic.com/s/hubtopic/aAX8W0000008d5wWAA/no-data-coming-through-on-the-free-plan)
report 402 in that state. Check the account's usage and billing pages (or ask
New Relic support). A new key does not by itself clear an account limit.

## Verification

After rotation, verify that:
- `GET /healthz/ready/` returns 200.
- A no-op agent run completes successfully.
- No errors appear in New Relic logs related to authentication.
