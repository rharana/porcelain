import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthContext } from '../core/auth.js';
import { canAccessProject } from '../core/auth.js';
import type { PorcelainConfig } from '../core/config.js';
import { QueryService, UserFacingError } from '../core/query.js';
import type { BlobStore, Store } from '../core/store.js';

/**
 * The read-only MCP tool surface (docs/04-mcp-surface.md). A server instance
 * is built per request (stateless transport) and closes over the caller's
 * auth context; scope failures are indistinguishable from missing projects.
 */

export interface McpDeps {
  config: PorcelainConfig;
  store: Store;
  blobs?: BlobStore;
  auth: AuthContext;
}

const VERSION = '0.1.0';

export function buildMcpServer(deps: McpDeps): McpServer {
  const { config, store, blobs, auth } = deps;
  const query = new QueryService(store, config);
  const server = new McpServer({ name: 'porcelain', version: VERSION });

  const guard = (projectId: string) => {
    if (!canAccessProject(auth, projectId)) {
      throw new UserFacingError(`unknown project "${projectId}"`);
    }
  };

  const json = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }],
  });

  const run = async (fn: () => Promise<unknown>) => {
    try {
      return json(await fn());
    } catch (err) {
      if (err instanceof UserFacingError) {
        return { content: [{ type: 'text' as const, text: err.message }], isError: true };
      }
      throw err;
    }
  };

  const projectArg = { project_id: z.string().describe('Project id (see list_projects)') };
  const paging = {
    limit: z.number().int().min(1).max(100).optional().describe('Page size, default 30'),
    cursor: z.string().optional().describe('Opaque cursor from a previous call'),
  };

  server.registerTool(
    'list_projects',
    { description: 'Projects this key can read: id, name, member repositories, boards.' },
    async () => json(query.listProjects((id) => canAccessProject(auth, id))),
  );

  server.registerTool(
    'get_project',
    { description: 'Project configuration plus live counts by entity state.', inputSchema: projectArg },
    async ({ project_id }) =>
      run(async () => {
        guard(project_id);
        return query.getProject(project_id);
      }),
  );

  server.registerTool(
    'list_issues',
    {
      description: 'Issues in a project, newest first. Filter by state, repo, label or assignee.',
      inputSchema: {
        ...projectArg,
        state: z.enum(['open', 'closed', 'all']).optional(),
        repo: z.string().optional().describe('owner/name'),
        label: z.string().optional(),
        assignee: z.string().optional().describe('GitHub login'),
        updated_since: z.string().optional().describe('ISO timestamp'),
        ...paging,
      },
    },
    async ({ project_id, state, repo, label, assignee, updated_since, limit, cursor }) =>
      run(async () => {
        guard(project_id);
        return query.listIssues(project_id, { state, repo, label, assignee, updatedSince: updated_since, limit, cursor });
      }),
  );

  server.registerTool(
    'get_issue',
    {
      description: 'Full issue: body, comments, linked pull requests, attachments.',
      inputSchema: { ...projectArg, repo: z.string().describe('owner/name'), number: z.number().int() },
    },
    async ({ project_id, repo, number }) =>
      run(async () => {
        guard(project_id);
        return query.getIssue(project_id, repo, number);
      }),
  );

  server.registerTool(
    'list_pull_requests',
    {
      description: 'Pull requests with review and check rollups, newest first.',
      inputSchema: {
        ...projectArg,
        state: z.enum(['open', 'closed', 'merged', 'all']).optional(),
        repo: z.string().optional(),
        author: z.string().optional(),
        reviewer: z.string().optional(),
        ...paging,
      },
    },
    async ({ project_id, state, repo, author, reviewer, limit, cursor }) =>
      run(async () => {
        guard(project_id);
        return query.listPullRequests(project_id, { state, repo, author, reviewer, limit, cursor });
      }),
  );

  server.registerTool(
    'get_pull_request',
    {
      description: 'Full pull request: reviews, checks, files summary, comments, attachments.',
      inputSchema: { ...projectArg, repo: z.string(), number: z.number().int() },
    },
    async ({ project_id, repo, number }) =>
      run(async () => {
        guard(project_id);
        return query.getPullRequest(project_id, repo, number);
      }),
  );

  server.registerTool(
    'list_tasks',
    {
      description:
        'Unified tasks (GitHub Projects v2 items; open issues when no board is configured).',
      inputSchema: { ...projectArg, status: z.string().optional(), assignee: z.string().optional(), ...paging },
    },
    async ({ project_id, status, assignee, limit, cursor }) =>
      run(async () => {
        guard(project_id);
        return query.listTasks(project_id, { status, assignee, limit, cursor });
      }),
  );

  server.registerTool(
    'get_task',
    {
      description: 'One task with raw field values and its content reference.',
      inputSchema: { ...projectArg, task_id: z.string() },
    },
    async ({ project_id, task_id }) =>
      run(async () => {
        guard(project_id);
        return query.getTask(project_id, task_id);
      }),
  );

  server.registerTool(
    'list_users',
    { description: 'Users seen in the project.', inputSchema: projectArg },
    async ({ project_id }) =>
      run(async () => {
        guard(project_id);
        return query.listUsers(project_id);
      }),
  );

  server.registerTool(
    'get_user',
    {
      description:
        'A user and their workload: assigned issues and tasks, open PRs, review queue and pending review count.',
      inputSchema: { ...projectArg, login: z.string() },
    },
    async ({ project_id, login }) =>
      run(async () => {
        guard(project_id);
        return query.getUser(project_id, login);
      }),
  );

  server.registerTool(
    'who_is_working_on',
    {
      description:
        'Who works on a topic: matches labels first, then open item titles and bodies; grouped by user.',
      inputSchema: { ...projectArg, topic: z.string() },
    },
    async ({ project_id, topic }) =>
      run(async () => {
        guard(project_id);
        return query.whoIsWorkingOn(project_id, topic);
      }),
  );

  server.registerTool(
    'search',
    {
      description: 'Text search over issues, pull requests, tasks and comments.',
      inputSchema: {
        ...projectArg,
        query: z.string(),
        types: z.array(z.enum(['issue', 'pull_request', 'task', 'comment'])).optional(),
      },
    },
    async ({ project_id, query: q, types }) =>
      run(async () => {
        guard(project_id);
        return query.search(project_id, q, types);
      }),
  );

  server.registerTool(
    'get_project_snapshot',
    {
      description:
        'One-call project state: counts, tasks by status, recently updated items, active users, recent events.',
      inputSchema: projectArg,
    },
    async ({ project_id }) =>
      run(async () => {
        guard(project_id);
        return query.getSnapshot(project_id);
      }),
  );

  server.registerTool(
    'list_attachments',
    {
      description: 'Mirrored images referenced by issues, PRs and comments.',
      inputSchema: { ...projectArg, repo: z.string().optional(), number: z.number().int().optional() },
    },
    async ({ project_id, repo, number }) =>
      run(async () => {
        guard(project_id);
        return query.listAttachments(project_id, repo, number);
      }),
  );

  server.registerTool(
    'get_image',
    {
      description: 'Fetch a mirrored image by attachment id (from list_attachments or entity details).',
      inputSchema: { ...projectArg, attachment_id: z.string() },
    },
    async ({ project_id, attachment_id }) => {
      try {
        guard(project_id);
        const query2 = new QueryService(store, config);
        const pointer = await query2.getAttachmentPointer(project_id, attachment_id);
        const blob = blobs ? await blobs.get(pointer.storedKey) : null;
        if (!blob) throw new UserFacingError(`attachment ${attachment_id} has no stored content`);
        return {
          content: [
            {
              type: 'image' as const,
              data: Buffer.from(blob.bytes).toString('base64'),
              mimeType: blob.contentType,
            },
          ],
        };
      } catch (err) {
        if (err instanceof UserFacingError) {
          return { content: [{ type: 'text' as const, text: err.message }], isError: true };
        }
        throw err;
      }
    },
  );

  server.registerTool(
    'list_events',
    {
      description: 'Audit log of webhook deliveries, newest first.',
      inputSchema: { ...projectArg, ...paging },
    },
    async ({ project_id, limit, cursor }) =>
      run(async () => {
        guard(project_id);
        return query.listEvents(project_id, { limit, cursor });
      }),
  );

  server.registerResource(
    'project-snapshot',
    new ResourceTemplate('porcelain://{projectId}/snapshot', { list: undefined }),
    { description: 'Same payload as get_project_snapshot.' },
    async (uri, { projectId }) => {
      const id = String(projectId);
      guard(id);
      const snapshot = await query.getSnapshot(id);
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(snapshot, null, 1) }],
      };
    },
  );

  server.registerResource(
    'recent-events',
    new ResourceTemplate('porcelain://{projectId}/events/recent', { list: undefined }),
    { description: 'Last 50 audit entries.' },
    async (uri, { projectId }) => {
      const id = String(projectId);
      guard(id);
      const events = await query.listEvents(id, { limit: 50 });
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(events, null, 1) }],
      };
    },
  );

  server.registerPrompt(
    'project_standup',
    {
      description: 'Compose a standup-style report for a project.',
      argsSchema: { project_id: z.string() },
    },
    ({ project_id }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Prepare a standup report for project "${project_id}".`,
              'Call get_project_snapshot first, then list_pull_requests (state: open)',
              'and list_events. Summarize: what changed recently, which PRs wait on',
              'review (name reviewers), which checks fail, and which tasks moved.',
              'Keep it under 300 words, plain text.',
            ].join(' '),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'find_owner',
    {
      description: 'Identify the right person for a topic.',
      argsSchema: { project_id: z.string(), topic: z.string() },
    },
    ({ project_id, topic }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Find who owns "${topic}" in project "${project_id}".`,
              'Call who_is_working_on, then get_user for the top candidates and pick',
              'the person with the most direct involvement and the least review backlog.',
              'Answer with the login and a one-sentence justification.',
            ].join(' '),
          },
        },
      ],
    }),
  );

  return server;
}
