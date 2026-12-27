export type CliErrorCode =
  | 'invalid_url'
  | 'invalid_profile'
  | 'invalid_argument'
  | 'missing_argument'
  | 'oauth_discovery_failed'
  | 'oauth_registration_failed'
  | 'oauth_login_failed'
  | 'oauth_token_exchange_failed'
  | 'oauth_refresh_failed'
  | 'credentials_corrupt'
  | 'catalog_corrupt'
  | 'symlink_rejected'
  | 'cli_error';

export class CliError extends Error {
  readonly code: CliErrorCode;

  constructor(code: CliErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CliError';
    this.code = code;
  }
}

export function safeUnreachableCase(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface JsonSchemaProperty {
  type?: string | readonly string[];
  description?: string;
  enum?: readonly unknown[];
  items?: JsonSchemaProperty;
  properties?: Readonly<Record<string, JsonSchemaProperty>>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchemaProperty;
  default?: unknown;
  anyOf?: readonly JsonSchemaProperty[];
  oneOf?: readonly JsonSchemaProperty[];
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface CachedTool {
  name: string;
  description?: string;
  inputSchema: JsonSchemaProperty;
  annotations?: ToolAnnotations;
}

export interface ToolFamily {
  name: string;
  summary: string;
  tools: readonly string[];
}

export interface CachedToolCatalog {
  syncedAt: string;
  origin: string;
  instructions?: string;
  families: readonly ToolFamily[];
  tools: readonly CachedTool[];
}

export interface StoredProfile {
  name: string;
  origin: string;
  resource: string;
  authorizationServer: string;
  tokenEndpoint: string;
  clientId: string;
  scopes: readonly string[];
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  loggedInAt: string;
}

export interface CredentialsStore {
  version: 1;
  defaultProfile?: string;
  profiles: Record<string, StoredProfile>;
}

export type OutputMode = 'human' | 'json' | 'raw';

export interface ApprovalPromptRequest {
  toolName: string;
  message: string;
}

export type ApprovalDecision = 'allow_once' | 'deny' | 'cancel';
