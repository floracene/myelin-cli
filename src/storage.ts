import { chmod, lstat, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseCachedTool } from './mcpClient.js';
import {
  CliError,
  isRecord,
  type CachedTool,
  type CachedToolCatalog,
  type CredentialsStore,
  type StoredProfile,
  type ToolFamily,
} from './types.js';

const CREDENTIALS_FILE = 'credentials.json';
const MAX_PROFILE_NAME_LENGTH = 64;
const PROFILE_NAME_RE = new RegExp(`^[a-z0-9][a-z0-9._-]{0,${MAX_PROFILE_NAME_LENGTH - 1}}$`);

export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (typeof env.MYELIN_CONFIG_DIR === 'string' && env.MYELIN_CONFIG_DIR.trim() !== '') {
    return env.MYELIN_CONFIG_DIR.trim();
  }
  if (typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim() !== '') {
    return join(env.XDG_CONFIG_HOME.trim(), 'myelin');
  }
  return join(homedir(), '.config', 'myelin');
}

export function normalizeProfileName(input: string): string {
  const normalized = input.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(normalized)) {
    throw new CliError(
      'invalid_profile',
      `Invalid profile name "${input}". Use 1 to ${MAX_PROFILE_NAME_LENGTH} lowercase letters, digits, dots, underscores, or hyphens (e.g. "my-org").`,
    );
  }
  return normalized;
}

export function defaultProfileNameFromOrigin(origin: string): string {
  const parsed = new URL(origin);
  const firstLabel = parsed.hostname.split('.')[0] ?? 'default';
  const sanitized = firstLabel
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_PROFILE_NAME_LENGTH);
  return PROFILE_NAME_RE.test(sanitized) ? sanitized : 'default';
}

async function assertNotSymlink(path: string, label: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) {
      throw new CliError('symlink_rejected', `Refusing to use symlinked ${label}: ${path}`);
    }
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function ensureConfigDir(configDir: string): Promise<void> {
  await assertNotSymlink(configDir, 'config directory');
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await chmod(configDir, 0o700);
}

async function writePrivateJson(configDir: string, filename: string, value: unknown): Promise<void> {
  await ensureConfigDir(configDir);
  const target = join(configDir, filename);
  await assertNotSymlink(target, filename);
  const temp = join(configDir, `.${filename}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(temp, 0o600);
  try {
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function emptyStore(): CredentialsStore {
  return { version: 1, profiles: {} };
}

export async function loadCredentialsStore(configDir: string): Promise<CredentialsStore> {
  await assertNotSymlink(configDir, 'config directory');
  const path = join(configDir, CREDENTIALS_FILE);
  const exists = await assertNotSymlink(path, CREDENTIALS_FILE);
  if (!exists) return emptyStore();
  const raw = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      'credentials_corrupt',
      `Could not parse ${path}. Delete or fix the file and run "myelin login" again.`,
      { cause: error },
    );
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.profiles)) {
    throw new CliError('credentials_corrupt', `Unsupported credentials format in ${path}. Run "myelin login" again.`);
  }
  const profiles: Record<string, StoredProfile> = {};
  for (const [key, value] of Object.entries(parsed.profiles)) {
    if (
      isRecord(value) &&
      typeof value.name === 'string' &&
      typeof value.origin === 'string' &&
      typeof value.resource === 'string' &&
      typeof value.authorizationServer === 'string' &&
      typeof value.tokenEndpoint === 'string' &&
      typeof value.clientId === 'string' &&
      Array.isArray(value.scopes) &&
      typeof value.accessToken === 'string' &&
      typeof value.loggedInAt === 'string'
    ) {
      profiles[key] = {
        name: value.name,
        origin: value.origin,
        resource: value.resource,
        authorizationServer: value.authorizationServer,
        tokenEndpoint: value.tokenEndpoint,
        clientId: value.clientId,
        scopes: value.scopes.filter((scope): scope is string => typeof scope === 'string'),
        accessToken: value.accessToken,
        loggedInAt: value.loggedInAt,
        ...(typeof value.refreshToken === 'string' ? { refreshToken: value.refreshToken } : {}),
        ...(typeof value.expiresAt === 'string' ? { expiresAt: value.expiresAt } : {}),
      };
    }
  }
  return {
    version: 1,
    profiles,
    ...(typeof parsed.defaultProfile === 'string' ? { defaultProfile: parsed.defaultProfile } : {}),
  };
}

export async function saveCredentialsStore(configDir: string, store: CredentialsStore): Promise<void> {
  await writePrivateJson(configDir, CREDENTIALS_FILE, store);
}

export async function saveProfile(configDir: string, profile: StoredProfile, makeDefault = true): Promise<void> {
  const store = await loadCredentialsStore(configDir);
  store.profiles[profile.name] = profile;
  if (makeDefault || store.defaultProfile === undefined) {
    store.defaultProfile = profile.name;
  }
  await saveCredentialsStore(configDir, store);
}

export async function updateExistingProfile(configDir: string, profile: StoredProfile): Promise<boolean> {
  const store = await loadCredentialsStore(configDir);
  if (!Object.hasOwn(store.profiles, profile.name)) return false;
  store.profiles[profile.name] = profile;
  await saveCredentialsStore(configDir, store);
  return true;
}

export async function removeCatalog(configDir: string, profileName: string): Promise<void> {
  await assertNotSymlink(configDir, 'config directory');
  const filename = catalogFilename(profileName);
  const path = join(configDir, filename);
  await assertNotSymlink(path, filename);
  await rm(path, { force: true });
}

export async function removeProfile(configDir: string, profileName: string): Promise<boolean> {
  const store = await loadCredentialsStore(configDir);
  if (!Object.hasOwn(store.profiles, profileName)) return false;
  delete store.profiles[profileName];
  if (store.defaultProfile === profileName) {
    const remaining = Object.keys(store.profiles).sort((a, b) => a.localeCompare(b));
    if (remaining[0] === undefined) {
      delete store.defaultProfile;
    } else {
      store.defaultProfile = remaining[0];
    }
  }
  await saveCredentialsStore(configDir, store);
  await removeCatalog(configDir, profileName);
  return true;
}

export function resolveProfile(store: CredentialsStore, requestedProfile?: string): StoredProfile | null {
  if (requestedProfile !== undefined) {
    const name = normalizeProfileName(requestedProfile);
    return Object.hasOwn(store.profiles, name) ? (store.profiles[name] ?? null) : null;
  }
  if (store.defaultProfile !== undefined && Object.hasOwn(store.profiles, store.defaultProfile)) {
    return store.profiles[store.defaultProfile] ?? null;
  }
  const names = Object.keys(store.profiles);
  if (names.length === 1 && names[0] !== undefined && Object.hasOwn(store.profiles, names[0])) {
    return store.profiles[names[0]] ?? null;
  }
  return null;
}

function catalogFilename(profileName: string): string {
  return `catalog-${normalizeProfileName(profileName)}.json`;
}

export async function loadCatalog(configDir: string, profileName: string): Promise<CachedToolCatalog | null> {
  await assertNotSymlink(configDir, 'config directory');
  const normalized = normalizeProfileName(profileName);
  const filename = catalogFilename(normalized);
  const path = join(configDir, filename);
  const exists = await assertNotSymlink(path, filename);
  if (!exists) return null;
  const raw = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      'catalog_corrupt',
      `Could not parse cached command catalog ${path}. Run "myelin sync --profile ${normalized}" to rebuild it.`,
      { cause: error },
    );
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.syncedAt !== 'string' ||
    typeof parsed.origin !== 'string' ||
    !Array.isArray(parsed.families) ||
    !Array.isArray(parsed.tools)
  ) {
    throw new CliError(
      'catalog_corrupt',
      `Unsupported cached command catalog format in ${path}. Run "myelin sync --profile ${normalized}" to rebuild it.`,
    );
  }
  const families: ToolFamily[] = [];
  for (const item of parsed.families) {
    if (
      isRecord(item) &&
      typeof item.name === 'string' &&
      typeof item.summary === 'string' &&
      Array.isArray(item.tools)
    ) {
      families.push({
        name: item.name,
        summary: item.summary,
        tools: item.tools.filter((toolName): toolName is string => typeof toolName === 'string'),
      });
    }
  }
  const tools: CachedTool[] = [];
  for (const item of parsed.tools) {
    const tool = parseCachedTool(item);
    if (tool !== null) tools.push(tool);
  }
  return {
    syncedAt: parsed.syncedAt,
    origin: parsed.origin,
    ...(typeof parsed.instructions === 'string' ? { instructions: parsed.instructions } : {}),
    families,
    tools,
  };
}

export async function saveCatalog(configDir: string, profileName: string, catalog: CachedToolCatalog): Promise<void> {
  await writePrivateJson(configDir, catalogFilename(profileName), catalog);
}
