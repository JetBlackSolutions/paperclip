# Instance configuration switches

Environment switches and startup configuration that are not part of everyday local development.

## Internal Connection Token Brokers

Paperclip Cloud connector identities support `development`, `test`, `staging`,
and `production`. To enroll a self-hosted instance against the test broker, set
`PAPERCLIP_CLOUD_CONNECTOR_BASE_URL=https://test.paperclip.app`; its environment
is inferred as `test`. Managed instances also receive
`PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT=test`. Standard Cloud broker hosts reject
identities for another environment, and enrollment keys remain local to the
selected broker.

Connection token exchanges carry a resolved parent credential, so their URLs
are public-only by default even in local/private deployments. To intentionally
use an internal broker, configure an exact hostname allowlist:

```sh
PAPERCLIP_TOKEN_BROKER_ALLOWED_HOSTS=broker.internal.example,10.0.0.42
```

Entries are comma- or whitespace-separated exact hostnames (no wildcards). The
host configured by `PAPERCLIP_PAGES_API_URL` is included automatically. Every
broker hostname is resolved once and the request is pinned to the approved
address; IPv4 and IPv6 link-local destinations remain denied even when their
host is allowlisted.

## HTTP Adapter Private Endpoints

HTTP adapters can call public HTTP(S) endpoints by default. Requests use the
same DNS-pinning guard as remote connections, do not follow redirects, and
reject loopback, RFC1918/private, and link-local or cloud-metadata destinations.

Server owners can opt a trusted private service in with a comma-separated list
of exact origins:

```sh
PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=http://hooks.internal.example:8080,https://10.0.0.42
```

Each entry must contain only a scheme, hostname, and optional port. Paths,
credentials, query strings, fragments, and wildcards are ignored. Matching is
by exact normalized origin, so allowing one port does not allow another.
Link-local destinations remain denied even when explicitly listed.

## Remote MCP Private Endpoints

A public authenticated deployment (`authenticated` mode, `public` exposure)
rejects remote MCP connections to loopback, RFC1918/private, and link-local
addresses. Server owners can opt a trusted private MCP server in, such as one
reached over a private link, with a comma-separated list of exact origins:

```sh
PAPERCLIP_MCP_PRIVATE_ENDPOINT_ALLOWLIST=http://10.10.0.1:3000
```

The entries follow the same rules as the HTTP adapter allowlist: scheme,
hostname, and optional port only, matched by exact origin. The check applies
both when a connection is saved and when each MCP request is sent, with DNS
results pinned. Link-local destinations remain denied even when listed. A
listed origin may use plain `http`, for a link that is already private or
encrypted (such as WireGuard); every other connector server URL still needs HTTPS.

## Self-Hosted Honcho

The Honcho memory connector uses Honcho's hosted MCP server
(`https://mcp.honcho.dev`) by default. To use a self-hosted Honcho instead, run
Honcho's MCP server next to your Honcho API (it reads the API address from its
own `HONCHO_API_URL`) and point Paperclip at it:

```sh
PAPERCLIP_HONCHO_MCP_URL=http://10.10.0.1:3000/mcp
```

New Honcho connections then use that server, with the same API key and
workspace fields. Existing connections keep the address they were saved with. On a public authenticated deployment, a private address also needs its
origin in `PAPERCLIP_MCP_PRIVATE_ENDPOINT_ALLOWLIST`.

## Company Deletion Toggle

Company deletion is intended as a dev/debug capability and can be disabled at runtime:

```sh
PAPERCLIP_ENABLE_COMPANY_DELETION=false
```

Default behavior:

- `local_trusted`: enabled
- `authenticated`: disabled

## Cloud startup configuration

Cloud stores nonsecret startup choices in a private PostgreSQL singleton.
Bootstrap connection credentials stay in the supplied environment. A bounded
one-time config-file seed preserves existing choices, then later starts use the
database without loading home `.env` files or repairing worktree config. See
[Cloud runtime configuration](cloud-runtime-configuration.md) for field ownership,
secret handling, initialization order and migration interfaces.
