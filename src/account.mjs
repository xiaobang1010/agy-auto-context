import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadState, saveAccountIdentity } from './ledger.mjs';
import { createConversationClient } from './ls_client.mjs';
import { readJsonSafe } from './paths.mjs';

const ACCOUNT_PROBE_TIMEOUT_MS = 1500;

export function buildLsFingerprint(lsAddress = '', csrfToken = '') {
  const addr = typeof lsAddress === 'string' ? lsAddress.trim() : '';
  const tok = typeof csrfToken === 'string' ? csrfToken.trim() : '';
  if (!addr && !tok) return '';
  return createHash('sha256').update(`${addr}\n${tok}`).digest('hex').slice(0, 16);
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function normalizeModelKey(model = '') {
  const raw = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!raw || raw === 'auto') return '';
  return raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function resolveScopeModel({ stdinModelName = '', lastTranscriptModel = '' } = {}) {
  const fromStdin = typeof stdinModelName === 'string' ? stdinModelName.trim() : '';
  if (fromStdin && fromStdin.toLowerCase() !== 'auto' && !/\s/.test(fromStdin)) {
    return normalizeModelKey(fromStdin);
  }
  return normalizeModelKey(lastTranscriptModel);
}

export function buildCacheScopeKey(accountKey = '', model = '') {
  const normAccount = normalizeEmail(accountKey);
  if (!normAccount) return '';
  const normModel = normalizeModelKey(model);
  return normModel ? `${normAccount}::${normModel}` : normAccount;
}

async function resolveAccountViaBridge({ pluginDataDir, fetchImpl }) {
  if (!pluginDataDir || typeof fetchImpl !== 'function') return null;
  const bridge = readJsonSafe(join(pluginDataDir, 'bridge.json'), null);
  if (!bridge?.port || !bridge?.token) return null;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/account`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Bridge-Token': bridge.token,
      },
      signal: AbortSignal.timeout(ACCOUNT_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    const key = normalizeEmail(data.key || data.email);
    return { key, email: key, known: Boolean(data.known && key) };
  } catch {
    return null;
  }
}

export async function resolveAccount({
  pluginDataDir,
  env = process.env,
  fetchImpl = globalThis.fetch,
  client = null,
  nowMs = Date.now(),
} = {}) {
  const cached = loadState(pluginDataDir).account || null;
  const cachedKey = normalizeEmail(cached?.email);
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN || '';
  const lsClient = client || (lsAddress && csrfToken
    ? createConversationClient({ lsAddress, csrfToken, fetchImpl, timeoutMs: ACCOUNT_PROBE_TIMEOUT_MS })
    : null);
  if (!lsClient) {
    if (!client) {
      const fromBridge = await resolveAccountViaBridge({ pluginDataDir, fetchImpl });
      if (fromBridge) return fromBridge;
    }
    return { key: cachedKey, email: cachedKey, known: false };
  }

  let auth = null;
  try {
    auth = await lsClient.getAuthStatus();
  } catch {
    return { key: cachedKey, email: cachedKey, known: false };
  }
  if (!auth?.hasValidAuth) {
    return { key: '', email: '', known: false };
  }

  const generation = String(auth.sessionGeneration ?? '');
  const lsFingerprint = buildLsFingerprint(lsAddress, csrfToken);
  const cachedFingerprint = String(cached?.lsFingerprint ?? '');
  const sameInstance = lsFingerprint ? cachedFingerprint === lsFingerprint : true;
  if (cachedKey && sameInstance && generation && generation === String(cached.sessionGeneration ?? '')) {
    return { key: cachedKey, email: cachedKey, known: true };
  }

  let email = '';
  try {
    const userStatus = await lsClient.getUserStatus();
    email = normalizeEmail(userStatus?.email);
  } catch {
    return { key: cachedKey, email: cachedKey, known: false };
  }
  if (!email) {
    return { key: cachedKey, email: cachedKey, known: false };
  }

  saveAccountIdentity(pluginDataDir, { email, sessionGeneration: generation, lsFingerprint, nowMs });
  return { key: email, email, known: true };
}

export function resolveAccountAnchor({
  state,
  conversationId = '',
  accountKey = '',
  transcriptAnchorMs = 0,
} = {}) {
  const fallback = { anchorMs: Number(transcriptAnchorMs) || 0, cacheCold: false };
  if (!accountKey || !conversationId) return fallback;
  const turns = state?.accountTurns?.[conversationId];
  if (!turns || typeof turns !== 'object') return fallback;

  const own = Number(turns[accountKey]);
  if (Number.isFinite(own) && own > 0) {
    return { anchorMs: own, cacheCold: false };
  }
  const hasOtherAccount = Object.keys(turns).some((k) => k !== accountKey && Number(turns[k]) > 0);
  if (!hasOtherAccount) return fallback;
  return { anchorMs: 0, cacheCold: true };
}

export function resolveAccountIdleMinutes({
  state,
  conversationId = '',
  accountKey = '',
  transcriptAnchorMs = 0,
  coldIdleMinutes = 45,
  nowMs = Date.now(),
} = {}) {
  const { anchorMs, cacheCold } = resolveAccountAnchor({
    state,
    conversationId,
    accountKey,
    transcriptAnchorMs,
  });
  const elapsedMinutes = anchorMs > 0 ? Math.max(0, (nowMs - anchorMs) / 60000) : 0;
  return cacheCold ? Math.max(Number(coldIdleMinutes) || 0, elapsedMinutes) : elapsedMinutes;
}