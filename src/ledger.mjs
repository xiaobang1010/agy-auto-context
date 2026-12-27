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
  const record = {
    oldConversationId: String(entry.oldConversationId || ''),
    newConversationId: String(entry.newConversationId || ''),
    triggerType: entry.triggerType === 'cold' ? 'cold' : 'hot',
    oldContextTokens: Math.max(0, Math.round(Number(entry.oldContextTokens) || 0)),
    idleMinutes: Math.max(0, Math.round(Number(entry.idleMinutes) || 0)),
    oldTitle: String(entry.oldTitle || ''),
    newTitle: String(entry.newTitle || ''),
    createdAt: Number(entry.createdAt) || Date.now(),
  };
  if (typeof entry.chainId === 'string' && entry.chainId) {
    record.chainId = entry.chainId;
  }
  if (typeof entry.summaryMode === 'string' && entry.summaryMode) {
    record.summaryMode = entry.summaryMode;
  }
  if (entry.mode === 'in_place') {
    record.mode = 'in_place';
    if (Number.isFinite(Number(entry.afterStepIndex))) {
      record.afterStepIndex = Number(entry.afterStepIndex);
    }
  }
  if (Number(entry.compactionCostTokens) > 0) {
    record.compactionCostTokens = Math.round(Number(entry.compactionCostTokens));
  }
  ledger.entries.push(record);
  if (ledger.entries.length > MAX_LEDGER_ENTRIES) {
    ledger.entries = ledger.entries.slice(-MAX_LEDGER_ENTRIES);
  }
  writeJsonAtomic(ledgerPath(pluginDataDir), ledger);
  return ledger;
}

export function freezeConversationLedgerMetrics(pluginDataDir, conversationId, metrics) {
  if (!conversationId || !metrics || !Array.isArray(metrics.plannerSteps) || metrics.plannerSteps.length === 0) {
    return false;
  }
  const ledger = loadLedger(pluginDataDir);
  let changed = false;
  let actual = 0;
  for (const s of metrics.plannerSteps) {
    actual += (Number(s.inputTokens) || 0) + CACHE_READ_WEIGHT * (Number(s.cacheReadTokens) || 0);
  }
  const stepCount = metrics.plannerSteps.length;
  for (const entry of ledger.entries) {
    if (entry?.newConversationId !== conversationId) continue;
    entry.frozenActual = actual;
    entry.frozenStepCount = stepCount;
    changed = true;
  }
  if (changed) {
    writeJsonAtomic(ledgerPath(pluginDataDir), ledger);
  }
  return changed;
}

export function loadState(pluginDataDir) {
  const raw = readJsonSafe(statePath(pluginDataDir), null);
  const safe = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    handedOff: safe.handedOff && typeof safe.handedOff === 'object' ? safe.handedOff : {},
    handoffTargets: safe.handoffTargets && typeof safe.handoffTargets === 'object' ? safe.handoffTargets : {},
    reminded: safe.reminded && typeof safe.reminded === 'object' ? safe.reminded : {},
    chains: safe.chains && typeof safe.chains === 'object' ? safe.chains : {},
    pendingCleanup: safe.pendingCleanup && typeof safe.pendingCleanup === 'object' ? safe.pendingCleanup : {},
    cleanedUp: safe.cleanedUp && typeof safe.cleanedUp === 'object' ? safe.cleanedUp : {},
    internalHelpers: safe.internalHelpers && typeof safe.internalHelpers === 'object' ? safe.internalHelpers : {},
    inPlaceCompacting: safe.inPlaceCompacting && typeof safe.inPlaceCompacting === 'object' ? safe.inPlaceCompacting : {},
    inPlaceCompactPending: safe.inPlaceCompactPending && typeof safe.inPlaceCompactPending === 'object' ? safe.inPlaceCompactPending : {},
    historyNavInjected: safe.historyNavInjected && typeof safe.historyNavInjected === 'object' ? safe.historyNavInjected : {},
    detectedLocale: typeof safe.detectedLocale === 'string' ? safe.detectedLocale : '',
  };
}

export function recordHandoffState(pluginDataDir, {
  oldConversationId,
  newConversationId,
  chainId = '',
  segmentCount = 1,
  oldSessionAction = 'keep',
  nowMs = Date.now(),
}) {
  const state = loadState(pluginDataDir);
  const resolvedChainId = chainId || state.chains[oldConversationId]?.chainId || oldConversationId || '';
  if (oldConversationId) {
    state.handedOff[oldConversationId] = {
      handedOffAt: nowMs,
      newConversationId: newConversationId || '',
    };
    if (resolvedChainId) {
      state.chains[oldConversationId] = {
        chainId: resolvedChainId,
        segmentIndex: Math.max(1, Number(segmentCount) || 1),
        parentId: state.chains[oldConversationId]?.parentId || '',
      };
    }
  }
  if (newConversationId) {
    state.handoffTargets[newConversationId] = {
      fromConversationId: oldConversationId || '',
      chainId: resolvedChainId,
      createdAt: nowMs,
    };
    if (resolvedChainId) {
      state.chains[newConversationId] = {
        chainId: resolvedChainId,
        segmentIndex: Math.max(1, Number(segmentCount) || 1) + 1,
        parentId: oldConversationId || '',
      };
    }
    if (oldConversationId && (oldSessionAction === 'delete' || oldSessionAction === 'archive')) {
      state.pendingCleanup[newConversationId] = {
        oldConversationId,
        chainId: resolvedChainId,
        action: oldSessionAction,
        createdAt: nowMs,
      };
    }
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function clearPendingCleanup(pluginDataDir, newConversationId, { oldConversationId = '', action = '', chainId = '', nowMs = Date.now() } = {}) {
  const state = loadState(pluginDataDir);
  if (newConversationId && Object.prototype.hasOwnProperty.call(state.pendingCleanup, newConversationId)) {
    delete state.pendingCleanup[newConversationId];
  }
  if (oldConversationId && action) {
    state.cleanedUp[oldConversationId] = {
      action,
      chainId,
      cleanedAt: nowMs,
    };
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function markInternalHelper(pluginDataDir, helperId, nowMs = Date.now()) {
  if (!helperId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  state.internalHelpers[helperId] = nowMs;
  const cutoff = nowMs - 30 * 60000;
  for (const [id, ts] of Object.entries(state.internalHelpers)) {
    if (Number(ts) < cutoff) delete state.internalHelpers[id];
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function unmarkInternalHelper(pluginDataDir, helperId) {
  if (!helperId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  if (Object.prototype.hasOwnProperty.call(state.internalHelpers, helperId)) {
    delete state.internalHelpers[helperId];
    writeJsonAtomic(statePath(pluginDataDir), state);
  }
  return state;
}

export function markInPlaceCompacting(pluginDataDir, conversationId, nowMs = Date.now()) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  state.inPlaceCompacting[conversationId] = nowMs;
  const cutoff = nowMs - 10 * 60000;
  for (const [id, ts] of Object.entries(state.inPlaceCompacting)) {
    if (Number(ts) < cutoff) delete state.inPlaceCompacting[id];
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function clearInPlaceCompacting(pluginDataDir, conversationId) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  if (Object.prototype.hasOwnProperty.call(state.inPlaceCompacting, conversationId)) {
    delete state.inPlaceCompacting[conversationId];
    writeJsonAtomic(statePath(pluginDataDir), state);
  }
  return state;
}

export function markInPlaceCompactPending(pluginDataDir, conversationId, { baselineCheckpointCount = 0, nowMs = Date.now() } = {}) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  state.inPlaceCompactPending[conversationId] = {
    sentAt: nowMs,
    baselineCheckpointCount: Math.max(0, Number(baselineCheckpointCount) || 0),
  };
  const cutoff = nowMs - 30 * 60000;
  for (const [id, item] of Object.entries(state.inPlaceCompactPending)) {
    if (Number(item?.sentAt || 0) < cutoff) delete state.inPlaceCompactPending[id];
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function clearInPlaceCompactPending(pluginDataDir, conversationId) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  if (Object.prototype.hasOwnProperty.call(state.inPlaceCompactPending, conversationId)) {
    delete state.inPlaceCompactPending[conversationId];
    writeJsonAtomic(statePath(pluginDataDir), state);
  }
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

export function markHistoryNavInjected(pluginDataDir, conversationId, nowMs = Date.now()) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  state.historyNavInjected[conversationId] = nowMs;
  const entries = Object.entries(state.historyNavInjected);
  if (entries.length > 500) {
    entries.sort((a, b) => Number(a[1]) - Number(b[1]));
    for (const [id] of entries.slice(0, entries.length - 500)) {
      delete state.historyNavInjected[id];
    }
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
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

export function computeSavingsSummary({ pluginDataDir, conversationId = '', env = process.env, readMetricsFn = null } = {}) {
  const ledger = loadLedger(pluginDataDir);
  const filterConvId = typeof conversationId === 'string' ? conversationId.trim() : '';
  let totalActual = 0;
  let totalBaseline = 0;
  let countedHandoffs = 0;

  const reader = typeof readMetricsFn === 'function'
    ? readMetricsFn
    : (convId) => {
      const p = resolveSafeTranscriptPath({ conversationId: convId, env });
      return p ? analyzeTranscript(p) : null;
    };

  for (let i = 0; i < ledger.entries.length; i += 1) {
    const entry = ledger.entries[i];
    if (!entry?.newConversationId) continue;
    if (filterConvId && entry.newConversationId !== filterConvId) continue;
    const baseCtx = Number(entry.oldContextTokens) || 0;
    if (baseCtx <= 0) continue;

    const metrics = reader(entry.newConversationId);
    let steps = metrics?.plannerSteps;
    const minStep = entry.mode === 'in_place' && Number.isFinite(Number(entry.afterStepIndex))
      ? Number(entry.afterStepIndex)
      : -Infinity;
    let maxStep = Infinity;
    for (let j = i + 1; j < ledger.entries.length; j += 1) {
      const nextEntry = ledger.entries[j];
      if (nextEntry?.mode === 'in_place' && nextEntry.newConversationId === entry.newConversationId && Number.isFinite(Number(nextEntry.afterStepIndex))) {
        maxStep = Number(nextEntry.afterStepIndex);
        break;
      }
    }
    if (Array.isArray(steps) && (minStep > -Infinity || maxStep < Infinity)) {
      steps = steps.filter((s) => Number(s.stepIndex) > minStep && Number(s.stepIndex) < maxStep);
    }

    let compactionCost = Number(entry.compactionCostTokens) > 0 ? Number(entry.compactionCostTokens) : 0;
    if (compactionCost === 0 && entry.mode === 'in_place' && Array.isArray(metrics?.checkpoints) && Number.isFinite(Number(entry.afterStepIndex))) {
      const cp = metrics.checkpoints.find((c) => Number(c.stepIndex) === Number(entry.afterStepIndex));
      if (cp) {
        compactionCost = (Number(cp.inputTokens) || 0) + CACHE_READ_WEIGHT * (Number(cp.cacheReadTokens) || 0);
      }
    }

    let actual = 0;
    let n = 0;

    if (Array.isArray(steps) && steps.length > 0) {
      for (const s of steps) {
        actual += (Number(s.inputTokens) || 0) + CACHE_READ_WEIGHT * (Number(s.cacheReadTokens) || 0);
      }
      n = steps.length;
    } else if (Number(entry.frozenStepCount) > 0 && Number.isFinite(Number(entry.frozenActual))) {
      actual = Number(entry.frozenActual);
      n = Number(entry.frozenStepCount);
    } else {
      continue;
    }

    actual += compactionCost;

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
