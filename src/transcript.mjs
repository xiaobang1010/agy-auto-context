import { existsSync, readFileSync } from 'node:fs';

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const UPLOADED_HINT_RE = /The user has uploaded \d+ (?:image|file|attachment)/i;

export function parseTranscriptEntries(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  if (!raw) return [];
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') entries.push(obj);
    } catch {}
  }
  return entries;
}

export function extractUserText(rawContent) {
  if (typeof rawContent !== 'string') return '';
  const m = USER_REQUEST_RE.exec(rawContent);
  if (m) return m[1].trim();
  return rawContent.trim();
}

export function extractEntryMediaPaths(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const paths = [];
  if (Array.isArray(entry.media)) {
    for (const m of entry.media) {
      const uri = typeof m?.uri === 'string' ? m.uri.trim() : '';
      if (uri) paths.push(uri.replace(/^file:\/{2,3}/i, ''));
    }
  }
  if (Array.isArray(entry.attachments)) {
    for (const a of entry.attachments) {
      const uri = typeof a?.uri === 'string' ? a.uri.trim() : (typeof a?.path === 'string' ? a.path.trim() : '');
      if (uri) paths.push(uri.replace(/^file:\/{2,3}/i, ''));
    }
  }
  return [...new Set(paths)];
}

export function hasAttachmentInEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.media) && entry.media.length > 0) return true;
  if (Array.isArray(entry.attachments) && entry.attachments.length > 0) return true;
  if (typeof entry.content === 'string' && UPLOADED_HINT_RE.test(entry.content)) return true;
  return false;
}

function parseTimestampMs(entry) {
  const candidates = [entry?.completed_at, entry?.updated_at, entry?.created_at, entry?.timestamp];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim()) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function toNonNegNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function analyzeEntries(entries, { nowMs = Date.now() } = {}) {
  const plannerSteps = [];
  const checkpoints = [];
  const usageByModel = {};
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let firstUsageTimestampMs = 0;
  let lastPlannerModel = '';
  let latestUserEntry = null;
  let latestUserEntryIdx = -1;
  let checkpointCount = 0;
  let lastCheckpointStepIndex = -1;
  let lastCheckpointTimestampMs = 0;
  let lastCheckpointEntryIdx = -1;
  let lastPlannerEntryIdx = -1;

  const addUsage = (model, inputTokens, cacheReadTokens, outputTokens, tsMs) => {
    const key = typeof model === 'string' ? model.trim().toLowerCase() : '';
    if (!usageByModel[key]) {
      usageByModel[key] = { input: 0, cacheRead: 0, output: 0, steps: 0 };
    }
    usageByModel[key].input += inputTokens;
    usageByModel[key].cacheRead += cacheReadTokens;
    usageByModel[key].output += outputTokens;
    usageByModel[key].steps += 1;
    if (tsMs > 0 && (firstUsageTimestampMs === 0 || tsMs < firstUsageTimestampMs)) {
      firstUsageTimestampMs = tsMs;
    }
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'USER_INPUT') {
      latestUserEntry = entry;
      latestUserEntryIdx = i;
      continue;
    }
    if (entry.type === 'CHECKPOINT' && entry.status === 'DONE') {
      checkpointCount += 1;
      const cpStepIndex = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;
      const cpTs = parseTimestampMs(entry);
      lastCheckpointStepIndex = cpStepIndex;
      lastCheckpointTimestampMs = cpTs || lastCheckpointTimestampMs;
      lastCheckpointEntryIdx = i;
      const cpInput = toNonNegNumber(entry.input_tokens);
      const cpCacheRead = toNonNegNumber(entry.cache_read_tokens);
      const cpOutput = toNonNegNumber(entry.output_tokens);
      const cpModel = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : lastPlannerModel;
      checkpoints.push({
        stepIndex: cpStepIndex,
        timestampMs: cpTs,
        model: cpModel,
        inputTokens: cpInput,
        cacheReadTokens: cpCacheRead,
        outputTokens: cpOutput,
      });
      if ((cpInput + cpCacheRead + cpOutput) > 0) {
        addUsage(cpModel, cpInput, cpCacheRead, cpOutput, cpTs);
      }
      continue;
    }
    const isPlanner = entry.type === 'PLANNER_RESPONSE' || (entry.source === 'MODEL' && (
      Object.prototype.hasOwnProperty.call(entry, 'input_tokens') ||
      Object.prototype.hasOwnProperty.call(entry, 'cache_read_tokens')
    ));
    if (!isPlanner) continue;

    const inputTokens = toNonNegNumber(entry.input_tokens);
    const cacheReadTokens = toNonNegNumber(entry.cache_read_tokens);
    const outputTokens = toNonNegNumber(entry.output_tokens);
    const contextTokens = inputTokens + cacheReadTokens;
    if (contextTokens <= 0) continue;

    const stepTs = parseTimestampMs(entry);
    const stepModel = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (stepModel) lastPlannerModel = stepModel;
    totalInputTokens += inputTokens;
    totalCacheReadTokens += cacheReadTokens;
    totalOutputTokens += outputTokens;
    addUsage(stepModel, inputTokens, cacheReadTokens, outputTokens, stepTs);
    lastPlannerEntryIdx = i;
    plannerSteps.push({
      stepIndex: Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : plannerSteps.length,
      timestampMs: stepTs,
      model: stepModel,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      contextTokens,
      hasToolCalls: Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0,
    });
  }

  let hasRunningSteps = false;
  for (let i = Math.max(0, latestUserEntryIdx + 1); i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry && typeof entry === 'object' && entry.status === 'RUNNING') {
      hasRunningSteps = true;
      break;
    }
  }

  const latestPlanner = plannerSteps.length > 0 ? plannerSteps[plannerSteps.length - 1] : null;
  const prevPlanner = plannerSteps.length > 1 ? plannerSteps[plannerSteps.length - 2] : null;
  const hasFreshCheckpoint = lastCheckpointEntryIdx > lastPlannerEntryIdx;
  const latestCacheReset = Boolean(
    !hasFreshCheckpoint
    && latestPlanner
    && prevPlanner
    && latestPlanner.cacheReadTokens === 0
    && latestPlanner.inputTokens >= 20000
    && prevPlanner.contextTokens > 0
    && !(lastCheckpointStepIndex > prevPlanner.stepIndex && lastCheckpointStepIndex < latestPlanner.stepIndex),
  );
  const totalAllInput = totalInputTokens + totalCacheReadTokens;
  const cacheHitRate = totalAllInput > 0 ? totalCacheReadTokens / totalAllInput : null;
  const latestCacheHitRate = !hasFreshCheckpoint && latestPlanner && latestPlanner.contextTokens > 0
    ? latestPlanner.cacheReadTokens / latestPlanner.contextTokens
    : null;
  const lastAssistantTimestampMs = Math.max(
    latestPlanner?.timestampMs || 0,
    hasFreshCheckpoint ? lastCheckpointTimestampMs : 0,
  );
  const idleMinutes = lastAssistantTimestampMs > 0
    ? Math.max(0, (nowMs - lastAssistantTimestampMs) / 60000)
    : 0;

  return {
    plannerSteps,
    plannerStepCount: plannerSteps.length,
    contextTokens: hasFreshCheckpoint ? 0 : (latestPlanner?.contextTokens || 0),
    latestPlannerStepIndex: latestPlanner ? latestPlanner.stepIndex : -1,
    latestPlannerHasToolCalls: Boolean(latestPlanner?.hasToolCalls),
    hasRunningSteps,
    checkpoints,
    checkpointCount,
    lastCheckpointStepIndex,
    lastCheckpointTimestampMs,
    hasFreshCheckpoint,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    usageByModel,
    firstUsageTimestampMs,
    cacheHitRate,
    latestCacheHitRate,
    latestCacheReset,
    lastAssistantTimestampMs,
    lastModel: latestPlanner?.model || '',
    idleMinutes,
    latestUserInput: latestUserEntry ? {
      text: extractUserText(latestUserEntry.content),
      hasAttachment: hasAttachmentInEntry(latestUserEntry),
      mediaPaths: extractEntryMediaPaths(latestUserEntry),
      timestampMs: parseTimestampMs(latestUserEntry),
    } : null,
  };
}

export function analyzeTranscript(filePath, options = {}) {
  return analyzeEntries(parseTranscriptEntries(filePath), options);
}

export function resolveEffectiveModel({ stdinModelName = '', lastTranscriptModel = '' } = {}) {
  const fromStdin = typeof stdinModelName === 'string' ? stdinModelName.trim() : '';
  if (fromStdin && fromStdin.toLowerCase() !== 'auto') return fromStdin;
  const fromTranscript = typeof lastTranscriptModel === 'string' ? lastTranscriptModel.trim() : '';
  if (fromTranscript && fromTranscript.toLowerCase() !== 'auto') return fromTranscript;
  return '';
}
