# porcelain - Architecture

## Context

```
                 GitHub (App or repo webhooks)          GitHub REST/GraphQL
                            |                                   ^
                            v  signed POST                      | backfill
             +-----------------------------+     +--------------+---------+
             |  Ingest transport           |     |  Backfill runner       |
             |  (Lambda URL / HTTP route)  |     |  (invoke / CLI)        |
             +--------------+--------------+     +-----------+------------+
                            |   verify HMAC, dedupe          |
                            v                                v
             +----------------------------------------------------------+
             |                       CORE (domain)                      |
             |  normalize -> canonical entities -> upsert (LWW) + edges |
             |  image extraction -> BlobStore                           |
             +-----+----------------------------+-----------------------+
                   |  Store port                |  BlobStore port
        +----------+-----------+     +----------+-----------+
        | DynamoStore | Sqlite |     |  S3Blob  |  FsBlob   |
        +----------------------+     +----------------------+
                   ^
                   |  QueryService (read side)
             +-----+----------------------------+
             |  MCP server (Streamable HTTP)    |
             |  tools / resources / prompts     |
             |  Bearer API key auth             |
             +----------------------------------+
                            ^
                            |  MCP client (Anthropic agent)
```

The core never imports an adapter. Adapters are selected by configuration at
startup. The same core serves two deployment topologies:

- **AWS**: two Lambdas (ingest, MCP) behind Lambda Function URLs, DynamoDB
  single table, S3 for images, SSM for secrets and config.
- **Self-hosted**: one Node process in a container serving both endpoints,
  SQLite file, local image directory, env/file configuration.

Two Lambdas rather than one keeps IAM strictly least-privilege (the MCP Lambda
has no write permission on the table) at zero extra cost.

## Stack decision

**TypeScript on Node.js 22 (Lambda) / 24 (container and dev), ESM.**

Rationale, against the alternatives considered (Go, Python, Rust):

- The MCP TypeScript SDK is the reference implementation and tracks the spec
  (Streamable HTTP included) faster than any other SDK. This project is
  MCP-first, so SDK maturity dominates the choice.
- Single language across Lambda handlers, the self-hosted server, the CLI and
  the tests; no duplicated domain code.
- Cold starts for a bundled Node handler (esbuild, no VPC) are in the tens of
  milliseconds range on arm64, well inside interactive latency for MCP calls.
- Webhook payloads and GitHub API responses are JSON; a structural type system
  over JSON is the cheapest correctness tool available here.
- Go would give smaller cold starts and Rust smaller memory, but both pay a
  slower iteration speed and a less mature MCP SDK; Python's cold start and
  dependency weight are worse with no offsetting advantage.

Supporting choices:

- **arm64 Lambdas**: same free-tier GB-seconds buy roughly 20 percent more
  compute than x86.
- **SQLite via `node:sqlite`** (built into Node 22.5+/24): zero native
  dependencies, no compile step in the Docker build. The sqlite adapter is
  loaded with a dynamic import so Lambda bundles never touch it.
- **AWS SDK v3 provided by the Lambda runtime** is used at runtime (kept as a
  dev dependency, marked external in the bundle): smaller artifacts, and the
  container image does not carry AWS code at all.
- **esbuild** bundles the two Lambda entrypoints; **tsc** builds the container.
- **vitest** for tests; fixtures are real-shaped webhook payloads.

## MCP transport

Streamable HTTP in **stateless mode**: every POST creates a short-lived server
instance, executes the JSON-RPC messages in the body, and answers with a single
`application/json` response (no `Mcp-Session-Id` issued; GET returns 405, which
the spec permits when the server does not offer a standalone SSE stream).
Stateless mode is the only shape that fits Lambda's execution model, and the
self-hosted server uses the same path so both topologies stay behaviorally
identical. Long-lived SSE streaming adds nothing to a read-only mirror whose
tool calls return in milliseconds.

## Cost map (AWS)

| Component        | Service                    | Free tier (permanent)             | Expected usage            |
|------------------|----------------------------|-----------------------------------|---------------------------|
| Ingest + MCP     | Lambda, arm64              | 1M requests + 400k GB-s per month | thousands of requests     |
| HTTP entry       | Lambda Function URLs       | free (no API Gateway)             | -                         |
| Store            | DynamoDB, provisioned      | 25 GB + 25 RCU/WCU                | 5/5 table + 5/5 GSI       |
| Secrets/config   | SSM standard parameters    | free                              | a handful of parameters   |
| Logs             | CloudWatch Logs            | 5 GB ingest                       | short retention (14 days) |
| KMS (SSM decrypt)| aws/ssm managed key        | 20k requests per month            | cached, near zero         |
| Images           | S3 Standard                | none for new accounts             | cents; optional, off-able |

Deliberately absent: API Gateway, NAT, VPC attachment, EC2, RDS, EBS, EIPs.
DynamoDB uses provisioned mode by default because the permanent free tier
covers provisioned capacity, not on-demand requests; a variable switches to
on-demand for spiky workloads if the owner accepts the cost.

## Repository layout

```
src/
  core/     domain: types, config, auth, hmac, normalize, ingest, query,
            backfill, github client, image mirroring, store ports
  stores/   adapters: memory, sqlite (node:sqlite), dynamo; blob: fs, s3, memory
  mcp/      MCP server assembly and stateless Streamable HTTP handling
  http/     transport-agnostic webhook request handling
  entry/    executables: cli, self-hosted server, lambda handlers
infra/      Terraform (fully parameterized, cheap defaults)
docs/       these documents
tests/      integration tests and webhook fixtures (unit tests live in src/)
```

## Extension points

- `Store` port: `PostgresStore` would implement the same nine methods; the
  SQLite schema in docs/03 is a working template for it.
- `normalizeEvent`: one function per GitHub event type; unhandled events are
  recorded in the audit log and ignored. Adding Discussions is one handler.
- `BlobStore`: any object store fits behind put/get/exists.
