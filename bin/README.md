# bin/ — Developer Scripts

## Resource Cleanup

Every SST deploy creates AWS resources (Lambda functions, API Gateways, IAM roles, etc.) scoped to a "stage" (e.g. `pr-175`, `staging`, `desktop-username`). PR stages accumulate quickly and need periodic cleanup to stay under AWS account quotas.

**IAM roles are a common bottleneck.** The account limit is 1000 roles. Each stage creates ~33 roles, and the AWS Resource Groups Tagging API does not return IAM roles, so they are invisible to tag-based queries. The scripts below handle this by scanning IAM roles directly via the IAM API.

### find-stale-stages.sh

Discovers all SST stages in the account and checks whether their corresponding PR is still open.

```bash
bin/find-stale-stages.sh
```

Output looks like:

```
KEEP    staging (protected)
KEEP    pr-184 (PR #184 is OPEN)
STALE  pr-121 (PR #121 is MERGED)
STALE  pr-149 (PR #149 is MERGED)
UNKNOWN bajtos (not a PR stage — may be a dev stage)
```

Sources:

- Regional resources: Resource Groups Tagging API (`sst:stage` tag)
- IAM roles: direct scan of roles matching known SST name prefixes (`filone-*`, `hyperspace-*`, `pr-*`, etc.) and their `sst:stage` tags

### remove-stale-stage.sh

Deletes all AWS resources belonging to a stage.

```bash
# Remove a single stage
bin/remove-stale-stage.sh pr-149

# Remove multiple stages
for stage in pr-41 pr-55 pr-56 pr-59 pr-61 pr-62; do
  echo "=== Removing $stage ==="
  bin/remove-stale-stage.sh "$stage"
done
```

The script runs in two phases:

1. **Regional resources** (via tagging API): Lambdas, API Gateways, DynamoDB tables, CloudWatch log groups/alarms, EventBridge rules/buses, SQS queues, S3 buckets
2. **IAM roles** (direct scan): finds roles by name prefix (`filone-<stage>-*`, `hyperspace-<stage>-*`, `<stage>-*`) and by tag (`sst:stage`) for roles with non-standard names (e.g. `CwToFirehoseRole-*`, `OtelFirehoseRole-*`)

### prune-lambda-versions.sh

Deletes old published Lambda versions for a stage, keeping the N most recent. Useful after many deploys to a provisioned-concurrency stage to stay under the 75 GB deployment package storage limit.

```bash
# Keep 3 most recent versions (default)
bin/prune-lambda-versions.sh staging

# Keep 5 versions
bin/prune-lambda-versions.sh pr-42 5
```

### Typical cleanup workflow

```bash
# 1. See what's stale
bin/find-stale-stages.sh

# 2. Remove stale PR stages
bin/find-stale-stages.sh 2>/dev/null | grep '^STALE' | awk '{print $2}' | while read stage; do
  echo "=== Removing $stage ==="
  bin/remove-stale-stage.sh "$stage"
done

# 3. Verify role count is back under quota
aws iam list-roles --query 'length(Roles)' --output text
```

### Environment variables

| Variable | Default                       | Description                              |
| -------- | ----------------------------- | ---------------------------------------- |
| `REGION` | `us-east-2`                   | AWS region for regional resources        |
| `REPO`   | auto-detected from git remote | GitHub `owner/repo` for PR state lookups |

## Resetting one region's provisioning

`reset-region-provisioning.ts` clears every account's pointer into one region,
so the next console request re-runs tenant setup from scratch. Run it after the
upstream orchestrator behind a region has been wiped or re-deployed.

```bash
node bin/reset-region-provisioning.ts --stage $USER --region eu-central-3 --dry-run
node bin/reset-region-provisioning.ts --stage staging --region eu-central-3
```

**Production is refused.** Every region there carries real customer data, and a
reset takes the region away from every account at once. Every other stage
allows every region the script knows. The check runs before the first AWS call.

**Scan, plan, confirm.** The run prints one line per account — its tenant id,
its access-key count, its RAG buckets with the S3 Vectors index behind each,
and its SSM parameters — then asks for the literal `yes` on stdin. `--dry-run`
prints the plan and exits, `--yes` applies without prompting, and a run
carrying both stays a dry run. An account that `AccountDeletionWorker` is
already tearing down is marked in its plan line and reset like any other:
clearing the attribute is what lets that teardown finish once the upstream
tenant is gone.

**A run with something to reset writes a backup.** A JSON file, `--dry-run`
included, holding the stored rows the run is about to delete: the tenant id,
the profile attributes and their prior values, the `ACCESSKEY#` rows, the RAG
rows with their index names, and the SSM parameter names. It refuses to
overwrite an existing file, and `--backup <path>` names it. A run that finds no
account provisioned in the region writes nothing.

There is no restore script yet. The file holds what one would need to re-create
the upstream tenant under the recorded tenant id and re-write the profile
attributes. Access keys cannot be restored: the file carries no secret material,
and a freshly minted key comes with a fresh secret that only the customer
creating it ever sees. The recorded `ACCESSKEY#` rows are the list of keys each
customer would have to re-create. RAG indexes would come back by re-enabling RAG
and letting the indexer sync.

**What the reset leaves in place.** The orchestrators are never called, so
upstream tenants, buckets and access keys stay where they are — the reset
assumes they are already gone. For a Forge region,
[`reset-forge-network.ts`](#resetting-a-stage-on-a-forge-network) deletes the
tenants as well. `OrgTable` holds membership only and is not
read. There is no DynamoDB PITR, so the printed plan is the only audit trail;
capture stdout with `| tee reset-region.log`.

Applying needs a role that can write UserInfoTable and RagIndexerTable, delete
SSM parameters, and call `s3vectors:GetVectorBucket` and
`s3vectors:DeleteIndex`. A read-only profile that can read the vector bucket
gets as far as the plan and the backup, then fails on the first write; one that
cannot stops before the scan.

## Resetting a stage on a Forge network

`reset-forge-network.ts` deletes every Forge tenant one stage owns on a Forge
network, then resets the stage's state for the network's region the same way
`reset-region-provisioning.ts` does. Use it to start a stage over on a network.

```bash
node bin/reset-forge-network.ts --network staging --stage $USER --dry-run
node bin/reset-forge-network.ts --network staging --stage staging
```

| Network   | Region         | Token secret              |
| --------- | -------------- | ------------------------- |
| `staging` | `eu-central-3` | `ForgeManagementApiToken` |

Forge cannot list tenants, and other stages share the network, so the tenants
are the `{orchestratorId}TenantId` values in the stage's UserInfoTable. The
Management API URL comes from the deployed `AccountDeletionWorker`'s
environment and the token from the stage's secret (or the app's fallback), so
no environment variables are needed. The token is never printed or written to
the backup.

A stage deployed with `SMELT=true` stores `host.docker.internal` URLs, which
the host may not resolve. Set the Lambda's variable in your shell to override
it:

```bash
FORGE_MANAGEMENT_API_URL=http://localhost:15110 \
  node bin/reset-forge-network.ts --network staging --stage local --dry-run
```

Each account's tenant is disabled and deleted first, with retries; a tenant
that is already gone counts as deleted. When the deletion still fails, the
account keeps all of its FilOne state, the run moves on, lists the account at
the end and exits 1. A re-run retries it.

Prompt, `--dry-run`, `--yes` and production refusal work as in
`reset-region-provisioning.ts`. The backup has the same format, plus `network`
and `managementApiUrl`; it cannot bring a deleted Forge tenant back. Besides
that script's permissions, the role needs `lambda:GetFunctionConfiguration`
and read access to the stage's SST secrets.

## Other Scripts

| Script                             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `convert-orgs-to-orgtable.ts`      | Move org membership into OrgTable, `admin` → `owner` (runbook: [docs/OrgConversionRunbook.md](../docs/OrgConversionRunbook.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `revert-org-conversion.ts`         | Undo `convert-orgs-to-orgtable.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `backfill-billing-to-org.ts`       | Copy each BillingTable subscription row to its org key, and `--verify` the result (runbook: [docs/BillingRekeyRunbook.md](../docs/BillingRekeyRunbook.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `revert-billing-backfill.ts`       | Undo `backfill-billing-to-org.ts` — deletes only the org rows it wrote                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `prefill-trial-entitlement-org.ts` | Stamp the org a trial went to on each pre-existing `TRIAL_ENTITLEMENT` claim, and record it on the account's own claim; dry run by default, `--execute` writes. Run before deploying PR 717 (multi-org part 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `rag-access.ts`                    | Enable, disable, or check RAG access for one email                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unlock-tenants.ts`                | Set one org's tenants to `active` in every provisioned region (lifts a trial-limit, grace or leftover lock), production included; changes no billing; dry run by default, `--execute` unlocks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `set-manual-billing.ts`            | Move one org onto manual billing, or `--revert` it into the paid grace period. `--contract` refuses a deleted org, checks the subscription belongs to the row's Stripe customer and is trialing, active, past_due, or unpaid with one active metered item on the stage usage worker's meter, prints the old and new subscription id, status, and billing mode, and prints that subscription's invoices in major units without changing them. A dry run prints a fingerprint. `--execute` requires `--confirmed` with that fingerprint and refuses when the fresh check differs. A row already on contract for a different subscription needs `--replace-subscription` of that stored id. The write is one transaction that also requires the org profile not to be deleting, then sets tenants active unless the org is deleting. It does not tag Stripe. Dry run by default |
| `extend-trial.ts`                  | Extend a trialing org's trial end (Stripe adds 7 days). The old non-production reset of Aurora and FTH is gone. Dry run by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `probe-trial-pause.ts`             | Check in the Stripe sandbox whether a metered trial can pause at or after trial end (it can't, as of FIL-1545); test key only, deletes what it creates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tail-logs.sh`                     | Tail CloudWatch logs for a Lambda function                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tail-tenant-setup-logs.sh`        | Tail logs for the Aurora tenant setup Lambda                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `reset-db.ts`                      | Reset the Aurora database for a stage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `reset-region-provisioning.ts`     | Un-provision one region for every account in a non-production stage (see above)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `reset-forge-network.ts`           | Delete a non-production stage's Forge tenants on one network and un-provision its region (see above)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `aurora-s3-env.ts`                 | Print Aurora S3 environment variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `aurora-preview-url.ts`            | Pre-signed GetObject URL for an Aurora object, plus a billing report for the owning account (deletion state, Stripe dashboard link, subscription status, latest usage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `aurora-demo.ts`                   | Demo script for Aurora S3 operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `account-deletion.ts`              | Report an org's account-deletion state, and start or re-drive the teardown worker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `fth-console-key.ts`               | Re-issue the per-tenant FTH console access key as `filone-console-v2`, prune the old key, and repair a tenant whose key FTH reported creating but does not have                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `forge-console-key.ts`             | Rotate the per-tenant console access key in every Forge region of a non-production stage to the next `filone-console-vN` (optionally only where it lacks permissions), and prune version N-1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fth-s3-env.ts`                    | Print FTH (us-east-1) S3 environment variables for one org, without `sst shell`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `check-ci-unit-tests.ts`           | Fail when `.github/workflows/packages-ci.yaml` does not unit-test exactly the packages `pnpm test:unit` tests; runs in pre-commit and in CI's `lint` job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

The invoke-only `TrialLimitChange` Lambda calls the same `extendTrial` function as `extend-trial.ts`. Its actions are `preview`, `apply`, and `getTrialInfo`. `getTrialInfo` takes `{ action: "getTrialInfo", orgId }` and GetItems `ORG#{orgId}` / `SUBSCRIPTION` on BillingTable. It returns `{ orgId, trialEndsAt, trialStorageLimitBytes, trialEgressLimitBytes, found }` and writes nothing.

### Shared helpers (`bin/lib/`)

| Module                     | What it holds                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `args.ts`                  | `--stage` (required, no default), `--execute`/`--dry-run`, usage and help                                  |
| `stage.ts`                 | One `sst state export` per run, table names from it, the resolved-name stage assertion, the region mapping |
| `sst-state.ts`             | One deployed table and its region from `sst state export`, for the flag scripts                            |
| `dynamo.ts`                | Paging a Scan to the end, decoding rows, and retrying a cancelled transaction                              |
| `run-lock.ts`              | The single lock row that keeps a migration and its revert off the same table at once                       |
| `billing-rekey.ts`         | What to do with each subscription row, and the exact items that carry it out                               |
| `billing-verify.ts`        | The checks behind `backfill-billing-to-org.ts --verify` — the flip PR's merge gate                         |
| `org-conversion.ts`        | The same, for the org membership conversion                                                                |
| `trial-entitlement-org.ts` | Which org a pre-existing trial claim was spent on, for `prefill-trial-entitlement-org.ts`                  |
| `extend-trial-cli.ts`      | The flag mapping and the before/after report for `extend-trial.ts`                                         |
| `region-reset.ts`          | What un-provisioning one region deletes, per account, and the plan the operator reads                      |
| `region-reset-run.ts`      | Scanning, backup, confirmation and the deletes for a region reset                                          |
| `forge-network.ts`         | The Forge networks, and each one's Management API URL and token for a stage                                |
