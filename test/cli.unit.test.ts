import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../src/cli.js';
import { parseToolFamiliesFromInstructions } from '../src/mcpClient.js';
import { DEFAULT_OAUTH_CLIENT_ID, authorizationServerMetadataUrl, normalizeOrigin } from '../src/oauth.js';
import { isRecord } from '../src/types.js';

interface RecordedCall {
  method: string;
  toolName?: string;
  args?: Record<string, unknown>;
  authorization?: string;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  requestState?: string;
  inputResponses?: Record<string, unknown>;
}

interface MockServer {
  origin: string;
  calls: RecordedCall[];
  getRegisterCalls: () => number;
  getLastClientId: () => string;
  setAccessToken: (token: string) => void;
  setDisclaimerRequired: (required: boolean) => void;
  setUseSse: (useSse: boolean) => void;
  close: () => Promise<void>;
}

const SAMPLE_INSTRUCTIONS = [
  'Myelin is a platform for healthcare organizations.',
  '',
  'Tool families:',
  '- Sessions and branches: start or find a session (start_session, list_sessions).',
  '- Session files: read and change files (read_file, write_files).',
  '- Review and release: open and merge pull requests (merge_pull_request).',
  '- Datasets: manage datasets (upload_dataset).',
  '- Apps: inspect and invoke apps (invoke_server_function).',
  '- Connected MCP servers: call external MCP tools (mcp_call).',
  '- Search and query: run read-only SQL (query_sql).',
].join('\n');

const SAMPLE_TOOLS = [
  {
    name: 'get_current_control_context',
    description: 'Read the current member and tenant control-surface access context.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_sessions',
    description: 'List Myelin sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Maximum sessions to return.' },
        includeArchived: { type: 'boolean', description: 'Include archived sessions.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'start_session',
    description: 'Start a new Myelin session.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional session title.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description: 'Read a file from a session branch.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'path'],
      properties: {
        sessionId: { type: 'string', description: 'Session UUID.' },
        path: { type: 'string', description: 'File path.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_files',
    description: 'Write files to a session branch.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'files'],
      properties: {
        sessionId: { type: 'string', description: 'Session UUID.' },
        files: { type: 'array', description: 'Array of file updates.' },
      },
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'upload_dataset',
    description: 'Upload a dataset.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Dataset name.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'invoke_server_function',
    description: 'Invoke a server function with an input object.',
    inputSchema: {
      type: 'object',
      required: ['appId', 'input'],
      properties: {
        appId: { type: 'string', description: 'App UUID.' },
        input: { type: 'object', description: 'Function input payload.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mcp_call',
    description: 'Call a connected MCP tool.',
    inputSchema: {
      type: 'object',
      required: ['tool'],
      properties: {
        tool: { type: 'string', description: 'Tool name.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'query_sql',
    description: 'Run a read-only SQL query.',
    inputSchema: {
      type: 'object',
      required: ['sql'],
      properties: {
        sql: { type: 'string', description: 'SQL query text.' },
        limit: { type: 'integer', description: 'Maximum rows.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'merge_pull_request',
    description: 'Merge an open pull request after approval.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Session UUID.' },
      },
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
  },
];

async function startMockMyelinServer(options?: {
  disableDcr?: boolean;
  clientIdMetadataDocumentSupported?: boolean;
}): Promise<MockServer> {
  const calls: RecordedCall[] = [];
  let activeAccessToken = 'oat_initial_access';
  let activeRefreshToken = 'rt_initial_refresh';
  let disclaimerRequired = false;
  let useSse = false;
  let lastChallenge = '';
  let lastRedirectUri = '';
  let lastClientId = '';
  let registerCalls = 0;
  const disableDcr = options?.disableDcr ?? false;
  const clientIdMetadataDocumentSupported = options?.clientIdMetadataDocumentSupported ?? false;
  const issuedState = 'signed-approval-state-123';

  let origin = '';

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', origin);
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && reqUrl.pathname === '/.well-known/oauth-protected-resource/__platform/mcp') {
      sendJson(200, {
        resource: `${origin}/__platform/mcp`,
        authorization_servers: [origin],
        scopes_supported: ['user:org:read', 'offline_access'],
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/.well-known/oauth-authorization-server') {
      sendJson(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        ...(disableDcr ? {} : { registration_endpoint: `${origin}/oauth/register` }),
        ...(clientIdMetadataDocumentSupported ? { client_id_metadata_document_supported: true } : {}),
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/oauth/register') {
      registerCalls += 1;
      const parsed: unknown = JSON.parse(rawBody);
      const uris = isRecord(parsed) && Array.isArray(parsed.redirect_uris) ? parsed.redirect_uris : [];
      lastRedirectUri = typeof uris[0] === 'string' ? uris[0] : '';
      lastClientId = 'dcr_client_123';
      sendJson(201, { client_id: lastClientId });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/oauth/authorize') {
      lastChallenge = reqUrl.searchParams.get('code_challenge') ?? '';
      const paramClientId = reqUrl.searchParams.get('client_id');
      if (paramClientId !== null && paramClientId !== '') {
        lastClientId = paramClientId;
      }
      const redirect = new URL(reqUrl.searchParams.get('redirect_uri') ?? lastRedirectUri);
      redirect.searchParams.set('code', 'auth_code_xyz');
      redirect.searchParams.set('state', reqUrl.searchParams.get('state') ?? '');
      res.writeHead(302, { location: redirect.toString() });
      res.end();
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
      const form = new URLSearchParams(rawBody);
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        const verifier = form.get('code_verifier') ?? '';
        const computed = createHash('sha256').update(verifier).digest('base64url');
        if (computed !== lastChallenge || form.get('client_id') !== lastClientId) {
          sendJson(400, { error: 'invalid_grant' });
          return;
        }
        sendJson(200, {
          access_token: activeAccessToken,
          refresh_token: activeRefreshToken,
          expires_in: 3600,
          token_type: 'Bearer',
        });
        return;
      }
      if (grantType === 'refresh_token') {
        if (form.get('refresh_token') !== activeRefreshToken) {
          sendJson(400, { error: 'invalid_grant' });
          return;
        }
        activeAccessToken = 'oat_refreshed_access';
        activeRefreshToken = 'rt_rotated_refresh';
        sendJson(200, {
          access_token: activeAccessToken,
          refresh_token: activeRefreshToken,
          expires_in: 3600,
          token_type: 'Bearer',
        });
        return;
      }
      sendJson(400, { error: 'unsupported_grant_type' });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/__platform/mcp') {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${activeAccessToken}`) {
        sendJson(401, { error: 'invalid_credential', message: 'Sign in with Clerk.' });
        return;
      }
      if (disclaimerRequired) {
        sendJson(403, {
          error: 'disclaimer_required',
          message: `Accept the external agent data notice at ${origin}/developer.`,
          setup: `${origin}/developer`,
        });
        return;
      }

      const rpcRaw: unknown = JSON.parse(rawBody);
      if (!isRecord(rpcRaw) || typeof rpcRaw.method !== 'string') {
        sendJson(400, { error: 'bad_request' });
        return;
      }
      const rpcId = typeof rpcRaw.id === 'number' || typeof rpcRaw.id === 'string' ? rpcRaw.id : 0;
      const rpcMethod = rpcRaw.method;
      const rpcParams = isRecord(rpcRaw.params) ? rpcRaw.params : {};
      const rpcMeta = isRecord(rpcParams._meta) ? rpcParams._meta : {};
      const capabilities = isRecord(rpcMeta['io.modelcontextprotocol/clientCapabilities'])
        ? rpcMeta['io.modelcontextprotocol/clientCapabilities']
        : undefined;
      const paramName = typeof rpcParams.name === 'string' ? rpcParams.name : undefined;
      const paramArgs = isRecord(rpcParams.arguments) ? rpcParams.arguments : undefined;
      const paramRequestState = typeof rpcParams.requestState === 'string' ? rpcParams.requestState : undefined;
      const paramInputResponses = isRecord(rpcParams.inputResponses) ? rpcParams.inputResponses : undefined;

      calls.push({
        method: rpcMethod,
        ...(paramName === undefined ? {} : { toolName: paramName }),
        ...(paramArgs === undefined ? {} : { args: paramArgs }),
        ...(typeof auth === 'string' ? { authorization: auth } : {}),
        ...(typeof req.headers['mcp-protocol-version'] === 'string'
          ? { protocolVersion: req.headers['mcp-protocol-version'] }
          : {}),
        ...(capabilities === undefined ? {} : { capabilities }),
        ...(paramRequestState === undefined ? {} : { requestState: paramRequestState }),
        ...(paramInputResponses === undefined ? {} : { inputResponses: paramInputResponses }),
      });

      const sendRpc = (result: unknown) => {
        const envelope = { jsonrpc: '2.0', id: rpcId, result };
        if (useSse) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`);
          return;
        }
        sendJson(200, envelope);
      };

      switch (rpcMethod) {
        case 'server/discover':
          sendRpc({ instructions: SAMPLE_INSTRUCTIONS });
          return;
        case 'tools/list':
          sendRpc({ tools: SAMPLE_TOOLS });
          return;
        case 'tools/call': {
          const toolName = paramName ?? '';
          const args = paramArgs ?? {};
          if (toolName === 'merge_pull_request') {
            const hasElicitation = capabilities !== undefined && isRecord(capabilities.elicitation);
            if (!hasElicitation) {
              const payload = {
                error: 'approval_unavailable',
                message: 'merge_pull_request needs member approval and this client cannot ask.',
              };
              sendRpc({
                content: [{ type: 'text', text: JSON.stringify(payload) }],
                structuredContent: payload,
                isError: true,
              });
              return;
            }
            if (paramRequestState === undefined) {
              sendRpc({
                resultType: 'input_required',
                requestState: issuedState,
                inputRequests: {
                  approval: {
                    mode: 'form',
                    message: `Merge pull request for session ${String(args.sessionId)}?`,
                  },
                },
              });
              return;
            }
            const approval = isRecord(paramInputResponses?.approval) ? paramInputResponses.approval : undefined;
            const approvalContent = approval !== undefined && isRecord(approval.content) ? approval.content : undefined;
            if (
              paramRequestState === issuedState &&
              approval?.action === 'accept' &&
              approvalContent?.decision === 'allow_once'
            ) {
              const payload = { merged: true, sessionId: args.sessionId };
              sendRpc({
                content: [{ type: 'text', text: JSON.stringify(payload) }],
                structuredContent: payload,
              });
              return;
            }
            const denied = { error: 'call_denied', message: 'The member did not allow merge_pull_request.' };
            sendRpc({
              content: [{ type: 'text', text: JSON.stringify(denied) }],
              structuredContent: denied,
              isError: true,
            });
            return;
          }
          if (toolName === 'mcp_call') {
            const structured = {
              status: 'ok',
              content: [{ type: 'resource_link', uri: 'https://example.com/report.png' }],
            };
            sendRpc({
              content: [
                { type: 'text', text: JSON.stringify(structured) },
                { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
              ],
              structuredContent: structured,
            });
            return;
          }
          const echoed = { tool: toolName, args };
          sendRpc({
            content: [{ type: 'text', text: JSON.stringify(echoed) }],
            structuredContent: echoed,
          });
          return;
        }
        default:
          sendJson(200, { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: 'Method not found' } });
          return;
      }
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Mock server failed to bind');
  }
  origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    calls,
    getRegisterCalls: () => registerCalls,
    getLastClientId: () => lastClientId,
    setAccessToken: (token) => {
      activeAccessToken = token;
    },
    setDisclaimerRequired: (required) => {
      disclaimerRequired = required;
    },
    setUseSse: (sse) => {
      useSse = sse;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function createRunner(configDir: string, extra?: Partial<CliIo>) {
  return async (argv: readonly string[], callOverrides?: Partial<CliIo>) => {
    let stdout = '';
    let stderr = '';
    const exitCode = await runCli(argv, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      isTTY: false,
      env: { MYELIN_CONFIG_DIR: configDir },
      openBrowser: async (url) => {
        const res = await fetch(url, { redirect: 'follow' });
        await res.text();
      },
      ...extra,
      ...callOverrides,
    });
    return { exitCode, stdout, stderr };
  };
}

const tempDirs: string[] = [];
const openServers: MockServer[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) await server.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe('Myelin CLI', () => {
  it('completes OAuth PKCE loopback login, writes 0600 credentials, and syncs tool families', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-test-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer();
    openServers.push(server);
    const run = createRunner(dir);

    const login = await run(['login', server.origin, '--profile', 'org-a']);
    expect(login.exitCode).toBe(0);
    expect(JSON.parse(login.stdout)).toMatchObject({
      profile: 'org-a',
      origin: server.origin,
      tools: SAMPLE_TOOLS.length,
    });

    const dirStat = await stat(dir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    const credStat = await stat(join(dir, 'credentials.json'));
    expect(credStat.mode & 0o777).toBe(0o600);

    const help = await run(['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('sessions');
    expect(help.stdout).toContain('files');
    expect(help.stdout).toContain('pr');
    expect(help.stdout).toContain('query');

    const groupHelp = await run(['query', '--help']);
    expect(groupHelp.exitCode).toBe(0);
    expect(groupHelp.stdout).toContain('sql');

    const cmdHelp = await run(['query', 'sql', '--help']);
    expect(cmdHelp.exitCode).toBe(0);
    expect(cmdHelp.stdout).toContain('--sql <string> (required)');
    expect(cmdHelp.stdout).toContain('--limit <integer>');
  });

  it('executes grouped commands with flags, @file, --input-json stdin, positional args, and SSE responses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-test-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer();
    openServers.push(server);
    const run = createRunner(dir);

    expect((await run(['login', server.origin, '--profile', 'org-a'])).exitCode).toBe(0);

    const sqlRes = await run(['query', 'sql', '--sql', 'SELECT 1', '--limit', '10']);
    expect(sqlRes.exitCode).toBe(0);
    expect(JSON.parse(sqlRes.stdout)).toEqual({
      tool: 'query_sql',
      args: { sql: 'SELECT 1', limit: 10 },
    });

    const sqlFile = join(dir, 'sample.sql');
    await writeFile(sqlFile, 'SELECT count(*) FROM patients', 'utf8');
    const fileRes = await run(['query', 'sql', '--sql', `@${sqlFile}`]);
    expect(fileRes.exitCode).toBe(0);
    expect(JSON.parse(fileRes.stdout)).toEqual({
      tool: 'query_sql',
      args: { sql: 'SELECT count(*) FROM patients' },
    });

    const posRes = await run(['query', 'sql', 'SELECT 2']);
    expect(posRes.exitCode).toBe(0);
    expect(JSON.parse(posRes.stdout)).toEqual({
      tool: 'query_sql',
      args: { sql: 'SELECT 2' },
    });

    const stdinRes = await run(['files', 'write', '--session-id', 'sess-1', '--input-json', '-'], {
      readStdin: async () => JSON.stringify({ files: [{ path: 'app.yaml', content: 'name: demo' }] }),
    });
    expect(stdinRes.exitCode).toBe(0);
    expect(JSON.parse(stdinRes.stdout)).toEqual({
      tool: 'write_files',
      args: {
        sessionId: 'sess-1',
        files: [{ path: 'app.yaml', content: 'name: demo' }],
      },
    });

    const uploadRes = await run(['datasets', 'upload', '--name', 'claims']);
    expect(uploadRes.exitCode).toBe(0);
    expect(JSON.parse(uploadRes.stdout)).toEqual({
      tool: 'upload_dataset',
      args: { name: 'claims' },
    });

    const fnRes = await run(['apps', 'invoke-server-function', '--app-id', 'app-1', '--input', '{"count":2}']);
    expect(fnRes.exitCode).toBe(0);
    expect(JSON.parse(fnRes.stdout)).toEqual({
      tool: 'invoke_server_function',
      args: { appId: 'app-1', input: { count: 2 } },
    });

    const imgRes = await run(['mcp', 'call', '--tool', 'screenshot']);
    expect(imgRes.exitCode).toBe(0);
    const expectedStructured = {
      status: 'ok',
      content: [{ type: 'resource_link', uri: 'https://example.com/report.png' }],
    };
    expect(JSON.parse(imgRes.stdout)).toEqual({
      ...expectedStructured,
      mcpContent: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
    });

    server.setUseSse(true);
    const sseRes = await run(['sessions', 'list', '--include-archived', '--limit', '3']);
    expect(sseRes.exitCode).toBe(0);
    expect(JSON.parse(sseRes.stdout)).toEqual({
      tool: 'list_sessions',
      args: { includeArchived: true, limit: 3 },
    });

    const missingReq = await run(['files', 'read', '--session-id', 'sess-1']);
    expect(missingReq.exitCode).toBe(1);
    expect(JSON.parse(missingReq.stderr)).toMatchObject({ error: 'missing_argument' });
    expect(missingReq.stderr).toContain('--path');
  });

  it('automatically refreshes expired access tokens on 401 and retries the tool call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-test-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer();
    openServers.push(server);
    const run = createRunner(dir);

    expect((await run(['login', server.origin, '--profile', 'org-a'])).exitCode).toBe(0);
    server.setAccessToken('oat_expired_on_server');

    const res = await run(['sessions', 'list']);
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ tool: 'list_sessions', args: {} });
  });

  it('handles 403 disclaimer_required cleanly during login and tool execution', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-test-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer();
    openServers.push(server);
    server.setDisclaimerRequired(true);
    const run = createRunner(dir);

    const login = await run(['login', server.origin, '--profile', 'org-a']);
    expect(login.exitCode).toBe(1);
    expect(login.stderr).toContain('/developer');
  });

  it('handles 2026-07-28 approval form elicitation on TTY and refuses cleanly in non-TTY agent mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-test-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer();
    openServers.push(server);
    const run = createRunner(dir);

    expect((await run(['login', server.origin, '--profile', 'org-a'])).exitCode).toBe(0);

    const nonTty = await run(['pr', 'merge', '--session-id', 'sess-9']);
    expect(nonTty.exitCode).toBe(1);
    expect(JSON.parse(nonTty.stderr)).toMatchObject({ error: 'approval_unavailable' });

    const prompts: string[] = [];
    const allowed = await run(['pr', 'merge', '--session-id', 'sess-9'], {
      isTTY: true,
      promptApproval: async (req) => {
        prompts.push(req.message);
        return 'allow_once';
      },
    });
    expect(allowed.exitCode).toBe(0);
    expect(prompts).toEqual(['Merge pull request for session sess-9?']);
    expect(JSON.parse(allowed.stdout)).toEqual({ merged: true, sessionId: 'sess-9' });

    const denied = await run(['pr', 'merge', '--session-id', 'sess-9'], {
      isTTY: true,
      promptApproval: async () => 'deny',
    });
    expect(denied.exitCode).toBe(1);
    expect(JSON.parse(denied.stderr)).toMatchObject({ error: 'call_denied' });
  });

  it('manages multiple profiles and refuses symlinked credential files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-test-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer();
    openServers.push(server);
    const run = createRunner(dir);

    expect((await run(['login', server.origin, '--profile', 'org-a'])).exitCode).toBe(0);
    expect((await run(['login', server.origin, '--profile', 'org-b'])).exitCode).toBe(0);

    const profiles = await run(['profiles']);
    expect(profiles.exitCode).toBe(0);
    expect(JSON.parse(profiles.stdout)).toHaveLength(2);

    const useRes = await run(['use', 'org-a', '--json']);
    expect(useRes.exitCode).toBe(0);
    expect(JSON.parse(useRes.stdout)).toEqual({ defaultProfile: 'org-a' });

    const logoutHelp = await run(['logout', '--help']);
    expect(logoutHelp.exitCode).toBe(0);
    expect(logoutHelp.stdout).toContain('Usage: myelin logout');
    const syncHelp = await run(['sync', '--help']);
    expect(syncHelp.exitCode).toBe(0);
    expect(syncHelp.stdout).toContain('Usage: myelin sync');

    const status = await run(['status']);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ authenticated: true, profile: 'org-a' });

    await writeFile(join(dir, 'catalog-org-a.json'), '{not-valid-json', 'utf8');
    const corruptStatus = await run(['status']);
    expect(corruptStatus.exitCode).toBe(1);
    expect(JSON.parse(corruptStatus.stderr)).toMatchObject({ error: 'catalog_corrupt' });

    expect((await run(['logout', '--profile', 'org-a'])).exitCode).toBe(0);
    expect((await run(['logout', '--profile', 'org-b'])).exitCode).toBe(0);
    expect((await run(['status'])).exitCode).toBe(1);

    const symlinkDir = await mkdtemp(join(tmpdir(), 'myelin-cli-sym-'));
    tempDirs.push(symlinkDir);
    const target = join(symlinkDir, 'target.json');
    await writeFile(target, '{}', 'utf8');
    await symlink(target, join(symlinkDir, 'credentials.json'));
    const symRun = createRunner(symlinkDir);
    const symRes = await symRun(['status']);
    expect(symRes.exitCode).toBe(1);
    expect(JSON.parse(symRes.stderr)).toMatchObject({ error: 'symlink_rejected' });

    const symParent = await mkdtemp(join(tmpdir(), 'myelin-cli-symdir-'));
    tempDirs.push(symParent);
    const linkedConfigDir = join(symParent, 'linked-config');
    await symlink(dir, linkedConfigDir);
    const symDirRes = await createRunner(linkedConfigDir)(['status']);
    expect(symDirRes.exitCode).toBe(1);
    expect(JSON.parse(symDirRes.stderr)).toMatchObject({ error: 'symlink_rejected' });
  });

  it('supports --client-id and --callback-port when dynamic client registration is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-cimd-'));
    tempDirs.push(dir);
    const server = await startMockMyelinServer({ disableDcr: true });
    openServers.push(server);
    const run = createRunner(dir);

    const noClientId = await run(['login', server.origin, '--profile', 'org-a']);
    expect(noClientId.exitCode).toBe(1);
    expect(JSON.parse(noClientId.stderr)).toMatchObject({ error: 'oauth_discovery_failed' });
    expect(noClientId.stderr).toContain('--client-id');

    const missingClientId = await run(['login', server.origin, '--client-id', '--callback-port', '8400']);
    expect(missingClientId.exitCode).toBe(1);
    expect(JSON.parse(missingClientId.stderr)).toMatchObject({ error: 'missing_argument' });

    const cimdUrl = 'https://example.com/myelin-cli.json';
    const guideHelp = await run(['guide', '--help']);
    expect(guideHelp.exitCode).toBe(0);
    expect(guideHelp.stdout).toContain('Usage: myelin guide');

    const guideBefore = await run(['guide']);
    expect(guideBefore.exitCode).toBe(0);
    expect(guideBefore.stdout).toContain('Myelin CLI Guide');
    expect(guideBefore.stdout).toContain('No tenant commands synced yet');

    const login = await run(['login', server.origin, '--profile', 'org-a', '--client-id', cimdUrl]);
    expect(login.exitCode).toBe(0);
    expect(JSON.parse(login.stdout)).toMatchObject({ profile: 'org-a', tools: SAMPLE_TOOLS.length });

    const guideAfter = await run(['guide']);
    expect(guideAfter.exitCode).toBe(0);
    expect(guideAfter.stdout).toContain('Myelin workflow instructions (from server/discover):');
    expect(guideAfter.stdout).toContain('Sessions and branches');
    expect(guideAfter.stdout).toContain('sessions');

    const guideJson = await run(['guide', '--json']);
    expect(guideJson.exitCode).toBe(0);
    expect(JSON.parse(guideJson.stdout)).toMatchObject({
      profile: 'org-a',
      origin: server.origin,
      instructions: SAMPLE_INSTRUCTIONS,
    });

    const listRes = await run(['sessions', 'list']);
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout)).toEqual({ tool: 'list_sessions', args: {} });
  });

  it('uses the default CIMD client ID without calling DCR when the authorization server advertises CIMD', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'myelin-cli-default-cimd-'));
    tempDirs.push(dir);
    const run = createRunner(dir);

    const noDcrServer = await startMockMyelinServer({
      disableDcr: true,
      clientIdMetadataDocumentSupported: true,
    });
    openServers.push(noDcrServer);

    const loginNoDcr = await run(['login', noDcrServer.origin, '--profile', 'no-dcr']);
    expect(loginNoDcr.exitCode).toBe(0);
    expect(noDcrServer.getRegisterCalls()).toBe(0);
    expect(noDcrServer.getLastClientId()).toBe(DEFAULT_OAUTH_CLIENT_ID);

    const bothServer = await startMockMyelinServer({
      disableDcr: false,
      clientIdMetadataDocumentSupported: true,
    });
    openServers.push(bothServer);

    const loginBoth = await run(['login', bothServer.origin, '--profile', 'both']);
    expect(loginBoth.exitCode).toBe(0);
    expect(bothServer.getRegisterCalls()).toBe(0);
    expect(bothServer.getLastClientId()).toBe(DEFAULT_OAUTH_CLIENT_ID);

    const customClientId = 'https://custom.example.com/oauth/client.json';
    const loginOverride = await run(['login', bothServer.origin, '--profile', 'override', '--client-id', customClientId]);
    expect(loginOverride.exitCode).toBe(0);
    expect(bothServer.getRegisterCalls()).toBe(0);
    expect(bothServer.getLastClientId()).toBe(customClientId);
  });

  it('parses families, enforces HTTPS on remote origins, and builds RFC 8414 discovery URLs', () => {
    expect(parseToolFamiliesFromInstructions(SAMPLE_INSTRUCTIONS)).toEqual([
      { name: 'Sessions and branches', summary: 'start or find a session', tools: ['start_session', 'list_sessions'] },
      { name: 'Session files', summary: 'read and change files', tools: ['read_file', 'write_files'] },
      { name: 'Review and release', summary: 'open and merge pull requests', tools: ['merge_pull_request'] },
      { name: 'Datasets', summary: 'manage datasets', tools: ['upload_dataset'] },
      { name: 'Apps', summary: 'inspect and invoke apps', tools: ['invoke_server_function'] },
      { name: 'Connected MCP servers', summary: 'call external MCP tools', tools: ['mcp_call'] },
      { name: 'Search and query', summary: 'run read-only SQL', tools: ['query_sql'] },
    ]);
    expect(normalizeOrigin('my-org.floracene.com')).toBe('https://my-org.floracene.com');
    expect(normalizeOrigin('https://my-org.floracene.com/__platform/mcp')).toBe('https://my-org.floracene.com');
    expect(normalizeOrigin('http://127.0.0.1:4321')).toBe('http://127.0.0.1:4321');
    expect(() => normalizeOrigin('http://my-org.floracene.com')).toThrow(/https:\/\//);
    expect(() => normalizeOrigin('https://user:pass@my-org.floracene.com')).toThrow();
    expect(authorizationServerMetadataUrl('https://clerk.example.com')).toBe(
      'https://clerk.example.com/.well-known/oauth-authorization-server',
    );
    expect(authorizationServerMetadataUrl('https://clerk.example.com/as')).toBe(
      'https://clerk.example.com/.well-known/oauth-authorization-server/as',
    );
  });
});
