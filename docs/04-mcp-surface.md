# porcelain - MCP surface

Transport: Streamable HTTP, stateless (single JSON response per POST; no
session id; GET/DELETE answer 405). Endpoint: `/mcp`. Authentication: see
docs/05-security.md.

All tools are read-only. Every tool that touches project data takes
`project_id` and enforces the caller's key scope. List tools accept
`limit` (default 30, max 100) and an opaque `cursor`, and return
`{ items, nextCursor? }`. Results are JSON in a single text content block,
except `get_image`, which returns an MCP image content block.

## Tools

| Tool | Parameters | Returns |
|------|------------|---------|
| `list_projects` | - | projects visible to the key: id, name, repos, counts omitted (cheap) |
| `get_project` | `project_id` | config view plus live counts (repos, open issues, open PRs, tasks) |
| `list_issues` | `project_id`, `state?` (open/closed/all), `repo?`, `label?`, `assignee?`, `updated_since?`, `limit?`, `cursor?` | issue summaries, newest first |
| `get_issue` | `project_id`, `repo`, `number` | full issue, comments, linked PRs, attachments |
| `list_pull_requests` | `project_id`, `state?` (open/closed/merged/all), `repo?`, `author?`, `reviewer?`, `limit?`, `cursor?` | PR summaries with review and check rollups |
| `get_pull_request` | `project_id`, `repo`, `number` | full PR: reviews, checks, files summary, linked issues, comments, attachments |
| `list_tasks` | `project_id`, `status?`, `assignee?`, `limit?`, `cursor?` | unified tasks (Projects v2 items; falls back to open issues when no board is configured) |
| `get_task` | `project_id`, `task_id` | full task including raw field values and content reference |
| `list_users` | `project_id` | users seen in the project |
| `get_user` | `project_id`, `login` | user plus workload: assigned issues/tasks, open PRs authored, review queue with pending/done state |
| `who_is_working_on` | `project_id`, `topic` | matches topic against labels, then against open issue/PR/task titles and bodies; groups results by user with their items |
| `search` | `project_id`, `query`, `types?` (issue/pull_request/task/comment) | ranked matches with type, id, title, snippet |
| `get_project_snapshot` | `project_id` | one-call project state: counts by type and state, tasks by status, recently updated items, active users, recent events |
| `list_attachments` | `project_id`, `repo?`, `number?` | mirrored images metadata |
| `get_image` | `project_id`, `attachment_id` | the image itself as MCP image content (base64) |
| `list_events` | `project_id`, `limit?`, `cursor?` | audit log entries (delivery id, event, action, repo, summary), newest first |

Errors: unknown project or entity returns a tool error with an explanatory
message (never a protocol error); scope violations return the same shape as
unknown project to avoid existence leaks.

## Resources

| URI | Content |
|-----|---------|
| `porcelain://{project_id}/snapshot` | same payload as `get_project_snapshot`, for clients that prefer resource reads |
| `porcelain://{project_id}/events/recent` | last 50 audit entries |

## Prompts

| Prompt | Arguments | Purpose |
|--------|-----------|---------|
| `project_standup` | `project_id` | instructs the model to compose a standup-style report from the snapshot, open PRs and recent events |
| `find_owner` | `project_id`, `topic` | instructs the model to use `who_is_working_on` and `get_user` to identify the right person for a topic |

## Design notes

- `search` and the text half of `who_is_working_on` scan the project's items
  (capped) and rank in memory. At project scale (thousands of open items) this
  is single-digit milliseconds and keeps both stores on one code path; a
  dedicated FTS index is a documented SQLite-only optimization, not v1.
- Tasks are Projects v2 items when boards are configured. `list_tasks` falls
  back to presenting open issues as tasks when a project has no board, so
  agents get one stable abstraction either way.
- Workload data (`get_user`, `who_is_working_on`) reads only edge partitions:
  one query per user, no scatter-gather over entities.
