# porcelain

A project-level read model of GitHub, exposed to LLM agents over MCP.

porcelain mirrors everything that happens in a named set of GitHub repositories
(a "project") into a queryable store, kept in sync in real time via webhooks,
and serves it to Model Context Protocol clients over Streamable HTTP.

Status: under construction. See `docs/` for the design documents.
