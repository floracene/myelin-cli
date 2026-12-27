import { readFile } from 'node:fs/promises';
import { CliError, isRecord, type CachedTool, type CachedToolCatalog, type JsonSchemaProperty } from './types.js';

const FAMILY_GROUP_SLUGS: Readonly<Record<string, string>> = {
  'Sessions and branches': 'sessions',
  'Session files': 'files',
  'Review and release': 'pr',
  Issues: 'issues',
  Datasets: 'datasets',
  Builds: 'builds',
  Objects: 'objects',
  'Search and query': 'query',
  Sources: 'sources',
  'Automations and evals': 'automations',
  Apps: 'apps',
  'App sharing': 'sharing',
  'App guides': 'guides',
  'Connected MCP servers': 'mcp',
  Feedback: 'feedback',
};

const SUBCOMMAND_OVERRIDES: Readonly<Record<string, string>> = {
  start_session: 'start',
  list_sessions: 'list',
  list_branches: 'branches',
  switch_branch: 'switch-branch',
  create_branch: 'create-branch',
  list_files: 'list',
  read_file: 'read',
  write_files: 'write',
  delete_files: 'delete',
  create_or_update_pull_request: 'create-or-update',
  list_pull_requests: 'list',
  get_pull_request: 'get',
  update_pull_request: 'update',
  merge_pull_request: 'merge',
  list_issues: 'list',
  get_issue: 'get',
  create_issue: 'create',
  update_issue: 'update',
  delete_issue: 'delete',
  upload_dataset: 'upload',
  query_sql: 'sql',
  list_apps: 'list',
  mcp_search: 'search',
  mcp_call: 'call',
  mcp_connect: 'connect',
  get_current_control_context: 'context',
  get_connection_setup_link: 'connection-setup',
};

export interface CliCommandEntry {
  group: string;
  subcommand: string;
  tool: CachedTool;
}

export interface CliCommandGroup {
  name: string;
  summary: string;
  commands: readonly CliCommandEntry[];
}

export interface CommandIndex {
  groups: readonly CliCommandGroup[];
  byGroup: ReadonlyMap<string, CliCommandGroup>;
  byToolName: ReadonlyMap<string, CliCommandEntry>;
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');
}

export function camelToKebab(value: string): string {
  return value
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replaceAll('_', '-')
    .toLowerCase();
}

function defaultSubcommandName(toolName: string): string {
  const override = SUBCOMMAND_OVERRIDES[toolName];
  if (override !== undefined) return override;
  return toolName.replaceAll('_', '-');
}

export function buildCommandIndex(catalog: CachedToolCatalog): CommandIndex {
  const toolMap = new Map<string, CachedTool>();
  for (const tool of catalog.tools) {
    toolMap.set(tool.name, tool);
  }

  const assigned = new Set<string>();
  const groups: CliCommandGroup[] = [];
  const byGroup = new Map<string, CliCommandGroup>();
  const byToolName = new Map<string, CliCommandEntry>();

  for (const family of catalog.families) {
    const groupSlug = FAMILY_GROUP_SLUGS[family.name] ?? slugify(family.name);
    const familyTools = family.tools
      .map((name) => toolMap.get(name))
      .filter((tool): tool is CachedTool => tool !== undefined);
    if (familyTools.length === 0) continue;

    const usedSubcommands = new Set<string>();
    const commands: CliCommandEntry[] = [];
    for (const tool of familyTools) {
      assigned.add(tool.name);
      const candidate = defaultSubcommandName(tool.name);
      const subcommand = usedSubcommands.has(candidate) ? tool.name.replaceAll('_', '-') : candidate;
      usedSubcommands.add(subcommand);
      const entry: CliCommandEntry = { group: groupSlug, subcommand, tool };
      commands.push(entry);
      byToolName.set(tool.name, entry);
    }

    const group: CliCommandGroup = {
      name: groupSlug,
      summary: family.summary,
      commands,
    };
    groups.push(group);
    byGroup.set(groupSlug, group);
  }

  const ungrouped = catalog.tools.filter((tool) => !assigned.has(tool.name));
  if (ungrouped.length > 0) {
    const usedSubcommands = new Set<string>();
    const commands: CliCommandEntry[] = [];
    for (const tool of ungrouped) {
      const candidate = defaultSubcommandName(tool.name);
      const subcommand = usedSubcommands.has(candidate) ? tool.name.replaceAll('_', '-') : candidate;
      usedSubcommands.add(subcommand);
      const entry: CliCommandEntry = { group: 'general', subcommand, tool };
      commands.push(entry);
      byToolName.set(tool.name, entry);
    }
    const generalGroup: CliCommandGroup = {
      name: 'general',
      summary: 'control context, setup links, and ungrouped tools',
      commands,
    };
    groups.push(generalGroup);
    byGroup.set('general', generalGroup);
  }

  return { groups, byGroup, byToolName };
}

function primarySchemaType(schema: JsonSchemaProperty): string {
  if (typeof schema.type === 'string') return schema.type;
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find((item) => item !== 'null');
    if (nonNull !== undefined) return nonNull;
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (union !== undefined) {
    for (const branch of union) {
      const branchType = primarySchemaType(branch);
      if (branchType !== 'unknown') return branchType;
    }
  }
  if (schema.enum !== undefined && schema.enum.length > 0) {
    return typeof schema.enum[0];
  }
  if (schema.properties !== undefined) return 'object';
  if (schema.items !== undefined) return 'array';
  return 'unknown';
}

export function formatRootHelp(version: string, index: CommandIndex | null, activeProfile?: string): string {
  const lines: string[] = [
    `myelin v${version} — Myelin CLI over tenant MCP`,
    '',
    'Usage:',
    '  myelin <command> [options]',
    '  myelin <group> <subcommand> [options]',
    '',
    'Auth & profile commands:',
    '  login <url> [--profile <name>] [--no-browser]  Sign in with Clerk OAuth and sync commands',
    '  logout [--profile <name>]                      Remove saved credentials and cache',
    '  sync [--profile <name>]                        Refresh available commands from Myelin',
    '  use <profile>                                  Switch default profile',
    '  profiles                                       List saved profiles',
    '  status                                         Show active profile and synced command count',
    '  guide [--profile <name>] [--json]              Show CLI usage and Myelin workflow instructions',
    '',
    'Global options:',
    '  --profile <name>    Use a specific saved profile',
    '  --json              Force JSON output (automatic when stdout is not a TTY)',
    '  --raw               Print raw tool text output without formatting',
    '  --input-json <val>  Read tool JSON arguments from inline JSON, @file, or - (stdin)',
    '  -h, --help          Show help',
    '  -v, --version       Show CLI version',
  ];

  if (index === null) {
    lines.push('', 'No commands synced yet. Run "myelin login https://<org>.floracene.com" to start.');
    return `${lines.join('\n')}\n`;
  }

  lines.push('', `Command groups${activeProfile === undefined ? '' : ` (profile: ${activeProfile})`}:`);
  const pad = Math.max(...index.groups.map((group) => group.name.length), 10) + 2;
  for (const group of index.groups) {
    lines.push(`  ${group.name.padEnd(pad)}${group.summary}`);
  }
  lines.push(
    '',
    'Run "myelin guide" for workflow instructions, or "myelin <group> --help" to list commands in a group.',
  );
  return `${lines.join('\n')}\n`;
}

export const CLI_USAGE_TIPS = [
  'Discover commands progressively: myelin --help -> myelin <group> --help -> myelin <group> <command> --help.',
  'Pass arguments with --kebab-case flags, @path/to/file for file contents, or --input-json <json|@file|-> (stdin) for nested JSON payloads.',
  'Output is automatically JSON when stdout is not a TTY (or force --json / --raw). Errors include stable machine-readable codes on stderr.',
  'Approval-gated writes (for example merging PRs or sharing apps) prompt interactively in a TTY and return approval_unavailable in non-TTY agent shells.',
] as const;

export function formatGuide(
  index: CommandIndex | null,
  catalog: CachedToolCatalog | null,
  activeProfile?: string,
): string {
  const lines: string[] = [
    'Myelin CLI Guide',
    '',
    'How to use this CLI:',
    ...CLI_USAGE_TIPS.map((tip) => `  - ${tip}`),
  ];

  if (index === null || catalog === null) {
    lines.push(
      '',
      'No tenant commands synced yet. Run "myelin login https://<org>.floracene.com" to sign in and fetch tenant workflow instructions.',
    );
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    '',
    `Command groups${activeProfile === undefined ? '' : ` (profile: ${activeProfile}, ${catalog.tools.length} commands)`}:`,
  );
  const pad = Math.max(...index.groups.map((group) => group.name.length), 10) + 2;
  for (const group of index.groups) {
    lines.push(`  ${group.name.padEnd(pad)}${group.summary} (${group.commands.length})`);
  }

  if (catalog.instructions !== undefined && catalog.instructions.trim() !== '') {
    lines.push('', 'Myelin workflow instructions (from server/discover):', '', catalog.instructions.trim());
  }

  return `${lines.join('\n')}\n`;
}

export function formatGroupHelp(group: CliCommandGroup): string {
  const lines: string[] = [`myelin ${group.name} — ${group.summary}`, '', 'Commands:'];
  const pad = Math.max(...group.commands.map((cmd) => cmd.subcommand.length), 10) + 2;
  for (const cmd of group.commands) {
    const firstSentence = (cmd.tool.description ?? '').split(/(?<=\.)\s+/)[0] ?? '';
    const summary = firstSentence.length > 96 ? `${firstSentence.slice(0, 93)}...` : firstSentence;
    lines.push(`  ${cmd.subcommand.padEnd(pad)}${summary}`);
  }
  lines.push('', `Run "myelin ${group.name} <command> --help" for flags and schema details.`);
  return `${lines.join('\n')}\n`;
}

export function formatCommandHelp(entry: CliCommandEntry): string {
  const { tool } = entry;
  const tags: string[] = [];
  if (tool.annotations?.readOnlyHint === true) tags.push('read-only');
  if (tool.annotations?.destructiveHint === true) tags.push('write');
  const tagText = tags.length > 0 ? ` [${tags.join(', ')}]` : '';

  const lines: string[] = [`myelin ${entry.group} ${entry.subcommand}${tagText}`, `Tool: ${tool.name}`];
  if (tool.description !== undefined && tool.description !== '') {
    lines.push('', tool.description);
  }
  lines.push('', 'Usage:', `  myelin ${entry.group} ${entry.subcommand} [options]`);

  const properties = tool.inputSchema.properties ?? {};
  const required = new Set(tool.inputSchema.required ?? []);
  const propEntries = Object.entries(properties);
  if (propEntries.length > 0) {
    lines.push('', 'Options:');
    for (const [propName, schema] of propEntries) {
      const flagName = `--${camelToKebab(propName)}`;
      const typeLabel =
        schema.enum !== undefined && schema.enum.length > 0
          ? schema.enum.map((value) => String(value)).join('|')
          : primarySchemaType(schema);
      const reqLabel = required.has(propName) ? ' (required)' : '';
      lines.push(`  ${flagName} <${typeLabel}>${reqLabel}`);
      if (schema.description !== undefined && schema.description !== '') {
        lines.push(`      ${schema.description}`);
      }
    }
  }
  lines.push(
    '',
    'Input helpers:',
    '  --input-json <json|@file|->  Provide full JSON arguments (flags override keys from --input-json)',
    '  Prefix any string or JSON flag value with @path/to/file to load from disk.',
  );
  return `${lines.join('\n')}\n`;
}

async function resolveFilePrefix(raw: string): Promise<string> {
  if (!raw.startsWith('@') || raw.length === 1) return raw;
  const filePath = raw.slice(1);
  return readFile(filePath, 'utf8');
}

async function coerceFlagValue(flagLabel: string, raw: string, schema: JsonSchemaProperty): Promise<unknown> {
  const expectedType = primarySchemaType(schema);
  switch (expectedType) {
    case 'string':
      return resolveFilePrefix(raw);
    case 'boolean': {
      const lower = raw.trim().toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes') return true;
      if (lower === 'false' || lower === '0' || lower === 'no') return false;
      throw new CliError(
        'invalid_argument',
        `Flag ${flagLabel} expects a boolean (true or false, e.g. ${flagLabel} true), received "${raw}".`,
      );
    }
    case 'integer': {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed)) {
        throw new CliError(
          'invalid_argument',
          `Flag ${flagLabel} expects an integer (e.g. ${flagLabel} 10), received "${raw}".`,
        );
      }
      return parsed;
    }
    case 'number': {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) {
        throw new CliError(
          'invalid_argument',
          `Flag ${flagLabel} expects a number (e.g. ${flagLabel} 1.5), received "${raw}".`,
        );
      }
      return parsed;
    }
    case 'array':
    case 'object': {
      const text = await resolveFilePrefix(raw);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new CliError(
          'invalid_argument',
          `Flag ${flagLabel} expects valid JSON (${expectedType}). Pass inline JSON or @path/to/file.json.`,
          { cause: error },
        );
      }
      if (expectedType === 'array' && !Array.isArray(parsed)) {
        throw new CliError('invalid_argument', `Flag ${flagLabel} expects a JSON array.`);
      }
      if (expectedType === 'object' && !isRecord(parsed)) {
        throw new CliError('invalid_argument', `Flag ${flagLabel} expects a JSON object.`);
      }
      return parsed;
    }
    default: {
      const text = await resolveFilePrefix(raw);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
  }
}

export async function parseToolArguments(
  tool: CachedTool,
  tokens: readonly string[],
  inputSource: string | undefined,
  readStdin: () => Promise<string>,
): Promise<Record<string, unknown>> {
  const args: Record<string, unknown> = {};

  if (inputSource !== undefined) {
    const rawJson =
      inputSource === '-'
        ? await readStdin()
        : inputSource.startsWith('@')
          ? await readFile(inputSource.slice(1), 'utf8')
          : inputSource;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch (error) {
      throw new CliError(
        'invalid_argument',
        'Could not parse --input-json as JSON. Pass a JSON object, @path/to/file.json, or - for stdin.',
        { cause: error },
      );
    }
    if (!isRecord(parsed)) {
      throw new CliError('invalid_argument', '--input-json must be a JSON object.');
    }
    Object.assign(args, parsed);
  }

  const properties = tool.inputSchema.properties ?? {};
  const flagToProp = new Map<string, { propName: string; schema: JsonSchemaProperty }>();
  for (const [propName, schema] of Object.entries(properties)) {
    flagToProp.set(propName, { propName, schema });
    flagToProp.set(camelToKebab(propName), { propName, schema });
  }

  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    const eqIndex = token.indexOf('=');
    const rawFlag = eqIndex === -1 ? token.slice(2) : token.slice(2, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);

    if (rawFlag.startsWith('no-') && inlineValue === undefined) {
      const negated = flagToProp.get(rawFlag.slice(3));
      if (negated !== undefined && primarySchemaType(negated.schema) === 'boolean') {
        args[negated.propName] = false;
        continue;
      }
    }

    const matched = flagToProp.get(rawFlag);
    if (matched === undefined) {
      const available = Object.keys(properties)
        .map((key) => `--${camelToKebab(key)}`)
        .join(', ');
      throw new CliError(
        'invalid_argument',
        `Unknown option "--${rawFlag}" for ${tool.name}.${available === '' ? '' : ` Available options: ${available}`}`,
      );
    }

    const expectedType = primarySchemaType(matched.schema);
    if (expectedType === 'boolean' && inlineValue === undefined) {
      const next = tokens[i + 1];
      if (next !== undefined && /^(true|false)$/i.test(next)) {
        args[matched.propName] = next.toLowerCase() === 'true';
        i += 1;
      } else {
        args[matched.propName] = true;
      }
      continue;
    }

    const valueToken = inlineValue ?? tokens[i + 1];
    if (valueToken === undefined) {
      throw new CliError('missing_argument', `Option "--${rawFlag}" requires a value.`);
    }
    if (inlineValue === undefined) i += 1;

    args[matched.propName] = await coerceFlagValue(`--${rawFlag}`, valueToken, matched.schema);
  }

  if (positional.length > 0) {
    const requiredProps = tool.inputSchema.required ?? [];
    const unsetRequired = requiredProps.filter((prop) => args[prop] === undefined);
    const allProps = Object.keys(properties);
    const targetProp =
      unsetRequired.length === 1 && positional.length === 1
        ? unsetRequired[0]
        : allProps.length === 1 && positional.length === 1
          ? allProps[0]
          : undefined;
    if (targetProp === undefined || properties[targetProp] === undefined) {
      throw new CliError(
        'invalid_argument',
        `Unexpected positional argument "${positional[0]}". Pass named flags (run with --help to see options).`,
      );
    }
    args[targetProp] = await coerceFlagValue(
      `--${camelToKebab(targetProp)}`,
      positional[0] ?? '',
      properties[targetProp],
    );
  }

  const missing = (tool.inputSchema.required ?? []).filter((prop) => args[prop] === undefined);
  if (missing.length > 0) {
    const flags = missing.map((prop) => `--${camelToKebab(prop)}`).join(', ');
    const example = missing.map((prop) => `--${camelToKebab(prop)} <value>`).join(' ');
    throw new CliError(
      'missing_argument',
      `Missing required option${missing.length === 1 ? '' : 's'}: ${flags} (e.g. ${example}). Run with --help for usage.`,
    );
  }

  return args;
}
