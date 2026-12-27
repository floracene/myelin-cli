import { isTokenExpiringSoon, refreshProfileToken } from './oauth.js';
import {
  isRecord,
  type ApprovalDecision,
  type ApprovalPromptRequest,
  type CachedTool,
  type CachedToolCatalog,
  type JsonSchemaProperty,
  type StoredProfile,
  type ToolAnnotations,
  type ToolFamily,
} from './types.js';

const MCP_PROTOCOL_VERSION = '2026-07-28';
const MAX_TOOL_LIST_PAGES = 20;
const JSON_RPC_METHOD_NOT_FOUND = -32601;

export class McpClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly rpcCode?: number;
  readonly setupUrl?: string;

  constructor(code: string, message: string, options?: { status?: number; rpcCode?: number; setupUrl?: string }) {
    super(message);
    this.name = 'McpClientError';
    this.code = code;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.rpcCode !== undefined) this.rpcCode = options.rpcCode;
    if (options?.setupUrl !== undefined) this.setupUrl = options.setupUrl;
  }
}

export interface McpContentPart {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolCallResult {
  content: readonly McpContentPart[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

export interface McpClientOptions {
  profile: StoredProfile;
  fetchImpl?: typeof fetch;
  supportsElicitation?: boolean;
  onProfileUpdated?: (profile: StoredProfile) => Promise<void>;
  onApprovalPrompt?: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function parseSseMessages(body: string): unknown[] {
  const messages: unknown[] = [];
  const blocks = body.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (payload === '' || payload === '[DONE]') continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      continue;
    }
  }
  return messages;
}

function toRpcResponse(candidate: Record<string, unknown>): JsonRpcResponse {
  const err = isRecord(candidate.error)
    ? {
        ...(typeof candidate.error.code === 'number' ? { code: candidate.error.code } : {}),
        ...(typeof candidate.error.message === 'string' ? { message: candidate.error.message } : {}),
        ...(candidate.error.data !== undefined ? { data: candidate.error.data } : {}),
      }
    : undefined;
  return {
    ...(typeof candidate.jsonrpc === 'string' ? { jsonrpc: candidate.jsonrpc } : {}),
    ...(typeof candidate.id === 'string' || typeof candidate.id === 'number' || candidate.id === null
      ? { id: candidate.id }
      : {}),
    ...('result' in candidate ? { result: candidate.result } : {}),
    ...(err === undefined ? {} : { error: err }),
  };
}

function extractRpcResponse(contentType: string, rawBody: string, requestId: number): JsonRpcResponse {
  if (/^text\/event-stream\b/i.test(contentType)) {
    const messages = parseSseMessages(rawBody);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (isRecord(candidate) && (candidate.id === requestId || 'result' in candidate || 'error' in candidate)) {
        return toRpcResponse(candidate);
      }
    }
    throw new McpClientError('invalid_response', 'MCP server returned an SSE stream without a JSON-RPC response.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new McpClientError('invalid_response', 'MCP server returned a non-JSON response.');
  }
  if (!isRecord(parsed)) {
    throw new McpClientError('invalid_response', 'MCP server returned an invalid JSON-RPC payload.');
  }
  return toRpcResponse(parsed);
}

export function parseToolFamiliesFromInstructions(instructions: string | undefined): ToolFamily[] {
  if (instructions === undefined) return [];
  const marker = 'Tool families:\n';
  const index = instructions.indexOf(marker);
  if (index === -1) return [];
  const lines = instructions.slice(index + marker.length).split('\n');
  const families: ToolFamily[] = [];
  for (const line of lines) {
    const match = /^- ([^:]+): (.+?) \(([^)]+)\)\.$/.exec(line.trim());
    if (match === null) continue;
    const [, name, summary, toolsCsv] = match;
    if (name === undefined || summary === undefined || toolsCsv === undefined) continue;
    const tools = toolsCsv
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    if (tools.length > 0) {
      families.push({ name: name.trim(), summary: summary.trim(), tools });
    }
  }
  return families;
}

export function parseJsonSchemaProperty(raw: unknown): JsonSchemaProperty {
  if (!isRecord(raw)) return { type: 'object', properties: {} };
  const schema: JsonSchemaProperty = {};
  if (typeof raw.type === 'string') {
    schema.type = raw.type;
  } else if (Array.isArray(raw.type)) {
    schema.type = raw.type.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw.description === 'string') schema.description = raw.description;
  if (Array.isArray(raw.enum)) schema.enum = raw.enum;
  if (isRecord(raw.items)) schema.items = parseJsonSchemaProperty(raw.items);
  if (isRecord(raw.properties)) {
    const props: Record<string, JsonSchemaProperty> = {};
    for (const [key, value] of Object.entries(raw.properties)) {
      props[key] = parseJsonSchemaProperty(value);
    }
    schema.properties = props;
  }
  if (Array.isArray(raw.required)) {
    schema.required = raw.required.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw.additionalProperties === 'boolean') {
    schema.additionalProperties = raw.additionalProperties;
  } else if (isRecord(raw.additionalProperties)) {
    schema.additionalProperties = parseJsonSchemaProperty(raw.additionalProperties);
  }
  if ('default' in raw) schema.default = raw.default;
  if (Array.isArray(raw.anyOf)) schema.anyOf = raw.anyOf.map(parseJsonSchemaProperty);
  if (Array.isArray(raw.oneOf)) schema.oneOf = raw.oneOf.map(parseJsonSchemaProperty);
  return schema;
}

export function parseCachedTool(raw: unknown): CachedTool | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name === '') return null;
  const inputSchema = isRecord(raw.inputSchema)
    ? parseJsonSchemaProperty(raw.inputSchema)
    : { type: 'object', properties: {} };
  const annotations: ToolAnnotations | undefined = isRecord(raw.annotations)
    ? {
        ...(typeof raw.annotations.readOnlyHint === 'boolean' ? { readOnlyHint: raw.annotations.readOnlyHint } : {}),
        ...(typeof raw.annotations.destructiveHint === 'boolean'
          ? { destructiveHint: raw.annotations.destructiveHint }
          : {}),
        ...(typeof raw.annotations.idempotentHint === 'boolean'
          ? { idempotentHint: raw.annotations.idempotentHint }
          : {}),
        ...(typeof raw.annotations.openWorldHint === 'boolean' ? { openWorldHint: raw.annotations.openWorldHint } : {}),
      }
    : undefined;
  return {
    name: raw.name,
    inputSchema,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

function formatApprovalDecision(decision: ApprovalDecision): Record<string, unknown> {
  switch (decision) {
    case 'allow_once':
      return { action: 'accept', content: { decision: 'allow_once' } };
    case 'deny':
      return { action: 'accept', content: { decision: 'deny' } };
    case 'cancel':
      return { action: 'cancel' };
  }
}

export class MyelinMcpClient {
  private profile: StoredProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly supportsElicitation: boolean;
  private readonly onProfileUpdated: ((profile: StoredProfile) => Promise<void>) | undefined;
  private readonly onApprovalPrompt: ((request: ApprovalPromptRequest) => Promise<ApprovalDecision>) | undefined;
  private nextRequestId = 1;

  constructor(options: McpClientOptions) {
    this.profile = options.profile;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.supportsElicitation = options.supportsElicitation ?? false;
    this.onProfileUpdated = options.onProfileUpdated;
    this.onApprovalPrompt = options.onApprovalPrompt;
  }

  get currentProfile(): StoredProfile {
    return this.profile;
  }

  private async ensureFreshToken(): Promise<void> {
    if (!isTokenExpiringSoon(this.profile) || this.profile.refreshToken === undefined) return;
    this.profile = await refreshProfileToken(this.profile, this.fetchImpl);
    await this.onProfileUpdated?.(this.profile);
  }

  private async postRpc(
    method: string,
    params: Record<string, unknown> = {},
    toolName?: string,
    allowRetry = true,
  ): Promise<unknown> {
    await this.ensureFreshToken();
    const requestId = this.nextRequestId++;
    const body = {
      jsonrpc: '2.0',
      id: requestId,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientCapabilities': this.supportsElicitation ? { elicitation: { form: {} } } : {},
        },
      },
    };
    const response = await this.fetchImpl(this.profile.resource, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.profile.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        'mcp-method': method,
        ...(toolName === undefined ? {} : { 'mcp-name': toolName }),
      },
      body: JSON.stringify(body),
    });

    if (response.status === 401) {
      if (allowRetry && this.profile.refreshToken !== undefined) {
        this.profile = await refreshProfileToken(this.profile, this.fetchImpl);
        await this.onProfileUpdated?.(this.profile);
        return this.postRpc(method, params, toolName, false);
      }
      throw new McpClientError(
        'unauthenticated',
        `Authentication expired for profile "${this.profile.name}". Run "myelin login ${this.profile.origin}".`,
        { status: 401 },
      );
    }

    const rawBody = await response.text();
    if (!response.ok) {
      let parsedError: Record<string, unknown> | null = null;
      try {
        const candidate: unknown = JSON.parse(rawBody);
        if (isRecord(candidate)) parsedError = candidate;
      } catch {
        parsedError = null;
      }
      const errorCode =
        parsedError !== null && typeof parsedError.error === 'string' ? parsedError.error : `http_${response.status}`;
      const errorMessage =
        parsedError !== null && typeof parsedError.message === 'string'
          ? parsedError.message
          : `MCP request failed with HTTP ${response.status}.`;
      const setupUrl = parsedError !== null && typeof parsedError.setup === 'string' ? parsedError.setup : undefined;
      throw new McpClientError(errorCode, errorMessage, {
        status: response.status,
        ...(setupUrl === undefined ? {} : { setupUrl }),
      });
    }

    const contentType = response.headers.get('content-type') ?? 'application/json';
    const rpc = extractRpcResponse(contentType, rawBody, requestId);
    if (rpc.error !== undefined) {
      throw new McpClientError(
        'rpc_error',
        typeof rpc.error.message === 'string' ? rpc.error.message : 'MCP JSON-RPC error.',
        ...(typeof rpc.error.code === 'number' ? [{ rpcCode: rpc.error.code }] : []),
      );
    }
    return rpc.result;
  }

  async syncCatalog(): Promise<CachedToolCatalog> {
    let instructions: string | undefined;
    try {
      const discovered = await this.postRpc('server/discover');
      if (isRecord(discovered) && typeof discovered.instructions === 'string') {
        instructions = discovered.instructions;
      }
    } catch (error) {
      if (!(error instanceof McpClientError && error.rpcCode === JSON_RPC_METHOD_NOT_FOUND)) {
        throw error;
      }
    }

    const tools: CachedTool[] = [];
    let cursor: string | undefined;
    let completed = false;
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
      const listed = await this.postRpc('tools/list', cursor === undefined ? {} : { cursor });
      if (!isRecord(listed) || !Array.isArray(listed.tools)) {
        throw new McpClientError('invalid_response', 'tools/list did not return a tool array.');
      }
      for (const rawTool of listed.tools) {
        const parsed = parseCachedTool(rawTool);
        if (parsed !== null) tools.push(parsed);
      }
      if (typeof listed.nextCursor === 'string' && listed.nextCursor !== '') {
        cursor = listed.nextCursor;
      } else {
        completed = true;
        break;
      }
    }
    if (!completed) {
      throw new McpClientError(
        'catalog_pagination_exceeded',
        `tools/list exceeded ${MAX_TOOL_LIST_PAGES} pages without finishing. Update the CLI or check the server pagination cursor.`,
      );
    }

    return {
      syncedAt: new Date().toISOString(),
      origin: this.profile.origin,
      ...(instructions === undefined ? {} : { instructions }),
      families: parseToolFamiliesFromInstructions(instructions),
      tools,
    };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    let rawResult = await this.postRpc('tools/call', { name, arguments: args }, name);

    if (
      isRecord(rawResult) &&
      rawResult.resultType === 'input_required' &&
      typeof rawResult.requestState === 'string'
    ) {
      const inputRequests = isRecord(rawResult.inputRequests) ? rawResult.inputRequests : null;
      const approvalReq = inputRequests !== null && isRecord(inputRequests.approval) ? inputRequests.approval : null;
      const message =
        approvalReq !== null && typeof approvalReq.message === 'string'
          ? approvalReq.message
          : `Approve calling ${name}?`;
      if (this.onApprovalPrompt === undefined) {
        throw new McpClientError(
          'approval_unavailable',
          `${name} requires interactive member approval. Run this command in an interactive terminal.`,
        );
      }
      const decision = await this.onApprovalPrompt({ toolName: name, message });
      rawResult = await this.postRpc(
        'tools/call',
        {
          name,
          arguments: args,
          inputResponses: {
            approval: formatApprovalDecision(decision),
          },
          requestState: rawResult.requestState,
        },
        name,
      );
    }

    if (!isRecord(rawResult)) {
      throw new McpClientError('invalid_response', `Tool ${name} returned an invalid response.`);
    }
    const content: McpContentPart[] = Array.isArray(rawResult.content)
      ? rawResult.content.flatMap((part) => {
          if (!isRecord(part) || typeof part.type !== 'string') return [];
          return [
            {
              type: part.type,
              ...(typeof part.text === 'string' ? { text: part.text } : {}),
              ...(typeof part.data === 'string' ? { data: part.data } : {}),
              ...(typeof part.mimeType === 'string' ? { mimeType: part.mimeType } : {}),
            },
          ];
        })
      : [];

    return {
      content,
      ...(isRecord(rawResult.structuredContent) ? { structuredContent: rawResult.structuredContent } : {}),
      isError: rawResult.isError === true,
    };
  }
}
