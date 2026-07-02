# porcelain - Requirements

Closed on 2026-07-02. This document is the contract for the rest of the project.

## Purpose

porcelain maintains a **project-level read model** of GitHub: a mirror of all
relevant data from a named set of repositories (and optionally GitHub Projects v2
boards), kept in sync in real time through webhooks, and exposed to LLM agents
through the Model Context Protocol (MCP) with low latency and stable structure.

A **project** is a configuration-defined aggregate: `{ id, name, repos[], projectsV2[] }`.
All data from member repositories is stored and queried under the project namespace.
The unit of scope is the project, never the repository.

## Functional requirements

FR1. **Ingestion.** Every GitHub webhook delivery is verified (HMAC SHA-256,
     `X-Hub-Signature-256`), deduplicated by `X-GitHub-Delivery` GUID, normalized
     into canonical entities and upserted into the store for every project that
     contains the source repository. Out-of-order deliveries resolve by
     last-write-wins on `updated_at`.

FR2. **Entities captured.** Repositories, issues (state, labels, assignees,
     milestone, body, comments, linked PRs), pull requests (state, reviewers,
     review states, checks, linked issues, file summary, merge data), tasks
     (unified abstraction over Projects v2 items and, as fallback, issues),
     users enriched with their relation to tasks (assignments, authored and
     review load), labels, milestones, comments, commits (ref, message, author),
     releases/tags, check runs.

FR3. **Attachments.** Images referenced in issue/PR/comment bodies are mirrored
     into a blob store (S3 on AWS, local directory when self-hosted) and served
     through MCP. This also survives the expiry of GitHub's signed
     `private-user-images` URLs.

FR4. **Audit log.** Every webhook delivery is stored (raw payload, truncated at a
     size cap, plus normalization summary) with a TTL so the free storage quota
     is respected.

FR5. **Backfill.** Adding a repository to a project triggers (or allows manually
     triggering) a bootstrap through the GitHub REST/GraphQL APIs so the mirror
     does not depend on future events only. Backfill is resumable and rate-aware.

FR6. **MCP service.** Read-only MCP server over Streamable HTTP exposing, at
     minimum: `list_projects`, `get_project`, `list_issues`, `get_issue`,
     `list_pull_requests`, `get_pull_request`, `list_tasks`, `get_task`,
     `list_users`, `get_user`, `search`, `get_project_snapshot`,
     `who_is_working_on`, plus attachment access. Resources and prompts where
     they add value.

FR7. **Genericity.** No business logic tied to any concrete project or domain.
     A project exists only as configuration (id, name, member repos, webhook
     secret, API keys, store backend, AWS parameters). Configuration is
     validated at startup.

## Non-functional requirements

NF1. **Cost.** The AWS deployment must run at zero fixed cost on the permanent
     Always Free tier: Lambda (Function URLs, not API Gateway), DynamoDB
     (provisioned capacity within the free 25 RCU/WCU, single table under 25 GB),
     SSM Parameter Store standard parameters, CloudWatch Logs with short
     retention. No NAT gateways, no VPC attachment, no EC2/RDS, no idle EIPs.
     Exception, explicitly accepted by the owner: the optional S3 bucket for
     mirrored images (cents per month at project scale, disabled by a variable).

NF2. **Portability.** Hexagonal architecture: a domain core behind a `Store`
     port (plus a `BlobStore` port) with interchangeable adapters. The same
     artifact runs as AWS Lambdas (DynamoDB + S3) and as a single Docker
     container (SQLite + local directory) with no AWS dependency.

NF3. **Security.** MCP clients authenticate with API keys presented as
     `Authorization: Bearer` (or `X-Porcelain-Key`). Only salted hashes of keys
     are stored; keys support per-project scope and revocation. Webhook secrets
     and key hashes live in SSM SecureString parameters (AWS) or environment
     variables/config file (self-hosted). Least-privilege IAM per Lambda.
     No secrets in code or in plain Terraform state.

NF4. **Infrastructure as code.** Fully parameterized Terraform with cheap
     defaults and a `terraform.tfvars.example`. Local state by default; S3
     backend documented as an option.

NF5. **Repository conventions.** Branches `main` (stable), `dev` (integration),
     `feat/*` (features). Root folders: `src/`, `infra/`, `docs/`, `tests/`
     (fixed on 2026-07-02). CI via GitHub Actions. No emojis anywhere in the
     repository or its history.

## Out of scope (v1)

- Write operations against GitHub (the mirror never mutates upstream).
- Full OAuth 2.1 authorization server for MCP (see docs/05-security.md for the
  recorded decision).
- `PostgresStore` (documented as an extension point only).
- GitHub Discussions, wiki, deployments, security advisories (the normalizer is
  extensible; these are documented as future event handlers).

## Acceptance criteria

- A webhook delivery for any supported event type results in queryable, correctly
  keyed entities in both DynamoDB and SQLite through the same core code path.
- Duplicate deliveries (same GUID) are ignored; older `updated_at` payloads never
  overwrite newer state.
- An MCP client with a valid key scoped to project P can call every tool for P
  and is rejected with 401/403 for other projects; a revoked key stops working.
- `terraform apply` with defaults creates a stack whose monthly cost is zero
  except the optional image bucket.
- `docker compose up` starts a fully working self-hosted instance with no AWS
  credentials present.
- The test suite covers signature verification, idempotency, out-of-order
  handling, normalization of every supported event, both stores, and the MCP
  tool surface end to end.
