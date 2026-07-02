# porcelain - Operations

## GitHub side (once per installation)

**GitHub App (recommended)** - create an App on the org with read-only
permissions: Contents (metadata), Issues, Pull requests, Checks, Projects.
Subscribe to events: issues, issue_comment, pull_request,
pull_request_review, pull_request_review_comment, push, label, milestone,
release, check_run, repository, projects_v2_item. Set the webhook URL to the
porcelain webhook endpoint and a strong secret. Install it on the member
repositories. Note the App id, installation id and download the private key.

**Repository webhooks + PAT (alternative)** - add a webhook per repo (same
URL, secret, content type `application/json`, same event list) and use a
fine-grained PAT for backfill. Projects v2 items only arrive through an App
or org webhook; without one, tasks fall back to issues.

## AWS runbook

1. `npm ci && npm run build:lambda` (artifacts under `dist/lambda/`).
2. `cd infra && cp terraform.tfvars.example terraform.tfvars`; set secrets
   preferably via `TF_VAR_webhook_secret`, `TF_VAR_github_token`,
   `TF_VAR_config_json` environment variables instead of the file.
   The config JSON must reference secrets as `ssm:` refs, for example
   `"secretRef": "ssm:/porcelain/webhook-secret"`.
3. `terraform init && terraform apply`.
4. Configure the GitHub webhook with the `webhook_url` output.
5. Backfill each project with the `backfill_command` output
   (direct Lambda invoke: `{"action":"backfill","projectId":"<id>"}`;
   add `"force":true` to re-run, `"repo":"owner/name"` to restrict).
6. Give the `mcp_url` output plus an API key to the agents.

Redeploying code: `npm run build:lambda && terraform apply` (hash change
updates both functions). Changing configuration: update the SSM parameter
(`terraform apply` with a new `config_json`, or edit the parameter directly);
Lambdas read it at cold start, so force new environments with
`aws lambda update-function-configuration` or just wait for recycling.

## Self-hosted runbook

See README quickstart. Data lives in the `porcelain-data` volume
(`/data/porcelain.db`, `/data/images/`); back it up by copying the volume.
The mirror is disposable: a fresh instance plus backfill rebuilds it.
Without Docker: `npm ci && npm run build && node dist/entry/serve.js` with
`PORCELAIN_CONFIG_PATH` set.

## API key lifecycle

- Create: `porcelain gen-key --id agent-x --projects acme` (CLI or container).
  The plaintext appears once; only the hash goes into config.
- Rotate: add the new entry, deploy config, switch the client, remove the old.
- Revoke: remove the entry from config and redeploy the parameter/file.

## Webhook secret rotation

GitHub sends each delivery signed with the current secret only. Rotate by
updating the SSM parameter (or env) and the GitHub webhook at the same time;
in-flight deliveries signed with the old secret will fail verification and
GitHub will show them as failed. Use per-project `webhookSecretRef` overrides
during staged migrations (both secrets verify during the overlap).

## Monitoring

- CloudWatch Logs: structured JSON lines from both functions
  (`level`, `msg`, fields). Alarm suggestions: Lambda Errors > 0,
  Throttles > 0, DynamoDB ThrottledRequests > 0.
- Audit from inside MCP: `list_events` shows every delivery and what changed.
- GitHub webhook page: recent deliveries with response codes
  (202 ignored, 200 processed/duplicate, 401 signature failure).

## Limits and behaviors worth knowing

- Webhook payloads are stored truncated at `events.maxPayloadBytes`
  (default 200 KB) with a `truncated` flag.
- Backfill is bounded by `backfill.maxPages` x 100 items per listing per
  repo, `commitPages` for commits, and `prDetailLimit` open PRs get
  review/file/check detail. Re-run with `force` after raising caps.
- Very large repositories: run backfill per repo (`--repo`) to stay inside
  the Lambda 15-minute limit, or run it from the CLI against the same table
  (the CLI honors `PORCELAIN_TABLE` and AWS credentials).
- Images: only hosts in `images.allowedHosts` are fetched, capped at
  `images.maxBytes`; failures never block ingestion.
- Deleting a repo from a project leaves its mirrored data; a cleanup pass is
  a documented follow-up, not built in.

## Extending storage: PostgresStore

Implement the `Store` interface (src/core/store.ts) against the SQLite schema
in docs/03-data-model.md (JSONB instead of TEXT). Register it in
`src/stores/index.ts`, and pass `tests/integration/store-contract.ts`.
Nothing else in the system changes.
