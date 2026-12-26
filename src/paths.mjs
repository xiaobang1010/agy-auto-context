import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

const SIMPLE_ID_RE = /^[0-9a-f-]{8,128}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V2_HINT_RE = /^[A-Za-z0-9_-]{1,255}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isQualifiedId(id) {
  if (typeof id !== 'string' || id.includes('..') || id.includes('\\')) return false;
  const parts = id.split('/');
  if (parts[0] === 'v1' && parts.length === 4) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V1_LEAF_RE.test(parts[3]);
  }
  if (parts[0] === 'v2' && parts.length === 5) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V2_HINT_RE.test(parts[3]) && V1_LEAF_RE.test(parts[4]);
  }
  return false;
}

export function isValidConversationId(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('..') && !id.includes('\\') && (SIMPLE_ID_RE.test(id) || isQualifiedId(id));
}

function normalizeForCompare(p) {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function withTrailingSep(p) {
  return p.endsWith(sep) ? p : p + sep;
}

export function isPathWithin(rootDir, targetPath, { mustExist = false, fileOnly = false } = {}) {
  if (!rootDir || !targetPath) return false;
  try {
    const resolvedRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
    const rootCmp = withTrailingSep(normalizeForCompare(resolvedRoot));
    if (mustExist || existsSync(targetPath)) {
      const st = statSync(targetPath);
      if (fileOnly && !st.isFile()) return false;
      const realTarget = realpathSync(targetPath);
      const targetCmp = normalizeForCompare(realTarget);
      return targetCmp === normalizeForCompare(resolvedRoot) || targetCmp.startsWith(rootCmp);
    }
    const targetCmp = normalizeForCompare(targetPath);
    return targetCmp === normalizeForCompare(resolvedRoot) || targetCmp.startsWith(rootCmp);
  } catch {
    return false;
  }
}

export function resolveAppDataDir(env = process.env) {
  const fromEnv = typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' ? env.ANTIGRAVITY_APP_DATA_DIR.trim() : '';
  if (fromEnv) return resolve(fromEnv);
  return resolve(homedir(), '.gemini', 'antigravity');
}

export function resolveBrainRoot(env = process.env) {
  return resolve(resolveAppDataDir(env), 'brain');
}

export function resolvePluginDataDir(env = process.env) {
  const fromEnv = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  if (fromEnv) return resolve(fromEnv);
  return resolve(resolveAppDataDir(env), 'plugin_data', 'agy-auto-context');
}

export function resolveSafeTranscriptPath({ conversationId = '', explicitPath = '', env = process.env } = {}) {
  const brainRoot = resolveBrainRoot(env);
  if (typeof explicitPath === 'string' && explicitPath.trim()) {
    const trimmed = explicitPath.trim();
    if (!isAbsolute(trimmed)) return null;
    if (!isPathWithin(brainRoot, trimmed, { mustExist: true, fileOnly: true })) return null;
    return realpathSync(trimmed);
  }
  if (!isValidConversationId(conversationId)) return null;
  const convDir = resolve(brainRoot, ...conversationId.split('/'));
  if (!isPathWithin(brainRoot, convDir)) return null;
  const logsDir = join(convDir, '.system_generated', 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const candidate = join(logsDir, name);
    if (isPathWithin(brainRoot, candidate, { mustExist: true, fileOnly: true })) {
      return realpathSync(candidate);
    }
  }
  return null;
}

export function resolveHandoffPath(pluginDataDir, conversationId) {
  if (!pluginDataDir || !isValidConversationId(conversationId)) return null;
  const dir = resolve(pluginDataDir, 'handoffs');
  const safeName = `${conversationId.replace(/\//g, '_')}.md`;
  const target = resolve(dir, safeName);
  if (!isPathWithin(dir, target)) return null;
  return target;
}

export function resolveChainMarkdownPath(pluginDataDir, chainId) {
  if (!pluginDataDir || !isValidConversationId(chainId)) return null;
  const dir = resolve(pluginDataDir, 'chains');
  const safeName = `${chainId.replace(/\//g, '_')}.md`;
  const target = resolve(dir, safeName);
  if (!isPathWithin(dir, target)) return null;
  return target;
}

export function resolveChainJsonlPath(pluginDataDir, chainId) {
  if (!pluginDataDir || !isValidConversationId(chainId)) return null;
  const dir = resolve(pluginDataDir, 'chains');
  const safeName = `${chainId.replace(/\//g, '_')}.jsonl`;
  const target = resolve(dir, safeName);
  if (!isPathWithin(dir, target)) return null;
  return target;
}

export function resolveChainAssetsDir(pluginDataDir, chainId, conversationId = '') {
  if (!pluginDataDir || !isValidConversationId(chainId)) return null;
  const dir = resolve(pluginDataDir, 'chains');
  const chainAssets = resolve(dir, `${chainId.replace(/\//g, '_')}_assets`);
  if (!isPathWithin(dir, chainAssets)) return null;
  if (!conversationId) return chainAssets;
  if (!isValidConversationId(conversationId)) return null;
  const target = resolve(chainAssets, conversationId.replace(/\//g, '_'));
  if (!isPathWithin(chainAssets, target)) return null;
  return target;
}

export function resolveConversationBrainDir({ conversationId = '', env = process.env } = {}) {
  if (!isValidConversationId(conversationId)) return null;
  const brainRoot = resolveBrainRoot(env);
  const convDir = resolve(brainRoot, ...conversationId.split('/'));
  if (!isPathWithin(brainRoot, convDir, { mustExist: true })) return null;
  return realpathSync(convDir);
}

export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeTextAtomic(filePath, text) {
  const parent = dirname(filePath);
  ensureDir(parent);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, text, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
