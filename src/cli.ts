import { createInterface } from 'node:readline/promises';
import {
  buildCommandIndex,
  CLI_USAGE_TIPS,
  formatCommandHelp,
  formatGroupHelp,
  formatGuide,
  formatRootHelp,
  parseToolArguments,
} from './commands.js';
import { McpClientError, MyelinMcpClient, type McpToolCallResult } from './mcpClient.js';
import { loginWithOAuth, normalizeOrigin, openUrlInBrowser } from './oauth.js';
import {
  defaultConfigDir,
  defaultProfileNameFromOrigin,
  loadCatalog,
  loadCredentialsStore,
  normalizeProfileName,
  removeCatalog,
  removeProfile,
  resolveProfile,
  saveCatalog,
  saveCredentialsStore,
  saveProfile,
  updateExistingProfile,
} from './storage.js';
import {
  CliError,
  isRecord,
  safeUnreachableCase,
  type ApprovalDecision,
  type ApprovalPromptRequest,
  type OutputMode,
  type StoredProfile,
} from './types.js';

export const CLI_VERSION = '0.1.1';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  readStdin?: () => Promise<string>;
  promptApproval?: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>;
  loginTimeoutMs?: number;
}

function defaultReadStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    process.stdin.once('error', reject);
    process.stdin.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function defaultPromptApproval(request: ApprovalPromptRequest, io: CliIo): Promise<ApprovalDecision> {
  io.stderr(`\nApproval required for ${request.toolName}:\n${request.message}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question('Allow once? [y/N] ')).trim().toLowerCase();
    if (answer === 'y' || answer === 'yes') return 'allow_once';
    if (answer === '' || answer === 'n' || answer === 'no') return 'deny';
    return 'cancel';
  } finally {
    rl.close();
  }
}

interface ParsedGlobalArgs {
  profile?: string;
  outputMode: OutputMode;
  explicitJson: boolean;
  inputSource?: string;
  help: boolean;
  version: boolean;
  noBrowser: boolean;
  rest: string[];
}

function parseGlobalArgs(argv: readonly string[], isTTY: boolean): ParsedGlobalArgs {
  let profile: string | undefined;
  let outputMode: OutputMode = isTTY ? 'human' : 'json';
  let explicitJson = false;
  let inputSource: string | undefined;
  let help = false;
  let version = false;
  let noBrowser = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      version = true;
      continue;
    }
    if (token === '--json') {
      outputMode = 'json';
      explicitJson = true;
      continue;
    }
    if (token === '--raw') {
      outputMode = 'raw';
      continue;
    }
    if (token === '--no-browser') {
      noBrowser = true;
      continue;
    }
    if (token === '--profile') {
      const value = argv[i + 1];
      if (value === undefined) throw new CliError('missing_argument', 'Option "--profile" requires a value.');
      profile = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--profile=')) {
      profile = token.slice('--profile='.length);
      continue;
    }
    if (token === '--input-json') {
      const value = argv[i + 1];
      if (value === undefined) throw new CliError('missing_argument', 'Option "--input-json" requires a value.');
      inputSource = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--input-json=')) {
      inputSource = token.slice('--input-json='.length);
      continue;
    }
    rest.push(token);
  }

  return {
    ...(profile === undefined ? {} : { profile }),
    outputMode,
    explicitJson,
    ...(inputSource === undefined ? {} : { inputSource }),
    help,
    version,
    noBrowser,
    rest,
  };
}

function writeToolResult(result: McpToolCallResult, mode: OutputMode, io: CliIo): number {
  const writeOut = result.isError ? io.stderr : io.stdout;
  const textParts = result.content
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text ?? '');

  switch (mode) {
    case 'json': {
      const nonTextParts = result.content.filter((part) => part.type !== 'text');
      const parsedPayload =
        result.structuredContent ?? (textParts.length === 1 ? tryParseJson(textParts[0] ?? '') : undefined);
      const payload =
        nonTextParts.length > 0 && isRecord(parsedPayload)
          ? { ...parsedPayload, mcpContent: nonTextParts }
          : nonTextParts.length > 0
            ? {
                ...(parsedPayload === undefined ? {} : { result: parsedPayload }),
                content: result.content,
                ...(result.isError ? { isError: true } : {}),
              }
            : (parsedPayload ?? {
                content: result.content,
                ...(result.isError ? { isError: true } : {}),
              });
      writeOut(`${JSON.stringify(payload, null, 2)}\n`);
      return result.isError ? 1 : 0;
    }
    case 'raw': {
      writeOut(`${textParts.join('\n')}\n`);
      return result.isError ? 1 : 0;
    }
    case 'human': {
      if (result.structuredContent !== undefined) {
        writeOut(`${JSON.stringify(result.structuredContent, null, 2)}\n`);
      } else if (textParts.length > 0) {
        writeOut(`${textParts.join('\n')}\n`);
      } else {
        writeOut(`${JSON.stringify(result.content, null, 2)}\n`);
      }
      return result.isError ? 1 : 0;
    }
    default:
      return safeUnreachableCase(mode);
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function createMcpClient(profile: StoredProfile, configDir: string, io: CliIo): MyelinMcpClient {
  const promptApproval = io.promptApproval ?? (io.isTTY ? (req) => defaultPromptApproval(req, io) : undefined);
  return new MyelinMcpClient({
    profile,
    ...(io.fetchImpl === undefined ? {} : { fetchImpl: io.fetchImpl }),
    supportsElicitation: io.isTTY || io.promptApproval !== undefined,
    onProfileUpdated: async (updated) => {
      await updateExistingProfile(configDir, updated);
    },
    ...(promptApproval === undefined ? {} : { onApprovalPrompt: promptApproval }),
  });
}

function parseLoginArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): {
  rawOrigin?: string;
  clientId?: string;
  callbackPort?: number;
} {
  let rawOrigin: string | undefined;
  let clientId = env.MYELIN_OAUTH_CLIENT_ID?.trim() || undefined;
  let callbackPort: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === '--client-id') {
      const value = args[i + 1];
      if (value === undefined || value.trim() === '' || value.startsWith('-')) {
        throw new CliError(
          'missing_argument',
          'Option "--client-id" requires a value (e.g. --client-id https://example.com/oauth-client.json).',
        );
      }
      clientId = value.trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--client-id=')) {
      const value = token.slice('--client-id='.length).trim();
      if (value === '') {
        throw new CliError(
          'missing_argument',
          'Option "--client-id" requires a value (e.g. --client-id https://example.com/oauth-client.json).',
        );
      }
      clientId = value;
      continue;
    }
    if (token === '--callback-port') {
      const value = args[i + 1];
      if (value === undefined) {
        throw new CliError(
          'missing_argument',
          'Option "--callback-port" requires an integer port (e.g. --callback-port 8400).',
        );
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new CliError(
          'invalid_argument',
          `Flag --callback-port expects an integer between 1 and 65535 (e.g. --callback-port 8400), received "${value}".`,
        );
      }
      callbackPort = parsed;
      i += 1;
      continue;
    }
    if (token.startsWith('--callback-port=')) {
      const value = token.slice('--callback-port='.length);
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new CliError(
          'invalid_argument',
          `Flag --callback-port expects an integer between 1 and 65535 (e.g. --callback-port 8400), received "${value}".`,
        );
      }
      callbackPort = parsed;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('invalid_argument', `Unknown login option: ${token}. Run "myelin login --help" for usage.`);
    }
    if (rawOrigin !== undefined) {
      throw new CliError('invalid_argument', `Unexpected extra argument: ${token}.`);
    }
    rawOrigin = token;
  }

  return {
    ...(rawOrigin === undefined ? {} : { rawOrigin }),
    ...(clientId === undefined ? {} : { clientId }),
    ...(callbackPort === undefined ? {} : { callbackPort }),
  };
}

async function handleLogin(
  args: readonly string[],
  global: ParsedGlobalArgs,
  configDir: string,
  io: CliIo,
): Promise<number> {
  if (global.help) {
    io.stdout(
      [
        'Usage: myelin login <url> [--profile <name>] [--client-id <id>] [--callback-port <port>] [--no-browser]',
        '',
        'Example:',
        '  myelin login https://my-org.floracene.com',
      ].join('\n') + '\n',
    );
    return 0;
  }

  const parsed = parseLoginArgs(args, io.env);
  if (parsed.rawOrigin === undefined) {
    io.stdout(
      [
        'Usage: myelin login <url> [--profile <name>] [--client-id <id>] [--callback-port <port>] [--no-browser]',
        '',
        'Example:',
        '  myelin login https://my-org.floracene.com',
      ].join('\n') + '\n',
    );
    return 1;
  }

  const origin = normalizeOrigin(parsed.rawOrigin);
  const profileName =
    global.profile !== undefined ? normalizeProfileName(global.profile) : defaultProfileNameFromOrigin(origin);

  const profile = await loginWithOAuth({
    origin,
    profileName,
    ...(parsed.clientId === undefined ? {} : { clientId: parsed.clientId }),
    ...(parsed.callbackPort === undefined ? {} : { callbackPort: parsed.callbackPort }),
    ...(io.fetchImpl === undefined ? {} : { fetchImpl: io.fetchImpl }),
    ...(global.noBrowser ? {} : { openBrowser: io.openBrowser ?? openUrlInBrowser }),
    onAuthorizationUrl: (url) => {
      io.stderr(`Open this URL to sign in to Myelin:\n  ${url}\n`);
    },
    ...(io.loginTimeoutMs === undefined ? {} : { timeoutMs: io.loginTimeoutMs }),
  });

  await saveProfile(configDir, profile, true);
  await removeCatalog(configDir, profile.name);

  const client = createMcpClient(profile, configDir, io);
  try {
    const catalog = await client.syncCatalog();
    await saveCatalog(configDir, profile.name, catalog);
    if (global.outputMode === 'json') {
      io.stdout(
        `${JSON.stringify({ profile: profile.name, origin: profile.origin, tools: catalog.tools.length }, null, 2)}\n`,
      );
    } else {
      io.stdout(
        `Logged in as profile "${profile.name}" (${profile.origin}). Synced ${catalog.tools.length} commands.\n`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof McpClientError && error.code === 'disclaimer_required') {
      io.stderr(`Signed in to ${profile.origin}, but command sync requires accepting terms:\n${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

async function handleSync(global: ParsedGlobalArgs, configDir: string, io: CliIo): Promise<number> {
  const store = await loadCredentialsStore(configDir);
  const profile = resolveProfile(store, global.profile);
  if (profile === null) {
    io.stderr('Not logged in. Run "myelin login https://<org>.floracene.com" first.\n');
    return 1;
  }
  const client = createMcpClient(profile, configDir, io);
  const catalog = await client.syncCatalog();
  await saveCatalog(configDir, profile.name, catalog);
  if (global.outputMode === 'json') {
    io.stdout(
      `${JSON.stringify({ profile: profile.name, origin: profile.origin, tools: catalog.tools.length }, null, 2)}\n`,
    );
  } else {
    io.stdout(`Synced ${catalog.tools.length} commands for profile "${profile.name}" (${profile.origin}).\n`);
  }
  return 0;
}

async function handleLogout(
  args: readonly string[],
  global: ParsedGlobalArgs,
  configDir: string,
  io: CliIo,
): Promise<number> {
  if (args.length > 0) {
    throw new CliError(
      'invalid_argument',
      `Unexpected argument "${args[0]}" for "myelin logout". Usage: myelin logout [--profile <name>]`,
    );
  }
  const store = await loadCredentialsStore(configDir);
  const profile = resolveProfile(store, global.profile);
  if (profile === null) {
    io.stderr('No matching profile found to log out.\n');
    return 1;
  }
  await removeProfile(configDir, profile.name);
  if (global.outputMode === 'json') {
    io.stdout(`${JSON.stringify({ loggedOut: profile.name }, null, 2)}\n`);
  } else {
    io.stdout(`Removed profile "${profile.name}" (${profile.origin}).\n`);
  }
  return 0;
}

async function handleUse(
  args: readonly string[],
  global: ParsedGlobalArgs,
  configDir: string,
  io: CliIo,
): Promise<number> {
  const target = args[0];
  if (target === undefined) {
    io.stderr('Usage: myelin use <profile>\n');
    return 1;
  }
  const name = normalizeProfileName(target);
  const store = await loadCredentialsStore(configDir);
  if (!Object.hasOwn(store.profiles, name)) {
    io.stderr(`Profile "${name}" does not exist. Run "myelin profiles" to list saved profiles.\n`);
    return 1;
  }
  store.defaultProfile = name;
  await saveCredentialsStore(configDir, store);
  if (global.outputMode === 'json') {
    io.stdout(`${JSON.stringify({ defaultProfile: name }, null, 2)}\n`);
  } else {
    io.stdout(`Default profile set to "${name}".\n`);
  }
  return 0;
}

async function handleProfiles(global: ParsedGlobalArgs, configDir: string, io: CliIo): Promise<number> {
  const store = await loadCredentialsStore(configDir);
  const entries = Object.values(store.profiles).sort((a, b) => a.name.localeCompare(b.name));
  if (global.outputMode === 'json') {
    io.stdout(
      `${JSON.stringify(
        entries.map((entry) => ({
          name: entry.name,
          origin: entry.origin,
          default: store.defaultProfile === entry.name,
          loggedInAt: entry.loggedInAt,
        })),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  if (entries.length === 0) {
    io.stdout('No profiles saved. Run "myelin login https://<org>.floracene.com".\n');
    return 0;
  }
  for (const entry of entries) {
    const marker = store.defaultProfile === entry.name ? '*' : ' ';
    io.stdout(`${marker} ${entry.name}  ${entry.origin}\n`);
  }
  return 0;
}

async function handleStatus(global: ParsedGlobalArgs, configDir: string, io: CliIo): Promise<number> {
  const store = await loadCredentialsStore(configDir);
  const profile = resolveProfile(store, global.profile);
  if (profile === null) {
    if (global.outputMode === 'json') {
      io.stdout(`${JSON.stringify({ authenticated: false }, null, 2)}\n`);
    } else {
      io.stdout('Not logged in. Run "myelin login https://<org>.floracene.com".\n');
    }
    return 1;
  }
  const catalog = await loadCatalog(configDir, profile.name);
  const summary = {
    authenticated: true,
    profile: profile.name,
    origin: profile.origin,
    loggedInAt: profile.loggedInAt,
    ...(profile.expiresAt === undefined ? {} : { expiresAt: profile.expiresAt }),
    commandsSynced: catalog?.tools.length ?? 0,
    ...(catalog === null ? {} : { syncedAt: catalog.syncedAt }),
  };
  if (global.outputMode === 'json') {
    io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    io.stdout(
      `Profile:  ${profile.name}\nOrigin:   ${profile.origin}\nCommands: ${summary.commandsSynced}${
        catalog === null ? ' (run "myelin sync")' : ` (synced ${catalog.syncedAt})`
      }\n`,
    );
  }
  return 0;
}

async function handleGuide(global: ParsedGlobalArgs, configDir: string, io: CliIo): Promise<number> {
  const store = await loadCredentialsStore(configDir);
  const profile = resolveProfile(store, global.profile);
  const catalog = profile === null ? null : await loadCatalog(configDir, profile.name);
  const index = catalog === null ? null : buildCommandIndex(catalog);
  if (global.explicitJson) {
    io.stdout(
      `${JSON.stringify(
        {
          ...(profile === null ? {} : { profile: profile.name, origin: profile.origin }),
          cliUsage: CLI_USAGE_TIPS,
          groups:
            index === null
              ? []
              : index.groups.map((group) => ({
                  name: group.name,
                  summary: group.summary,
                  commandCount: group.commands.length,
                })),
          ...(catalog?.instructions === undefined ? {} : { instructions: catalog.instructions }),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  io.stdout(formatGuide(index, catalog, profile?.name));
  return 0;
}

export async function runCli(argv: readonly string[], overrides?: Partial<CliIo>): Promise<number> {
  const io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    env: process.env,
    ...overrides,
  };
  const configDir = defaultConfigDir(io.env);

  try {
    const global = parseGlobalArgs(argv, io.isTTY);
    if (global.version && global.rest.length === 0) {
      io.stdout(`${CLI_VERSION}\n`);
      return 0;
    }

    const command = global.rest[0];
    if (command === undefined) {
      const store = await loadCredentialsStore(configDir);
      const profile = resolveProfile(store, global.profile);
      const catalog = profile === null ? null : await loadCatalog(configDir, profile.name);
      const index = catalog === null ? null : buildCommandIndex(catalog);
      io.stdout(formatRootHelp(CLI_VERSION, index, profile?.name));
      return 0;
    }

    switch (command) {
      case 'login':
        return await handleLogin(global.rest.slice(1), global, configDir, io);
      case 'logout':
        if (global.help) {
          io.stdout(
            'Usage: myelin logout [--profile <name>]\n\nRemove saved credentials and cached commands for a profile.\n',
          );
          return 0;
        }
        return await handleLogout(global.rest.slice(1), global, configDir, io);
      case 'sync':
        if (global.help) {
          io.stdout(
            'Usage: myelin sync [--profile <name>] [--json]\n\nRefresh permitted commands from the tenant MCP server.\n',
          );
          return 0;
        }
        return await handleSync(global, configDir, io);
      case 'use':
        if (global.help) {
          io.stdout('Usage: myelin use <profile> [--json]\n\nSwitch the default saved profile.\n');
          return 0;
        }
        return await handleUse(global.rest.slice(1), global, configDir, io);
      case 'profiles':
        if (global.help) {
          io.stdout('Usage: myelin profiles [--json]\n\nList saved Myelin profiles.\n');
          return 0;
        }
        return await handleProfiles(global, configDir, io);
      case 'status':
        if (global.help) {
          io.stdout(
            'Usage: myelin status [--profile <name>] [--json]\n\nShow authentication and command cache status for the active profile.\n',
          );
          return 0;
        }
        return await handleStatus(global, configDir, io);
      case 'guide':
        if (global.help) {
          io.stdout(
            'Usage: myelin guide [--profile <name>] [--json]\n\nShow CLI usage tips, synced command groups, and Myelin server workflow instructions.\n',
          );
          return 0;
        }
        return await handleGuide(global, configDir, io);
      default:
        break;
    }

    const store = await loadCredentialsStore(configDir);
    const profile = resolveProfile(store, global.profile);
    if (profile === null) {
      io.stderr('Not logged in. Run "myelin login https://<org>.floracene.com" first.\n');
      return 1;
    }

    let catalog = await loadCatalog(configDir, profile.name);
    if (catalog === null) {
      const client = createMcpClient(profile, configDir, io);
      catalog = await client.syncCatalog();
      await saveCatalog(configDir, profile.name, catalog);
    }

    const index = buildCommandIndex(catalog);
    const directTool = index.byToolName.get(command) ?? index.byToolName.get(command.replaceAll('-', '_'));
    if (directTool !== undefined) {
      if (global.help) {
        io.stdout(formatCommandHelp(directTool));
        return 0;
      }
      const toolArgs = await parseToolArguments(
        directTool.tool,
        global.rest.slice(1),
        global.inputSource,
        io.readStdin ?? defaultReadStdin,
      );
      const client = createMcpClient(profile, configDir, io);
      const result = await client.callTool(directTool.tool.name, toolArgs);
      return writeToolResult(result, global.outputMode, io);
    }

    const group = index.byGroup.get(command);
    if (group === undefined) {
      io.stderr(
        `Unknown command or group "${command}". Run "myelin --help" to list groups or "myelin sync" to refresh.\n`,
      );
      return 1;
    }

    const subcommandName = global.rest[1];
    if (subcommandName === undefined || (global.help && subcommandName.startsWith('-'))) {
      io.stdout(formatGroupHelp(group));
      return 0;
    }

    const entry =
      group.commands.find((candidate) => candidate.subcommand === subcommandName) ??
      group.commands.find((candidate) => candidate.tool.name === subcommandName);
    if (entry === undefined) {
      io.stderr(
        `Unknown command "${subcommandName}" in group "${group.name}". Run "myelin ${group.name} --help" for available commands.\n`,
      );
      return 1;
    }

    if (global.help) {
      io.stdout(formatCommandHelp(entry));
      return 0;
    }

    const toolArgs = await parseToolArguments(
      entry.tool,
      global.rest.slice(2),
      global.inputSource,
      io.readStdin ?? defaultReadStdin,
    );
    const client = createMcpClient(profile, configDir, io);
    const result = await client.callTool(entry.tool.name, toolArgs);
    return writeToolResult(result, global.outputMode, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (io.isTTY && !argv.includes('--json')) {
      io.stderr(`Error: ${message}\n`);
    } else {
      const code = error instanceof McpClientError || error instanceof CliError ? error.code : 'cli_error';
      io.stderr(`${JSON.stringify({ error: code, message })}\n`);
    }
    return 1;
  }
}
