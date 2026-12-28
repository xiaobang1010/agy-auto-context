import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';

const MAX_QUOTA_SAMPLES = 1000;
const MAX_CONV_CURSORS = 200;
const MIN_FRACTION_DROP = 1e-6;
const QUOTA_PROBE_TIMEOUT_MS = 1500;
const CLAUDE_OR_GPT_RE = /\b(?:claude|opus|sonnet|haiku|gpt|openai|anthropic|o[1-9]\b)/i;

export function quotaSamplesPath(pluginDataDir) {
  return join(pluginDataDir, 'quota-samples.json');
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function toNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function emptyPending() {
  return { input: 0, cacheRead: 0, output: 0, steps: 0, startedAt: 0 };
}

export function loadQuotaStore(pluginDataDir) {
  const raw = readJsonSafe(quotaSamplesPath(pluginDataDir), null);
  const safe = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    buckets: safe.buckets && typeof safe.buckets === 'object' && !Array.isArray(safe.buckets) ? safe.buckets : {},
    convCursors: safe.convCursors && typeof safe.convCursors === 'object' && !Array.isArray(safe.convCursors) ? safe.convCursors : {},
    samples: Array.isArray(safe.samples) ? safe.samples : [],
  };
}

export function matchQuotaGroupForModel(groups, model = '') {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const target = CLAUDE_OR_GPT_RE.test(String(model || '')) ? /claude|gpt/i : /gemini/i;
  for (const g of groups) {
    const label = `${g?.displayName || ''} ${g?.description || ''}`;
    if (target.test(label) && Array.isArray(g?.buckets) && g.buckets.length > 0) {
      return g;
    }
  }
  if (!CLAUDE_OR_GPT_RE.test(String(model || ''))) {
    return groups.find((g) => Array.isArray(g?.buckets) && g.buckets.length > 0) || null;
  }
  return null;
}

function normalizeBucket(bucket, groupName) {
  const bucketId = typeof bucket?.bucketId === 'string' ? bucket.bucketId.trim() : '';
  const remainingFraction = Number(bucket?.remainingFraction);
  if (!bucketId || !Number.isFinite(remainingFraction)) return null;
  return {
    bucketId,
    window: typeof bucket?.window === 'string' ? bucket.window.trim() : '',
    groupName: typeof groupName === 'string' ? groupName.trim() : '',
    remainingFraction: Math.min(1, Math.max(0, remainingFraction)),
    resetTime: typeof bucket?.resetTime === 'string' ? bucket.resetTime.trim() : '',
  };
}

export function recordQuotaSample({
  pluginDataDir,
  accountKey = '',
  quotaSummary = null,
  conversationId = '',
  model = '',
  totals = null,
  nowMs = Date.now(),
} = {}) {
  const email = normalizeEmail(accountKey);
  if (!pluginDataDir || !email) {
    return { recorded: false, flushedCount: 0 };
  }
  const groups = Array.isArray(quotaSummary?.groups) ? quotaSummary.groups : [];
  if (groups.length === 0) {
    return { recorded: false, flushedCount: 0 };
  }

  const store = loadQuotaStore(pluginDataDir);
  let dirty = false;
  let flushedCount = 0;

  let delta = { input: 0, cacheRead: 0, output: 0, steps: 0 };
  let hasDelta = false;
  const matchedGroup = totals && conversationId ? matchQuotaGroupForModel(groups, model) : null;
  const matchedBucketIds = new Set(
    Array.isArray(matchedGroup?.buckets)
      ? matchedGroup.buckets.map((b) => String(b?.bucketId || '').trim()).filter(Boolean)
      : [],
  );

  if (totals && conversationId) {
    const nextTotals = {
      input: Math.round(toNonNeg(totals.input)),
      cacheRead: Math.round(toNonNeg(totals.cacheRead)),
      output: Math.round(toNonNeg(totals.output)),
      steps: Math.round(toNonNeg(totals.steps)),
    };
    const prev = store.convCursors[conversationId];
    if (prev && typeof prev === 'object') {
      delta = {
        input: Math.max(0, nextTotals.input - toNonNeg(prev.input)),
        cacheRead: Math.max(0, nextTotals.cacheRead - toNonNeg(prev.cacheRead)),
        output: Math.max(0, nextTotals.output - toNonNeg(prev.output)),
        steps: Math.max(0, nextTotals.steps - toNonNeg(prev.steps)),
      };
      hasDelta = (delta.input + delta.cacheRead + delta.output) > 0;
    }
    const cursorChanged = !prev
      || prev.input !== nextTotals.input
      || prev.cacheRead !== nextTotals.cacheRead
      || prev.output !== nextTotals.output
      || prev.steps !== nextTotals.steps
      || prev.accountKey !== email;
    if (cursorChanged) {
      store.convCursors[conversationId] = {
        accountKey: email,
        model: typeof model === 'string' ? model.trim() : '',
        ...nextTotals,
        ts: nowMs,
      };
      dirty = true;
    }
  }

  for (const group of groups) {
    const groupName = typeof group?.displayName === 'string' ? group.displayName.trim() : '';
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const rawBucket of rawBuckets) {
      const b = normalizeBucket(rawBucket, groupName);
      if (!b) continue;

      const key = `${email}::${b.bucketId}`;
      const existing = store.buckets[key];
      const matchesDelta = hasDelta && matchedBucketIds.has(b.bucketId);

      if (!existing || typeof existing !== 'object') {
        store.buckets[key] = {
          accountKey: email,
          bucketId: b.bucketId,
          window: b.window,
          groupName: b.groupName,
          remainingFraction: b.remainingFraction,
          resetTime: b.resetTime,
          updatedAt: nowMs,
          pending: matchesDelta
            ? { ...delta, startedAt: nowMs }
            : emptyPending(),
        };
        dirty = true;
        continue;
      }

      const prevRem = Number(existing.remainingFraction);
      const resetChanged = Boolean(existing.resetTime && b.resetTime && existing.resetTime !== b.resetTime);
      const jumpedUp = Number.isFinite(prevRem) && b.remainingFraction > prevRem + MIN_FRACTION_DROP;
      if (resetChanged || jumpedUp) {
        store.buckets[key] = {
          accountKey: email,
          bucketId: b.bucketId,
          window: b.window,
          groupName: b.groupName,
          remainingFraction: b.remainingFraction,
          resetTime: b.resetTime,
          updatedAt: nowMs,
          pending: matchesDelta
            ? { ...delta, startedAt: nowMs }
            : emptyPending(),
        };
        dirty = true;
        continue;
      }

      const pending = existing.pending && typeof existing.pending === 'object'
        ? {
          input: Math.round(toNonNeg(existing.pending.input)),
          cacheRead: Math.round(toNonNeg(existing.pending.cacheRead)),
          output: Math.round(toNonNeg(existing.pending.output)),
          steps: Math.round(toNonNeg(existing.pending.steps)),
          startedAt: toNonNeg(existing.pending.startedAt),
        }
        : emptyPending();

      if (matchesDelta) {
        pending.input += delta.input;
        pending.cacheRead += delta.cacheRead;
        pending.output += delta.output;
        pending.steps += delta.steps;
        if (!pending.startedAt) pending.startedAt = nowMs;
        dirty = true;
      }

      const drop = Number.isFinite(prevRem) ? prevRem - b.remainingFraction : 0;
      if (drop >= MIN_FRACTION_DROP) {
        const totalPending = pending.input + pending.cacheRead + pending.output;
        if (totalPending > 0) {
          store.samples.push({
            ts: nowMs,
            accountKey: email,
            bucketId: b.bucketId,
            window: b.window,
            groupName: b.groupName,
            model: typeof model === 'string' ? model.trim() : '',
            deltaFraction: Number(drop.toFixed(8)),
            inputTokens: pending.input,
            cacheReadTokens: pending.cacheRead,
            outputTokens: pending.output,
            steps: pending.steps,
            remainingFraction: b.remainingFraction,
            resetTime: b.resetTime,
            conversationId: conversationId || '',
          });
          flushedCount += 1;
        }
        store.buckets[key] = {
          accountKey: email,
          bucketId: b.bucketId,
          window: b.window,
          groupName: b.groupName,
          remainingFraction: b.remainingFraction,
          resetTime: b.resetTime,
          updatedAt: nowMs,
          pending: emptyPending(),
        };
        dirty = true;
      } else {
        const metaChanged = existing.resetTime !== b.resetTime
          || existing.window !== b.window
          || existing.groupName !== b.groupName;
        if (matchesDelta || metaChanged) {
          store.buckets[key] = {
            ...existing,
            window: b.window,
            groupName: b.groupName,
            resetTime: b.resetTime,
            updatedAt: nowMs,
            pending,
          };
          dirty = true;
        }
      }
    }
  }

  if (dirty) {
    if (store.samples.length > MAX_QUOTA_SAMPLES) {
      store.samples = store.samples.slice(-MAX_QUOTA_SAMPLES);
    }
    const cursorIds = Object.keys(store.convCursors);
    if (cursorIds.length > MAX_CONV_CURSORS) {
      cursorIds.sort((a, b) => toNonNeg(store.convCursors[a]?.ts) - toNonNeg(store.convCursors[b]?.ts));
      for (const id of cursorIds.slice(0, cursorIds.length - MAX_CONV_CURSORS)) {
        delete store.convCursors[id];
      }
    }
    writeJsonAtomic(quotaSamplesPath(pluginDataDir), store);
  }

  return { recorded: dirty, flushedCount };
}

export async function sampleQuotaBestEffort({
  pluginDataDir,
  accountKey = '',
  client = null,
  conversationId = '',
  model = '',
  totals = null,
  nowMs = Date.now(),
} = {}) {
  const email = normalizeEmail(accountKey);
  if (!pluginDataDir || !email || typeof client?.retrieveUserQuotaSummary !== 'function') {
    return { recorded: false, flushedCount: 0 };
  }
  try {
    const quotaSummary = await client.retrieveUserQuotaSummary();
    if (!quotaSummary) return { recorded: false, flushedCount: 0 };
    return recordQuotaSample({
      pluginDataDir,
      accountKey: email,
      quotaSummary,
      conversationId,
      model,
      totals,
      nowMs,
    });
  } catch {
    return { recorded: false, flushedCount: 0 };
  }
}

export async function sampleQuotaViaBridge({
  bridge,
  conversationId = '',
  model = '',
  totals = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!bridge?.port || !bridge?.token || typeof fetchImpl !== 'function') {
    return { recorded: false, flushedCount: 0 };
  }
  try {
    const res = await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/quota-sample`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': bridge.token,
      },
      body: JSON.stringify({ conversationId, model, totals }),
      signal: AbortSignal.timeout(QUOTA_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { recorded: false, flushedCount: 0 };
    const data = await res.json().catch(() => null);
    return {
      recorded: Boolean(data?.recorded),
      flushedCount: Number(data?.flushedCount) || 0,
    };
  } catch {
    return { recorded: false, flushedCount: 0 };
  }
}

export function summarizeQuotaSamples({
  pluginDataDir,
  accountKey = '',
  window = '',
  includeSamples = false,
} = {}) {
  const store = loadQuotaStore(pluginDataDir);
  const filterAccount = normalizeEmail(accountKey);
  const filterWindow = typeof window === 'string' ? window.trim().toLowerCase() : '';

  const bucketMap = new Map();
  let lastSampledAt = 0;

  for (const b of Object.values(store.buckets)) {
    if (!b || typeof b !== 'object') continue;
    const bAccount = normalizeEmail(b.accountKey);
    if (filterAccount && bAccount !== filterAccount) continue;
    const bWindow = String(b.window || '').toLowerCase();
    if (filterWindow && bWindow !== filterWindow) continue;
    const mapKey = `${bAccount}::${b.bucketId}`;
    const pending = b.pending && typeof b.pending === 'object' ? b.pending : emptyPending();
    const updatedAt = toNonNeg(b.updatedAt);
    if (updatedAt > lastSampledAt) lastSampledAt = updatedAt;
    bucketMap.set(mapKey, {
      accountKey: bAccount,
      bucketId: b.bucketId || '',
      groupName: b.groupName || '',
      window: b.window || '',
      remainingFraction: Number.isFinite(Number(b.remainingFraction)) ? Number(b.remainingFraction) : null,
      resetTime: b.resetTime || '',
      updatedAt,
      pendingTokens: Math.round(toNonNeg(pending.input) + toNonNeg(pending.cacheRead) + toNonNeg(pending.output)),
      pendingSteps: Math.round(toNonNeg(pending.steps)),
      sampleCount: 0,
      totalDeltaFraction: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      totalSteps: 0,
    });
  }

  const matchedSamples = [];
  for (const s of store.samples) {
    if (!s || typeof s !== 'object') continue;
    const sAccount = normalizeEmail(s.accountKey);
    if (filterAccount && sAccount !== filterAccount) continue;
    const sWindow = String(s.window || '').toLowerCase();
    if (filterWindow && sWindow !== filterWindow) continue;
    matchedSamples.push(s);

    const mapKey = `${sAccount}::${s.bucketId}`;
    let agg = bucketMap.get(mapKey);
    if (!agg) {
      agg = {
        accountKey: sAccount,
        bucketId: s.bucketId || '',
        groupName: s.groupName || '',
        window: s.window || '',
        remainingFraction: null,
        resetTime: s.resetTime || '',
        updatedAt: toNonNeg(s.ts),
        pendingTokens: 0,
        pendingSteps: 0,
        sampleCount: 0,
        totalDeltaFraction: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 0,
        totalSteps: 0,
      };
      bucketMap.set(mapKey, agg);
    }
    agg.sampleCount += 1;
    agg.totalDeltaFraction += toNonNeg(s.deltaFraction);
    agg.totalInputTokens += toNonNeg(s.inputTokens);
    agg.totalCacheReadTokens += toNonNeg(s.cacheReadTokens);
    agg.totalOutputTokens += toNonNeg(s.outputTokens);
    agg.totalSteps += toNonNeg(s.steps);
    if (toNonNeg(s.ts) > lastSampledAt) lastSampledAt = toNonNeg(s.ts);
  }

  const buckets = Array.from(bucketMap.values())
    .map((b) => {
      const totalTokens = b.totalInputTokens + b.totalCacheReadTokens + b.totalOutputTokens;
      const totalAllInput = b.totalInputTokens + b.totalCacheReadTokens;
      const pctUsed = b.totalDeltaFraction * 100;
      const tokensPer1Pct = pctUsed > 0 && totalTokens > 0 ? Math.round(totalTokens / pctUsed) : null;
      const stepsPer1Pct = pctUsed > 0 && b.totalSteps > 0 ? Number((b.totalSteps / pctUsed).toFixed(2)) : null;
      return {
        ...b,
        totalDeltaFraction: Number(b.totalDeltaFraction.toFixed(8)),
        totalTokens,
        cacheHitRate: totalAllInput > 0 ? Number((b.totalCacheReadTokens / totalAllInput).toFixed(4)) : null,
        tokensPer1Pct,
        fullBucketEstimate: tokensPer1Pct !== null ? tokensPer1Pct * 100 : null,
        stepsPer1Pct,
      };
    })
    .sort((a, b) => {
      const aHasSamples = a.sampleCount > 0 ? 1 : 0;
      const bHasSamples = b.sampleCount > 0 ? 1 : 0;
      if (aHasSamples !== bHasSamples) return bHasSamples - aHasSamples;
      const aUsed = typeof a.remainingFraction === 'number' && a.remainingFraction < 1 ? 1 : 0;
      const bUsed = typeof b.remainingFraction === 'number' && b.remainingFraction < 1 ? 1 : 0;
      if (aUsed !== bUsed) return bUsed - aUsed;
      const aGemini = /^gemini/i.test(a.bucketId) || /gemini/i.test(a.groupName) ? 1 : 0;
      const bGemini = /^gemini/i.test(b.bucketId) || /gemini/i.test(b.groupName) ? 1 : 0;
      if (aGemini !== bGemini) return bGemini - aGemini;
      return a.bucketId.localeCompare(b.bucketId);
    });

  const out = {
    hasData: buckets.length > 0,
    totalSamples: matchedSamples.length,
    lastSampledAt,
    buckets,
  };
  if (includeSamples) {
    out.samples = matchedSamples.slice(-100);
  }
  return out;
}
