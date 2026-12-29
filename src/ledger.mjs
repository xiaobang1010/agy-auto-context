import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonSafe, resolveChainAssetsDir, resolveSafeTranscriptPath, writeJsonAtomic } from './paths.mjs';
import { deriveModelWeights } from './quota.mjs';
import { analyzeTranscript } from './transcript.mjs';

const MAX_LEDGER_ENTRIES = 500;
const DEFAULT_CACHE_READ_WEIGHT = 0.1;
const GEMINI_4_CACHE_READ_WEIGHT = 0.05;
const GEMINI_4_MODEL_RE = /\bgemini(?:[-_\s]4\b|[-_\s](?:4[-_\s])?(?:neon|carbon|helium|hydrogen|argon)\b)/i;
const DEFAULT_OUTPUT_WEIGHT = 6;
const CLAUDE_OUTPUT_WEIGHT = 5;
const CLAUDE_MODEL_RE = /\b(?:claude|opus|sonnet|haiku)\b/i;
const NATIVE_AUTO_COMPACT_LIMIT = 512000;
const NATIVE_POST_COMPACT_TOKENS = 33000;
const NATIVE_COMPACT_OVERHEAD_TOKENS = 2800;
const NATIVE_COMPACT_OUTPUT_HOT = 5000;
const NATIVE_COMPACT_OUTPUT_COLD = 7000;

export function resolveCacheReadWeight(model, modelWeights = null) {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!m) return DEFAULT_CACHE_READ_WEIGHT;
  const calibrated = modelWeights?.byModel?.[m]?.cacheReadWeight;
  if (Number.isFinite(calibrated) && calibrated > 0) return calibrated;
  if (GEMINI_4_MODEL_RE.test(m)) return GEMINI_4_CACHE_READ_WEIGHT;
  return DEFAULT_CACHE_READ_WEIGHT;
}

export function resolveOutputWeight(model, modelWeights = null) {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!m) return DEFAULT_OUTPUT_WEIGHT;
  const calibrated = modelWeights?.byModel?.[m]?.outputWeight;
  if (Number.isFinite(calibrated) && calibrated > 0) return calibrated;
  if (CLAUDE_MODEL_RE.test(m)) return CLAUDE_OUTPUT_WEIGHT;
  return DEFAULT_OUTPUT_WEIGHT;
}

export function resolveModelUnitWeight(model, modelWeights = null) {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!m) return 1;
  const calibrated = modelWeights?.byModel?.[m]?.unitWeight;
  return Number.isFinite(calibrated) && calibrated > 0 ? calibrated : 1;
}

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

function getEntryStepBounds(entries, index) {
  const entry = entries[index];
  const minStep = entry?.mode === 'in_place' && Number.isFinite(Number(entry.afterStepIndex))
    ? Number(entry.afterStepIndex)
    : -Infinity;
  let maxStep = Infinity;
  for (let j = index + 1; j < entries.length; j += 1) {
    const nextEntry = entries[j];
    if (nextEntry?.mode === 'in_place' && nextEntry.newConversationId === entry.newConversationId && Number.isFinite(Number(nextEntry.afterStepIndex))) {
      maxStep = Math.min(maxStep, Number(nextEntry.afterStepIndex));
      break;
    }
  }
  return { minStep, maxStep };
}

function sliceEntrySteps(entries, index, metrics) {
  const steps = metrics?.plannerSteps;
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const { minStep, maxStep } = getEntryStepBounds(entries, index);
  if (minStep === -Infinity && maxStep === Infinity) return steps;
  return steps.filter((s) => {
    const idx = Number(s?.stepIndex);
    return Number.isFinite(idx) && idx > minStep && idx < maxStep;
  });
}

function sliceEntryUntrackedCheckpoints(entries, index, metrics) {
  const checkpoints = metrics?.checkpoints;
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) return [];
  const { minStep, maxStep } = getEntryStepBounds(entries, index);
  return checkpoints
    .filter((cp) => {
      const idx = Number(cp?.stepIndex);
      return Number.isFinite(idx) && idx > minStep && idx < maxStep;
    })
    .sort((a, b) => Number(a.stepIndex) - Number(b.stepIndex));
}

function resolveCheckpointModel(cp, allSteps, fallbackModel = '') {
  if (typeof cp?.model === 'string' && cp.model.trim()) return cp.model.trim();
  const cpIdx = Number(cp?.stepIndex);
  if (Array.isArray(allSteps) && Number.isFinite(cpIdx)) {
    for (let i = allSteps.length - 1; i >= 0; i -= 1) {
      const s = allSteps[i];
      if (Number(s?.stepIndex) < cpIdx && typeof s?.model === 'string' && s.model.trim()) {
        return s.model.trim();
      }
    }
  }
  return fallbackModel;
}

function computeUntrackedCheckpointsCost(untrackedCps, allSteps, modelWeights = null, fallbackModel = '') {
  if (!Array.isArray(untrackedCps) || untrackedCps.length === 0) return 0;
  let total = 0;
  for (const cp of untrackedCps) {
    const cpModel = resolveCheckpointModel(cp, allSteps, fallbackModel);
    const w = resolveCacheReadWeight(cpModel, modelWeights);
    const ow = resolveOutputWeight(cpModel, modelWeights);
    const uw = resolveModelUnitWeight(cpModel, modelWeights);
    total += uw * (
      (Number(cp?.inputTokens) || 0)
      + w * (Number(cp?.cacheReadTokens) || 0)
      + ow * (Number(cp?.outputTokens) || 0)
    );
  }
  return total;
}

function resolveCompactionModel(entry, metrics, steps) {
  if (entry?.mode === 'in_place' && Number.isFinite(Number(entry.afterStepIndex))) {
    const targetIdx = Number(entry.afterStepIndex);
    const cp = Array.isArray(metrics?.checkpoints)
      ? metrics.checkpoints.find((c) => Number(c?.stepIndex) === targetIdx)
      : null;
    const fromCp = resolveCheckpointModel(cp || { stepIndex: targetIdx }, metrics?.plannerSteps, '');
    if (fromCp) return fromCp;
  }
  if (typeof entry?.summaryMode === 'string' && entry.summaryMode.startsWith('llm:')) {
    const fromMode = entry.summaryMode.slice(4).trim();
    if (fromMode) return fromMode;
  }
  return steps?.[0]?.model || metrics?.lastModel || '';
}

function resolvePreTriggerSteps(metrics, beforeStepIndex = Infinity) {
  const steps = metrics?.plannerSteps;
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const checkpoints = Array.isArray(metrics?.checkpoints) ? metrics.checkpoints : [];
  let lowerBound = -Infinity;
  for (const cp of checkpoints) {
    const idx = Number(cp?.stepIndex);
    if (Number.isFinite(idx) && idx < beforeStepIndex && idx > lowerBound) {
      lowerBound = idx;
    }
  }
  return steps.filter((s) => {
    const idx = Number(s?.stepIndex);
    if (!Number.isFinite(idx)) return lowerBound === -Infinity && beforeStepIndex === Infinity;
    return idx > lowerBound && idx < beforeStepIndex;
  });
}

function resolveEntryCompactionCost(
  entry,
  metrics,
  cacheReadWeight = DEFAULT_CACHE_READ_WEIGHT,
  outputWeight = DEFAULT_OUTPUT_WEIGHT,
) {
  if (entry?.mode === 'in_place' && Array.isArray(metrics?.checkpoints) && Number.isFinite(Number(entry.afterStepIndex))) {
    const cp = metrics.checkpoints.find((c) => Number(c?.stepIndex) === Number(entry.afterStepIndex));
    if (cp) {
      return (Number(cp.inputTokens) || 0)
        + cacheReadWeight * (Number(cp.cacheReadTokens) || 0)
        + outputWeight * (Number(cp.outputTokens) || 0);
    }
  }
  return Number(entry?.compactionCostTokens) > 0 ? Number(entry.compactionCostTokens) : 0;
}

function isMidStepCacheMiss(steps, index) {
  if (index <= 0) return false;
  const s = steps[index];
  const inputTokens = Number(s?.inputTokens) || 0;
  const cacheReadTokens = Number(s?.cacheReadTokens) || 0;
  if (cacheReadTokens !== 0 || inputTokens < 20000) return false;
  const prev = steps[index - 1];
  const prevContext = (Number(prev?.inputTokens) || 0) + (Number(prev?.cacheReadTokens) || 0);
  const prevModel = typeof prev?.model === 'string' ? prev.model.trim() : '';
  const curModel = typeof s?.model === 'string' ? s.model.trim() : '';
  return inputTokens >= prevContext * 0.5 || Boolean(prevModel && curModel && prevModel !== curModel);
}

function summarizeSteps(steps, modelWeights = null) {
  let actualSteps = 0;
  let outputCost = 0;
  let midCacheMissCount = 0;
  let prefixWeightSum = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const inputTokens = Number(s.inputTokens) || 0;
    const cacheReadTokens = Number(s.cacheReadTokens) || 0;
    const outputTokens = Number(s.outputTokens) || 0;
    const stepWeight = resolveCacheReadWeight(s.model, modelWeights);
    const stepOutputWeight = resolveOutputWeight(s.model, modelWeights);
    const unitWeight = resolveModelUnitWeight(s.model, modelWeights);
    actualSteps += unitWeight * (inputTokens + stepWeight * cacheReadTokens);
    outputCost += unitWeight * (stepOutputWeight * outputTokens);
    if (i > 0) {
      const isMidMiss = isMidStepCacheMiss(steps, i);
      if (isMidMiss) midCacheMissCount += 1;
      prefixWeightSum += unitWeight * (isMidMiss ? 1 : stepWeight);
    }
  }
  const first = steps[0];
  const firstInput = Number(first?.inputTokens) || 0;
  const firstCache = Number(first?.cacheReadTokens) || 0;
  const firstWeight = resolveCacheReadWeight(first?.model, modelWeights);
  const firstOutputWeight = resolveOutputWeight(first?.model, modelWeights);
  const firstUnitWeight = resolveModelUnitWeight(first?.model, modelWeights);
  return {
    stepCount: steps.length,
    actualSteps,
    outputCost,
    firstActual: firstUnitWeight * (firstInput + firstWeight * firstCache),
    firstWeight,
    firstOutputWeight,
    firstUnitWeight,
    seedContext: firstInput + firstCache,
    midCacheMissCount,
    prefixWeightSum,
  };
}

function replayNative512kSteps(steps, startCtx, isColdEntry, modelWeights = null, untrackedCps = []) {
  let vCtx = Math.max(0, Number(startCtx) || 0);
  let baselineInput = 0;
  let prevStepCtx = 0;
  let simCompacts = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const inputTokens = Number(s?.inputTokens) || 0;
    const cacheReadTokens = Number(s?.cacheReadTokens) || 0;
    const stepCtx = inputTokens + cacheReadTokens;
    const stepWeight = resolveCacheReadWeight(s?.model, modelWeights);
    const stepOutputWeight = resolveOutputWeight(s?.model, modelWeights);
    const unitWeight = resolveModelUnitWeight(s?.model, modelWeights);

    let crossedCps = [];
    if (i > 0 && Array.isArray(untrackedCps) && untrackedCps.length > 0) {
      const prevIdx = Number(steps[i - 1]?.stepIndex);
      const curIdx = Number(s?.stepIndex);
      if (Number.isFinite(prevIdx) && Number.isFinite(curIdx)) {
        crossedCps = untrackedCps.filter((cp) => {
          const idx = Number(cp?.stepIndex);
          return Number.isFinite(idx) && idx > prevIdx && idx < curIdx;
        });
      }
    }

    let isCold = false;
    if (i === 0) {
      isCold = Boolean(isColdEntry);
    } else if (crossedCps.length > 0) {
      const prev = steps[i - 1];
      const prevModel = typeof prev?.model === 'string' ? prev.model.trim() : '';
      const curModel = typeof s?.model === 'string' ? s.model.trim() : '';
      const modelChanged = Boolean(prevModel && curModel && prevModel !== curModel);
      const cpWasCold = crossedCps.some((cp) => (Number(cp?.cacheReadTokens) || 0) === 0 && (Number(cp?.inputTokens) || 0) >= 20000);
      const gapMs = (Number(s?.timestampMs) || 0) > 0 && (Number(prev?.timestampMs) || 0) > 0
        ? (Number(s.timestampMs) - Number(prev.timestampMs))
        : 0;
      isCold = modelChanged || cpWasCold || gapMs >= 45 * 60000;
    } else {
      isCold = isMidStepCacheMiss(steps, i);
    }

    const delta = i === 0 || crossedCps.length > 0 ? 0 : Math.max(0, stepCtx - prevStepCtx);
    prevStepCtx = stepCtx;

    if (vCtx + delta >= NATIVE_AUTO_COMPACT_LIMIT) {
      const cpCost = isCold
        ? (vCtx + NATIVE_COMPACT_OVERHEAD_TOKENS + stepOutputWeight * NATIVE_COMPACT_OUTPUT_COLD)
        : (NATIVE_COMPACT_OVERHEAD_TOKENS + stepWeight * vCtx + stepOutputWeight * NATIVE_COMPACT_OUTPUT_HOT);
      vCtx = NATIVE_POST_COMPACT_TOKENS + Math.min(delta, NATIVE_AUTO_COMPACT_LIMIT - NATIVE_POST_COMPACT_TOKENS);
      baselineInput += unitWeight * (cpCost + vCtx);
      simCompacts += 1;
      continue;
    }

    vCtx += delta;
    if (isCold) {
      baselineInput += unitWeight * vCtx;
    } else if (i === 0 || crossedCps.length > 0) {
      baselineInput += unitWeight * (stepWeight * vCtx);
    } else {
      const newInput = Math.min(vCtx, Math.max(delta, inputTokens));
      baselineInput += unitWeight * (newInput + stepWeight * (vCtx - newInput));
    }
  }
  return { baselineInput, endCtx: vCtx, simCompacts };
}

function resolveConversationLineage(conversationId, state, ledger) {
  const lineage = new Map([[conversationId, Infinity]]);
  const queue = [conversationId];
  while (queue.length > 0) {
    const cur = queue.shift();
    const curCutoff = lineage.get(cur);
    const parents = [];
    const chainParent = state?.chains?.[cur]?.parentId;
    if (typeof chainParent === 'string' && chainParent && chainParent !== cur) {
      const targetTs = Number(state?.handoffTargets?.[cur]?.createdAt);
      parents.push({
        id: chainParent,
        cutoff: Number.isFinite(targetTs) && targetTs > 0 ? targetTs : Infinity,
      });
    }
    const targetParent = state?.handoffTargets?.[cur]?.fromConversationId;
    if (typeof targetParent === 'string' && targetParent && targetParent !== cur) {
      const targetTs = Number(state?.handoffTargets?.[cur]?.createdAt);
      parents.push({
        id: targetParent,
        cutoff: Number.isFinite(targetTs) && targetTs > 0 ? targetTs : Infinity,
      });
    }
    for (const entry of ledger.entries) {
      if (entry?.newConversationId === cur && entry.oldConversationId && entry.oldConversationId !== cur) {
        const entryTs = Number(entry.createdAt);
        parents.push({
          id: entry.oldConversationId,
          cutoff: Number.isFinite(entryTs) && entryTs > 0 ? entryTs : Infinity,
        });
      }
    }
    for (const { id, cutoff } of parents) {
      const nextCutoff = Math.min(curCutoff, cutoff);
      const prev = lineage.get(id);
      if (prev === undefined || nextCutoff > prev) {
        lineage.set(id, nextCutoff);
        queue.push(id);
      }
    }
  }
  return lineage;
}

function resolveBackupTranscriptPath(pluginDataDir, chainId, conversationId) {
  if (!pluginDataDir || !chainId || !conversationId) return null;
  const assetsDir = resolveChainAssetsDir(pluginDataDir, chainId, conversationId);
  if (!assetsDir) return null;
  const logsDir = join(assetsDir, 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const candidate = join(logsDir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function freezeConversationLedgerMetrics(pluginDataDir, conversationId, metrics) {
  if (!conversationId || !metrics || !Array.isArray(metrics.plannerSteps) || metrics.plannerSteps.length === 0) {
    return false;
  }
  const ledger = loadLedger(pluginDataDir);
  let changed = false;
  for (let i = 0; i < ledger.entries.length; i += 1) {
    const entry = ledger.entries[i];
    if (entry?.newConversationId !== conversationId) continue;
    const steps = sliceEntrySteps(ledger.entries, i, metrics);
    if (steps.length === 0) continue;
    const stats = summarizeSteps(steps);
    entry.frozenActual = stats.actualSteps;
    entry.frozenOutputCost = stats.outputCost;
    entry.frozenStepCount = stats.stepCount;
    entry.frozenFirstActual = stats.firstActual;
    entry.frozenFirstWeight = stats.firstWeight;
    entry.frozenFirstOutputWeight = stats.firstOutputWeight;
    entry.frozenSeedContext = stats.seedContext;
    entry.frozenMidCacheMissCount = stats.midCacheMissCount;
    entry.frozenPrefixWeightSum = stats.prefixWeightSum;
    const compModel = resolveCompactionModel(entry, metrics, steps);
    const compWeight = resolveCacheReadWeight(compModel);
    const compOutputWeight = resolveOutputWeight(compModel);
    const compCost = resolveEntryCompactionCost(entry, metrics, compWeight, compOutputWeight);
    if (compCost > 0) {
      entry.compactionCostTokens = Math.round(compCost);
    }
    const untrackedCps = sliceEntryUntrackedCheckpoints(ledger.entries, i, metrics);
    const untrackedCost = computeUntrackedCheckpointsCost(untrackedCps, metrics?.plannerSteps, null, steps[0]?.model || metrics?.lastModel || '');
    if (untrackedCost > 0) {
      entry.frozenUntrackedCpCost = Math.round(untrackedCost);
    }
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
    pendingCompactNotice: safe.pendingCompactNotice && typeof safe.pendingCompactNotice === 'object' ? safe.pendingCompactNotice : {},
    historyNavInjected: safe.historyNavInjected && typeof safe.historyNavInjected === 'object' ? safe.historyNavInjected : {},
    detectedLocale: typeof safe.detectedLocale === 'string' ? safe.detectedLocale : '',
    account: safe.account && typeof safe.account === 'object' ? safe.account : null,
    accountTurns: safe.accountTurns && typeof safe.accountTurns === 'object' ? safe.accountTurns : {},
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

export function clearPendingCleanup(
  pluginDataDir,
  newConversationId,
  { oldConversationId = '', action = '', chainId = '', mentionsHidden = false, chapterRenamed = false, nowMs = Date.now() } = {},
) {
  const state = loadState(pluginDataDir);
  if (newConversationId && Object.prototype.hasOwnProperty.call(state.pendingCleanup, newConversationId)) {
    delete state.pendingCleanup[newConversationId];
  }
  if (oldConversationId && action) {
    state.cleanedUp[oldConversationId] = {
      action,
      chainId,
      cleanedAt: nowMs,
      ...(action === 'archive' && mentionsHidden ? { mentionsHidden: true } : {}),
      ...(action === 'archive' && chapterRenamed ? { chapterRenamed: true } : {}),
    };
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function markArchivedMentionsHidden(pluginDataDir, conversationIds = []) {
  if (!Array.isArray(conversationIds) || conversationIds.length === 0) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  let dirty = false;
  for (const id of conversationIds) {
    if (!id) continue;
    if (state.cleanedUp[id] && state.cleanedUp[id].mentionsHidden !== true) {
      state.cleanedUp[id] = { ...state.cleanedUp[id], mentionsHidden: true };
      dirty = true;
    }
    if (state.handedOff[id] && state.handedOff[id].mentionsHidden !== true) {
      state.handedOff[id] = { ...state.handedOff[id], mentionsHidden: true };
      dirty = true;
    }
  }
  if (dirty) {
    writeJsonAtomic(statePath(pluginDataDir), state);
  }
  return state;
}

export function markArchivedChapterRenamed(pluginDataDir, conversationIds = []) {
  if (!Array.isArray(conversationIds) || conversationIds.length === 0) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  let dirty = false;
  for (const id of conversationIds) {
    if (!id) continue;
    if (state.cleanedUp[id] && state.cleanedUp[id].chapterRenamed !== true) {
      state.cleanedUp[id] = { ...state.cleanedUp[id], chapterRenamed: true };
      dirty = true;
    }
  }
  if (dirty) {
    writeJsonAtomic(statePath(pluginDataDir), state);
  }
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

export function markPendingCompactNotice(pluginDataDir, conversationId, {
  triggerType = 'hot',
  contextTokens = 0,
  idleMinutes = 0,
  nowMs = Date.now(),
} = {}) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  state.pendingCompactNotice[conversationId] = {
    triggerType: triggerType === 'cold' ? 'cold' : 'hot',
    contextTokens: Math.max(0, Math.round(Number(contextTokens) || 0)),
    idleMinutes: Math.max(0, Math.round(Number(idleMinutes) || 0)),
    completedAt: nowMs,
  };
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  for (const [id, item] of Object.entries(state.pendingCompactNotice)) {
    if (Number(item?.completedAt || 0) < cutoff) delete state.pendingCompactNotice[id];
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function clearPendingCompactNotice(pluginDataDir, conversationId) {
  if (!conversationId) return loadState(pluginDataDir);
  const state = loadState(pluginDataDir);
  if (Object.prototype.hasOwnProperty.call(state.pendingCompactNotice, conversationId)) {
    delete state.pendingCompactNotice[conversationId];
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

function newestAccountTurn(turns) {
  if (!turns || typeof turns !== 'object') return 0;
  return Object.values(turns).reduce((max, v) => Math.max(max, Number(v) || 0), 0);
}

export function saveAccountIdentity(pluginDataDir, { email, sessionGeneration = '', lsFingerprint = '', nowMs = Date.now() } = {}) {
  const state = loadState(pluginDataDir);
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalized) return state;
  const generation = String(sessionGeneration ?? '');
  const fingerprint = typeof lsFingerprint === 'string' ? lsFingerprint.trim() : '';
  if (
    state.account?.email === normalized
    && String(state.account?.sessionGeneration ?? '') === generation
    && String(state.account?.lsFingerprint ?? '') === fingerprint
  ) {
    return state;
  }
  const next = { email: normalized, sessionGeneration: generation, resolvedAt: nowMs };
  if (fingerprint) next.lsFingerprint = fingerprint;
  state.account = next;
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function recordAccountTurn(pluginDataDir, { conversationId, accountKey, timestampMs = 0 } = {}) {
  const state = loadState(pluginDataDir);
  const key = typeof accountKey === 'string' ? accountKey.trim().toLowerCase() : '';
  const ts = Number(timestampMs);
  if (!conversationId || !key || !Number.isFinite(ts) || ts <= 0) return state;
  const existing = state.accountTurns[conversationId];
  const turns = existing && typeof existing === 'object' ? existing : {};
  if (ts <= newestAccountTurn(turns)) return state;
  turns[key] = ts;
  state.accountTurns[conversationId] = turns;
  const convIds = Object.keys(state.accountTurns);
  if (convIds.length > 500) {
    convIds.sort((a, b) => newestAccountTurn(state.accountTurns[a]) - newestAccountTurn(state.accountTurns[b]));
    for (const id of convIds.slice(0, convIds.length - 500)) {
      delete state.accountTurns[id];
    }
  }
  writeJsonAtomic(statePath(pluginDataDir), state);
  return state;
}

export function computeSavingsSummary({
  pluginDataDir,
  conversationId = '',
  env = process.env,
  readMetricsFn = null,
  modelWeights = null,
} = {}) {
  const ledger = loadLedger(pluginDataDir);
  const resolvedWeights = modelWeights || deriveModelWeights(pluginDataDir);
  const filterConvId = typeof conversationId === 'string' ? conversationId.trim() : '';
  const state = loadState(pluginDataDir);
  const lineage = filterConvId ? resolveConversationLineage(filterConvId, state, ledger) : null;
  const fallbackChainId = filterConvId
    ? (state.chains?.[filterConvId]?.chainId || state.handoffTargets?.[filterConvId]?.chainId || '')
    : '';
  let totalActual = 0;
  let totalBaseline = 0;
  let countedHandoffs = 0;
  const vCtxByConv = new Map();
  const seenNewConvs = new Set();
  const countedPreTriggerConvs = new Set();
  let earliestLedgerMs = Infinity;
  for (const e of ledger.entries) {
    const ts = Number(e?.createdAt);
    if (Number.isFinite(ts) && ts > 0 && ts < earliestLedgerMs) earliestLedgerMs = ts;
  }

  const metricsCache = new Map();
  const getMetrics = (convId, entryChainId = '') => {
    if (metricsCache.has(convId)) return metricsCache.get(convId);
    let m = null;
    if (typeof readMetricsFn === 'function') {
      m = readMetricsFn(convId);
    } else {
      const livePath = resolveSafeTranscriptPath({ conversationId: convId, env });
      const resolvedChainId = entryChainId
        || state.chains?.[convId]?.chainId
        || state.handoffTargets?.[convId]?.chainId
        || fallbackChainId;
      const txPath = livePath || resolveBackupTranscriptPath(pluginDataDir, resolvedChainId, convId);
      m = txPath ? analyzeTranscript(txPath) : null;
    }
    metricsCache.set(convId, m);
    return m;
  };

  for (let i = 0; i < ledger.entries.length; i += 1) {
    const entry = ledger.entries[i];
    if (!entry?.newConversationId) continue;
    const isHandoffChild = entry.mode !== 'in_place' && entry.oldConversationId !== entry.newConversationId;
    const rootPreCandidate = entry.mode === 'in_place'
      ? (!seenNewConvs.has(entry.newConversationId) ? entry.newConversationId : '')
      : (entry.oldConversationId && !seenNewConvs.has(entry.oldConversationId) ? entry.oldConversationId : '');
    if (isHandoffChild) {
      seenNewConvs.add(entry.newConversationId);
    } else if (entry.mode === 'in_place') {
      seenNewConvs.add(entry.newConversationId);
    }
    if (lineage) {
      if (!lineage.has(entry.newConversationId)) continue;
      const cutoff = lineage.get(entry.newConversationId);
      if (Number.isFinite(cutoff) && Number(entry.createdAt) > cutoff) continue;
    }
    const baseCtx = Number(entry.oldContextTokens) || 0;
    if (baseCtx <= 0) continue;

    const metrics = getMetrics(entry.newConversationId, entry.chainId || '');
    const steps = sliceEntrySteps(ledger.entries, i, metrics);
    const untrackedCps = sliceEntryUntrackedCheckpoints(ledger.entries, i, metrics);

    let actualSteps = 0;
    let outputCost = 0;
    let untrackedCpCost = 0;
    let n = 0;
    let firstActual = null;
    let firstWeight = DEFAULT_CACHE_READ_WEIGHT;
    let firstOutputWeight = DEFAULT_OUTPUT_WEIGHT;
    let seedContext = null;
    let midCacheMissCount = 0;
    let prefixWeightSum = null;

    const prevKey = entry.oldConversationId || entry.newConversationId;
    const startCtx = vCtxByConv.has(prevKey) ? vCtxByConv.get(prevKey) : baseCtx;
    let baselineInput = 0;

    if (steps.length > 0) {
      const stats = summarizeSteps(steps, resolvedWeights);
      actualSteps = stats.actualSteps;
      outputCost = stats.outputCost;
      untrackedCpCost = computeUntrackedCheckpointsCost(
        untrackedCps,
        metrics?.plannerSteps,
        resolvedWeights,
        steps[0]?.model || metrics?.lastModel || '',
      );
      n = stats.stepCount;
      firstActual = stats.firstActual;
      firstWeight = stats.firstWeight;
      firstOutputWeight = stats.firstOutputWeight;
      seedContext = stats.seedContext;
      midCacheMissCount = stats.midCacheMissCount;
      prefixWeightSum = stats.prefixWeightSum;
      const replay = replayNative512kSteps(steps, startCtx, entry.triggerType === 'cold', resolvedWeights, untrackedCps);
      baselineInput = replay.baselineInput;
      vCtxByConv.set(entry.newConversationId, replay.endCtx);
    } else if (Number(entry.frozenStepCount) > 0 && Number.isFinite(Number(entry.frozenActual))) {
      actualSteps = Number(entry.frozenActual);
      if (Number.isFinite(Number(entry.frozenOutputCost)) && Number(entry.frozenOutputCost) > 0) {
        outputCost = Number(entry.frozenOutputCost);
      }
      if (Number.isFinite(Number(entry.frozenUntrackedCpCost)) && Number(entry.frozenUntrackedCpCost) > 0) {
        untrackedCpCost = Number(entry.frozenUntrackedCpCost);
      }
      n = Number(entry.frozenStepCount);
      if (Number.isFinite(Number(entry.frozenFirstWeight)) && Number(entry.frozenFirstWeight) > 0) {
        firstWeight = Number(entry.frozenFirstWeight);
      }
      if (Number.isFinite(Number(entry.frozenFirstOutputWeight)) && Number(entry.frozenFirstOutputWeight) > 0) {
        firstOutputWeight = Number(entry.frozenFirstOutputWeight);
      }
      if (Number.isFinite(Number(entry.frozenFirstActual)) && Number.isFinite(Number(entry.frozenSeedContext))) {
        firstActual = Number(entry.frozenFirstActual);
        seedContext = Number(entry.frozenSeedContext);
      }
      if (Number(entry.frozenMidCacheMissCount) > 0) {
        midCacheMissCount = Number(entry.frozenMidCacheMissCount);
      }
      if (Number.isFinite(Number(entry.frozenPrefixWeightSum)) && Number(entry.frozenPrefixWeightSum) >= 0) {
        prefixWeightSum = Number(entry.frozenPrefixWeightSum);
      }
      const firstBase = entry.triggerType === 'cold' ? startCtx : firstWeight * startCtx;
      if (firstActual !== null && seedContext !== null) {
        const repeatSteps = Math.max(0, n - 1);
        const avoidedPrefix = Math.max(0, startCtx - seedContext);
        const effectivePrefixWeight = prefixWeightSum !== null
          ? prefixWeightSum
          : (repeatSteps - Math.min(repeatSteps, midCacheMissCount)) * firstWeight + Math.min(repeatSteps, midCacheMissCount);
        const prefixBase = effectivePrefixWeight * avoidedPrefix;
        baselineInput = firstBase + (actualSteps - firstActual) + prefixBase;
      } else {
        baselineInput = entry.triggerType === 'cold'
          ? startCtx + Math.max(0, n - 1) * firstWeight * startCtx
          : n * firstWeight * startCtx;
      }
      vCtxByConv.set(entry.newConversationId, startCtx);
    } else {
      continue;
    }

    const compModel = resolveCompactionModel(entry, metrics, steps);
    const compWeight = resolveCacheReadWeight(compModel, resolvedWeights);
    const compOutputWeight = resolveOutputWeight(compModel, resolvedWeights);
    const compUnitWeight = resolveModelUnitWeight(compModel, resolvedWeights);
    const compactionCost = compUnitWeight * resolveEntryCompactionCost(entry, metrics, compWeight, compOutputWeight);
    const actual = actualSteps + outputCost + compactionCost + untrackedCpCost;
    const baseline = baselineInput + outputCost;

    if (baseline <= 0) continue;

    if (rootPreCandidate && !countedPreTriggerConvs.has(rootPreCandidate)) {
      const rootMetrics = rootPreCandidate === entry.newConversationId
        ? metrics
        : getMetrics(rootPreCandidate, entry.chainId || rootPreCandidate);
      const beforeIdx = entry.mode === 'in_place' && Number.isFinite(Number(entry.afterStepIndex))
        ? Number(entry.afterStepIndex)
        : Infinity;
      const preSteps = resolvePreTriggerSteps(rootMetrics, beforeIdx);
      if (preSteps.length > 0) {
        const lastPreTs = Number(preSteps[preSteps.length - 1]?.timestampMs) || 0;
        const isActiveEra = lastPreTs === 0
          || !Number.isFinite(earliestLedgerMs)
          || lastPreTs >= earliestLedgerMs - 6 * 3600000;
        if (isActiveEra) {
          const preStats = summarizeSteps(preSteps, resolvedWeights);
          const preCost = preStats.actualSteps + preStats.outputCost;
          if (preCost > 0) {
            totalActual += preCost;
            totalBaseline += preCost;
          }
        }
      }
      countedPreTriggerConvs.add(rootPreCandidate);
    }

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
      quotaMultiplier: 1,
      totalActual: 0,
      totalBaseline: 0,
    };
  }

  const savedTokens = totalBaseline - totalActual;
  const savedPct = (savedTokens / totalBaseline) * 100;
  const quotaMultiplier = totalActual > 0 ? Number((totalBaseline / totalActual).toFixed(2)) : 1;
  return {
    hasData: true,
    countedHandoffs,
    savedTokens,
    savedPct,
    quotaMultiplier,
    totalActual,
    totalBaseline,
  };
}
