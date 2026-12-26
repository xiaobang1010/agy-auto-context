import { join } from 'node:path';
import { readJsonSafe, resolveSafeTranscriptPath, writeJsonAtomic } from './paths.mjs';
import { analyzeTranscript } from './transcript.mjs';

const MAX_LEDGER_ENTRIES = 500;
const CACHE_READ_WEIGHT = 0.1;

function ledgerPath(pluginDataDir) {
  return join(pluginDataDir, 'ledger.json');
}

function statePath(pluginDataDir) {
  return join(pluginDataDir, 'state.json');
}

export function loadLedger(pluginDataDir) {
  const raw = readJsonSafe(ledgerPath(pluginDataDir), null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) {
    return { entries: [] };
  }
  return { entries: raw.entries };
}

export function appendLedgerEntry(pluginDataDir, entry) {
  const ledger = loadLedger(pluginDataDir);
  ledger.entries.push({
    oldConversationId: String(entry.oldConversationId || ''),
    newConversationId: String(entry.newConversationId || ''),
    triggerType: entry.triggerType === 'cold' ? 'cold' : 'hot',
    oldContextTokens: Math.max(0, Math.round(Number(entry.oldContextTokens) || 0)),
    idleMinutes: Math.max(0, Math.round(Number(entry.idleMinutes) || 0)),
    oldTitle: String(entry.oldTitle || ''),
    newTitle: String(entry.newTitle || ''),
    createdAt: Number(entry.createdAt) || Date.now(),
  });
  if (ledger.entries.length > MAX_LEDGER_ENTRIES) {
    ledger.entries = ledger.entries.slice(-MAX_LEDGER_ENTRIES);
  }
  writeJsonAtomic(ledgerPath(pluginDataDir), ledger);
  return ledger;
}

export function loadState(pluginDataDir) {
  const raw = readJsonSafe(statePath(pluginDataDir), null);
  const safe = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    handedOff: safe.handedOff && typeof safe.handedOff === 'object' ? safe.handedOff : {},
    handoffTargets: safe.handoffTargets && typeof safe.handoffTargets === 'object' ? safe.handoffTargets : {},
    reminded: safe.reminded && typeof safe.reminded === 'object' ? safe.reminded : {},
    detectedLocale: typeof safe.detectedLocale === 'string' ? safe.detectedLocale : '',
  };
}

export function recordHandoffState(pluginDataDir, { oldConversationId, newConversationId, nowMs = Date.now() }) {
  const state = loadState(pluginDataDir);
  if (oldConversationId) {
    state.handedOff[oldConversationId] = {
      handedOffAt: nowMs,
      newConversationId: newConversationId || '',
    };
  }
  if (newConversationId) {
    state.handoffTargets[newConversationId] = {
      fromConversationId: oldConversationId || '',
      createdAt: nowMs,
    };
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function recordReminderState(pluginDataDir, { conversationId, nowMs = Date.now() }) {
  const state = loadState(pluginDataDir);
  if (conversationId) {
    state.reminded[conversationId] = { remindedAt: nowMs };
    writeJsonAtomic(statePath(pluginDataDir), state);
  }
  return state;
}

export function saveDetectedLocale(pluginDataDir, locale) {
  if (!locale) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  if (state.detectedLocale === locale) return state;
  state.detectedLocale = locale;
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function computeSavingsSummary({ pluginDataDir, env = process.env, readMetricsFn = null } = {}) {
  const ledger = loadLedger(pluginDataDir);
  let totalActual = 0;
  let totalBaseline = 0;
  let countedHandoffs = 0;

  const reader = typeof readMetricsFn === 'function'
    ? readMetricsFn
    : (convId) => {
      const p = resolveSafeTranscriptPath({ conversationId: convId, env });
      return p ? analyzeTranscript(p) : null;
    };

  for (const entry of ledger.entries) {
    if (!entry?.newConversationId) continue;
    const baseCtx = Number(entry.oldContextTokens) || 0;
    if (baseCtx <= 0) continue;

    const metrics = reader(entry.newConversationId);
    const steps = metrics?.plannerSteps;
    if (!Array.isArray(steps) || steps.length === 0) continue;

    let actual = 0;
    for (const s of steps) {
      actual += (Number(s.inputTokens) || 0) + CACHE_READ_WEIGHT * (Number(s.cacheReadTokens) || 0);
    }

    const n = steps.length;
    const baseline = entry.triggerType === 'cold'
      ? baseCtx + Math.max(0, n - 1) * CACHE_READ_WEIGHT * baseCtx
      : n * CACHE_READ_WEIGHT * baseCtx;

    if (baseline <= 0) continue;
    totalActual += actual;
    totalBaseline += baseline;
    countedHandoffs += 1;
  }

  if (countedHandoffs === 0 || totalBaseline <= 0) {
    return {
      hasData: false,
      countedHandoffs: 0,
      savedTokens: 0,
      savedPct: 0,
      totalActual: 0,
      totalBaseline: 0,
    };
  }

  const savedTokens = totalBaseline - totalActual;
  const savedPct = (savedTokens / totalBaseline) * 100;
  return {
    hasData: true,
    countedHandoffs,
    savedTokens,
    savedPct,
    totalActual,
    totalBaseline,
  };
}
