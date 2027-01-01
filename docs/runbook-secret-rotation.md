<!-- Copyright (c) 2024 Isaac Adams -->
<!-- Licensed under the MIT License. See LICENSE file in the project root for full license information. -->

# Operator Runbook: Secret Rotation

**Owner:** CRank maintainers
**Last reviewed:** 2027-01-01
**Version/change process:** Changes follow the [architecture documentation](./readme.md) and must pass CI gates.

## Purpose

Rotate LLM API keys, source credentials and the OpenObserve ingest token without downtime. All secrets are environment-backed; none are checked into source control.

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

## OpenObserve Ingest Token

Every web, migration and CronJob pod reads `OPENOBSERVE_INGEST_TOKEN` from the
Secret `crank-telemetry`, key `OPENOBSERVE_INGEST_TOKEN`. The operator creates
this Secret by hand: no deploy writes it and no manifest for it is in the
repository. The token can only write telemetry. The reference is `optional`, so
with the Secret missing or the value blank nothing is sent.

### Create the Secret

Create it from a private file, never from a value on a command line.
`sync.py token` writes such a file, readable only by you, and prints no secret
(define `oo` as in the [OpenObserve runbook](./runbook-openobserve.md#purpose);
token names cannot be reused):

```sh
oo token <new-name> --out "$HOME/oo-crank.env" &&
  kubectl -n crank create secret generic crank-telemetry --from-env-file="$HOME/oo-crank.env" &&
  shred -u "$HOME/oo-crank.env" &&
  kubectl -n crank rollout restart deployment/crank &&
  kubectl -n crank rollout status deployment/crank --timeout=300s
```

### Rotate the token

Follow [Rotate a token](./runbook-openobserve.md#rotate-a-token) in the
OpenObserve runbook. It replaces the Secret and disables the old token.

### Stop sending

This needs no build. CronJob pods stop at their next run.

```sh
kubectl -n crank delete secret crank-telemetry &&
  kubectl -n crank rollout restart deployment/crank &&
  kubectl -n crank rollout status deployment/crank --timeout=300s
```

## Verification

After rotation, verify that:
- `GET /healthz/ready/` returns 200.
- A no-op agent run completes successfully.
- No errors appear in New Relic logs related to authentication.
