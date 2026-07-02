# porcelain

A project-level read model of GitHub, exposed to LLM agents over MCP.

porcelain mirrors everything that happens in a named set of GitHub repositories
(a "project") into a queryable store, keeps it in sync in real time through
webhooks, and serves it to Model Context Protocol clients over Streamable HTTP:
issues, pull requests with review and CI rollups, tasks (GitHub Projects v2),
users with their workload, comments, commits, releases, labels, milestones,
mirrored images, and a full audit log of deliveries.

The unit of scope is the **project**, not the repository: a project aggregates
any number of repos (and optional Projects v2 boards) under one namespace, and
every MCP tool is parameterized by `project_id`.

## Two deployments, one artifact

| | AWS (serverless) | Self-hosted |
|---|---|---|
| Compute | 2 Lambdas (arm64) behind Function URLs | 1 Docker container |
| Store | DynamoDB single table | SQLite (built-in `node:sqlite`) |
| Images | S3 bucket (optional) | local directory |
| Secrets | SSM Parameter Store (SecureString) | env vars / config file |
| Monthly cost | 0 within the permanent free tier (images bucket: cents, optional) | your metal |

The domain core is identical in both; adapters are selected by configuration
(hexagonal architecture, see docs/02-architecture.md).

## Quickstart: self-hosted

```sh
cp .env.example .env                 # fill WEBHOOK_SECRET (and GITHUB_TOKEN for backfill)
cp config.example.json config.json   # define your projects
docker compose up -d --build

# generate an API key and paste the printed entry into config.json apiKeys[]
docker compose exec porcelain node dist/entry/cli.js gen-key --id my-agent
docker compose restart porcelain

# bootstrap the mirror from the GitHub API
docker compose exec porcelain node dist/entry/cli.js backfill <project-id>
```

Point the GitHub webhook (repository or GitHub App) at
`https://your-host/webhook`, content type `application/json`, with the same
secret. The MCP endpoint is `https://your-host/mcp`.

## Quickstart: AWS

```sh
npm ci && npm run build:lambda
cd infra
cp terraform.tfvars.example terraform.tfvars   # never commit this file
terraform init && terraform apply
```

Outputs include the webhook URL (configure it on GitHub), the MCP URL (give it
to your agent), and a ready-made backfill invocation command. Defaults keep
the stack inside the permanently free allocations: provisioned DynamoDB 5/5
(+5/5 GSI), Lambda within the monthly request/GB-s grant, SSM standard
parameters, 14-day log retention, no API Gateway, no VPC, no NAT. The images
bucket is the single knowingly non-free resource; disable it with
`enable_image_bucket = false`.

## Connecting an agent

Any MCP client that speaks Streamable HTTP works. Authentication is a static
API key sent as a Bearer token (or `X-Porcelain-Key`):

```sh
# Claude Code
claude mcp add --transport http porcelain https://<mcp-url>/mcp \
  --header "Authorization: Bearer pcl_..."
```

For the Anthropic API, add the endpoint to `mcp_servers` with
`authorization_token`. The repository ships a skill
(`.claude/skills/porcelain-connect/`) that teaches an agent the connection and
usage patterns.

Key management: `porcelain gen-key` prints a key once and the config entry to
store (only the sha256 hash is kept); scope keys per project; revoke by
removing the entry.

## Tool surface (summary)

`list_projects`, `get_project`, `list_issues`, `get_issue`,
`list_pull_requests`, `get_pull_request`, `list_tasks`, `get_task`,
`list_users`, `get_user`, `who_is_working_on`, `search`,
`get_project_snapshot`, `list_attachments`, `get_image`, `list_events` -
all read-only, all project-scoped. Full contracts in docs/04-mcp-surface.md.

## Documentation

| Document | Content |
|---|---|
| docs/01-requirements.md | scope, functional and non-functional requirements |
| docs/02-architecture.md | components, stack rationale, cost map |
| docs/03-data-model.md | single-table design, edges, access patterns |
| docs/04-mcp-surface.md | tools, resources, prompts |
| docs/05-security.md | HMAC, API keys, SSM, IAM, image hardening |
| docs/06-operations.md | deploy runbooks, backfill, rotation, troubleshooting |

## Development

```sh
npm ci
npm run typecheck
npm test             # unit + integration (DynamoDB contract runs when
                     # PORCELAIN_TEST_DYNAMO points at DynamoDB Local)
npm run dev          # local server on :8737
```

Branches: `main` (stable), `dev` (integration), `feat/*` (features).
Requires Node 22.5+ (24 recommended; the SQLite store uses the built-in
`node:sqlite` module).
