---
name: porcelain-connect
description: Connect to a porcelain MCP server (project-level GitHub mirror) and use its tools effectively. Use when the user mentions porcelain, asks to inspect a GitHub project mirror, or provides a porcelain MCP URL and API key.
---

# Connecting to porcelain

porcelain is a read-only MCP server that mirrors a set of GitHub repositories
("a project") in near real time: issues, pull requests with review and CI
rollups, tasks (Projects v2), users with workload, comments, commits,
releases, mirrored images, and an audit log.

## Connection

Transport is Streamable HTTP in stateless JSON mode (POST only). Auth is a
static API key sent as a Bearer token; `X-Porcelain-Key: <key>` also works.

Claude Code:

```sh
claude mcp add --transport http porcelain <MCP_URL> \
  --header "Authorization: Bearer <API_KEY>"
```

Anthropic API (`mcp_servers` in a messages request):

```json
{
  "type": "url",
  "url": "<MCP_URL>",
  "name": "porcelain",
  "authorization_token": "<API_KEY>"
}
```

A 401 means missing/invalid key. Keys are scoped: projects outside the key's
scope answer exactly like nonexistent projects, so do not infer existence
from errors.

## Usage patterns

- Start with `list_projects`, then `get_project_snapshot(project_id)` for a
  one-call overview (counts, recently updated, active users, recent events).
- "Who is working on X?": `who_is_working_on(project_id, topic)` first
  (matches labels, then open item text), then `get_user(project_id, login)`
  for full workload (assigned, open PRs, pending review count).
- Review-queue questions: `list_pull_requests(state: "open")` returns review
  and check rollups per PR; `reviewer:` filters by pending reviewer.
- Cross-references: `get_issue` lists linked PRs; `get_pull_request` lists
  linked issues (closing keywords).
- Every list tool paginates: pass `limit` (max 100) and the returned
  `nextCursor` as `cursor`. Results are newest first.
- Images from issue/PR/comment bodies are mirrored: ids appear in
  `attachments` of detail calls and via `list_attachments`; fetch pixels with
  `get_image(project_id, attachment_id)` (returns image content).
- The mirror syncs via webhooks within seconds; `list_events` shows the exact
  deliveries if freshness is in doubt. Do not ask porcelain to write to
  GitHub; it is a mirror.
