# porcelain - Data model

The model is designed query-first: the MCP tool surface (docs/04) defines the
access patterns, the access patterns define the keys. DynamoDB single-table is
the reference design; SQLite implements the same logical model relationally.

## Canonical entities

Every entity is `{ type, id, repo?, state?, updatedAt, data }` where `updatedAt`
is the last-write-wins clock (from GitHub's `updated_at` or the closest
equivalent; ties apply the write). `data` is the type-specific payload.

| type          | id (canonical)              | notable data fields |
|---------------|-----------------------------|---------------------|
| repo          | `owner/name`                | description, defaultBranch, private, topics, pushedAt |
| issue         | `owner/name#123`            | title, body, state, stateReason, labels[], assignees[], author, milestone, commentCount |
| pull_request  | `owner/name#456`            | title, body, state (open/closed/merged), draft, author, assignees[], requestedReviewers[], reviews{login:state}, checks{name:{status,conclusion}}, files{changed,additions,deletions,names[]}, linkedIssues[], base, head, mergedAt, mergedBy |
| task          | `pv2:<node_id>` or `issue:owner/name#123` | title, status, assignees[], projectNumber, fieldValues, contentRef, archived |
| user          | `login`                     | name, avatarUrl, siteAdmin (workload is computed from edges at read time, never stored) |
| label         | `owner/name#bug`            | color, description |
| milestone     | `owner/name#1`              | title, state, dueOn, description |
| comment       | `owner/name#123#<cid>`      | author, body, kind (issue/review), createdAt |
| commit        | `owner/name@<sha>`          | message, author, authorLogin, ref, timestamp |
| release       | `owner/name@tag`            | name, draft, prerelease, publishedAt, author |
| check_run     | `owner/name@<sha>#<slug>`   | name, status, conclusion, prNumbers[] |
| attachment    | `<sha256(sourceUrl)>`       | sourceUrl, mimeType, bytes, storedKey, parent (sk of owning entity), alt |

## DynamoDB single table

Table keys: `pk` (partition), `sk` (sort). All items of a project share
`pk = PROJECT#<projectId>`. A repository belonging to two projects is written
twice, once per project namespace; this duplication is intentional (projects
are the isolation and authorization boundary) and negligible at 25 GB scale.

Sort key scheme (issue/PR numbers zero-padded to 8 digits so ranges sort):

```
REPO#<owner/name>
ISSUE#<owner/name>#00000123
PR#<owner/name>#00000456
TASK#<taskId>
USER#<login>
LABEL#<owner/name>#<name>
MILESTONE#<owner/name>#<number>
COMMENT#<owner/name>#00000123#<commentId>
COMMIT#<owner/name>#<sha>
RELEASE#<owner/name>#<tag>
CHECK#<owner/name>#<sha>#<slug(name)>
ATTACH#<owner/name>#00000123#<hash>
EDGE#USER#<login>#<rel>#<TYPE>#<owner/name>#<number>     rel: assignee|author|reviewer
EDGE#LABEL#<slug(label)>#<TYPE>#<owner/name>#<number>
EDGE#ISSUELINK#<owner/name>#00000123#PR#<owner/name>#00000456
META#<key>                                                backfill cursors, project info
DELIVERY#<guid>                                           idempotency marker (TTL)
EVENT#<receivedAtIso>#<guid>                              audit record (TTL)
```

### Access patterns to queries

| MCP need | Query |
|----------|-------|
| List issues/PRs/tasks by recency, optional state/repo filter | GSI1: `gsi1pk = PROJECT#<id>#T#<TYPE>`, `gsi1sk = <updatedAt>`, descending, filter on `state`/`repo` |
| Get one entity (+details) | GetItem on pk+sk; comments/attachments via `begins_with(sk, prefix)` on the base table |
| Everything a user is involved in (assigned, authored, reviewing) | `begins_with(sk, "EDGE#USER#<login>#")` |
| Everything under a label / who works on topic X | `begins_with(sk, "EDGE#LABEL#<slug>#")` |
| PRs linked to an issue | `begins_with(sk, "EDGE#ISSUELINK#<repo>#<number>#")` |
| Audit trail | `begins_with(sk, "EVENT#")` descending |
| Idempotency | conditional PutItem on `DELIVERY#<guid>` |

**Edges instead of user/label GSIs.** Assignees, reviewers and labels are
multi-valued; a GSI can index only one value per item. Each upsert therefore
writes small denormalized edge items (title, state, url, updatedAt inside) next
to the entity, and reads answer straight from the edge partition without
follow-up gets. The entity item records its `edgeSks` so the store can
reconcile: edges removed by the new version are deleted in the same upsert.

**GSI1 (the only GSI).** `gsi1pk`/`gsi1sk` exist only on primary entity items.
One GSI keeps provisioned capacity (5 RCU/WCU table + 5/5 GSI) comfortably
inside the permanent 25/25 free allocation. State filtering uses a filter
expression, which is acceptable because a per-project-per-type partition is
small (thousands of items, not millions); this trade is documented rather than
accidental.

**TTL.** `DELIVERY#` and `EVENT#` items carry `expiresAt` (epoch seconds,
default 30 days, configurable). DynamoDB TTL deletion is free and keeps the
audit log inside the 25 GB quota.

**Size caps.** Raw webhook payloads stored in `EVENT#` items are truncated at
200 KB (DynamoDB item limit is 400 KB); a `truncated` flag is set. Mirrored
images are capped (default 5 MB) at download time.

## SQLite schema (self-hosted)

```sql
CREATE TABLE items (
  project_id TEXT NOT NULL, sk TEXT NOT NULL,
  type TEXT NOT NULL, state TEXT, repo TEXT,
  updated_at TEXT NOT NULL, data TEXT NOT NULL,
  edge_sks TEXT, expires_at INTEGER,
  PRIMARY KEY (project_id, sk)
);
CREATE INDEX items_by_type ON items (project_id, type, updated_at DESC);
CREATE TABLE deliveries (guid TEXT PRIMARY KEY, received_at TEXT, expires_at INTEGER);
```

Edges and events are `items` rows (their sk prefixes make them addressable);
prefix queries compile to `sk >= ? AND sk < ?` range scans on the primary key.
Expired rows are purged opportunistically. `PostgresStore` (future) can lift
this schema verbatim, swapping TEXT JSON for JSONB.

## Blob keys (images)

`<projectId>/<sha256(sourceUrl)>.<ext>` in the S3 bucket or under the local
directory. Content-addressing by source URL makes mirroring idempotent and
survives re-delivery and backfill overlap.

## Consistency model

- **Idempotency**: first write of `DELIVERY#<guid>` wins; retries and GitHub
  redeliveries become no-ops before normalization runs.
- **Ordering**: upserts compare `updatedAt` and skip stale writes, so delayed
  deliveries cannot regress state. Sub-entities carried by a newer parent event
  (for example the issue object inside `issue_comment`) upsert through the same
  gate.
- **Read-modify-write** (review rollups, check rollups onto PRs) happens in the
  ingest path, which is effectively single-writer per entity at project scale;
  a lost update between two near-simultaneous deliveries self-heals on the next
  event for that entity or on backfill.
