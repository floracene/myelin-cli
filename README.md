# @floracene/myelin-cli

Command-line interface for Myelin. Uses the same Clerk OAuth sign-in, permissions, and tenant MCP transport (`/__platform/mcp`) as Myelin MCP clients, without loading tool schemas into agent context up front.

## Requirements

- Node.js 22 or newer

## Install

```sh
npm install -g @floracene/myelin-cli
```

Or run without installing:

```sh
npx @floracene/myelin-cli --help
```

## Accept the external agent data notice

Each member must accept the notice before the CLI can run commands:

1. In Myelin, open **Organization settings** (the gear icon at the bottom of the left sidebar), then the **External agents** tab. If you do not have "Build in Myelin" access, open `https://<org>.floracene.com/developer` instead.
2. Under **External agent data notice**, select the confirmation checkbox, then **Accept and continue**.

If you signed in before you accepted the notice, run `myelin sync` after you accept it.

## Sign in

```sh
myelin login https://my-org.floracene.com
```

This opens your browser to sign in with Clerk, saves an OAuth refresh token locally (`0600` in `~/.config/myelin/credentials.json`), and caches the commands your member permissions allow.

When the authorization server advertises OAuth Client ID Metadata Document support (`client_id_metadata_document_supported: true`), `myelin login` automatically uses the public metadata document `https://prod.floracene.com/.well-known/oauth-client/myelin-cli.json` without Dynamic Client Registration. To override the client ID (or for authorization servers without Client ID Metadata Document or Dynamic Client Registration support), pass `--client-id <id>` (or set `MYELIN_OAUTH_CLIENT_ID`) and optionally `--callback-port <port>`.

Manage multiple tenants with profiles:

```sh
myelin login https://my-org.floracene.com --profile my-org
myelin use my-org
myelin profiles
myelin status
myelin sync
```

## Usage

Discover workflow instructions, command groups, and flags:

```sh
myelin guide
myelin --help
myelin sessions --help
myelin sessions list --help
```

Run commands with flags or structured JSON input:

```sh
myelin sessions list
myelin query sql --sql "SELECT count(*) FROM ..."
myelin files read --session-id <uuid> --path app.yaml
myelin files write --session-id <uuid> --input-json @changes.json
cat payload.json | myelin datasets upload --input-json -
```

- Pass `--json` to force JSON output (automatically enabled when stdout is not a TTY).
- Prefix any string or JSON flag value with `@path/to/file` to read its content from a local file.
- Approval-gated commands (such as `pr merge`, `sharing share-app`, `apps start-app-build`, and `pr retry-release`) prompt interactively in a terminal and refuse non-interactive execution.
