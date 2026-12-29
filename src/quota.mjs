import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';

const MAX_QUOTA_SAMPLES = 1000;
const MAX_CONV_CURSORS = 200;
const MIN_FRACTION_DROP = 1e-6;
const QUOTA_PROBE_TIMEOUT_MS = 1500;
const FRESH_CONV_GRACE_MS = 60000;
const BOUNDARY_LAG_MS = 5 * 60000;
const MIN_UNIT_SAMPLES = 3;
const MIN_OLS_SAMPLES = 8;
const MIN_OLS_R2 = 0.7;
const RECENT_WINDOW_SAMPLES = 40;
const REGIME_TAIL_SAMPLES = 5;
const RECENCY_DECAY = 0.95;
const CLAUDE_OR_GPT_RE = /\b(?:claude|opus|sonnet|haiku|gpt|openai|anthropic|o[1-9]\b)/i;
const GEMINI_4_MODEL_RE = /\bgemini(?:[-_\s]4\b|[-_\s](?:4[-_\s])?(?:neon|carbon|helium|hydrogen|argon)\b)/i;
const CLAUDE_MODEL_RE = /\b(?:claude|opus|sonnet|haiku)\b/i;

export function quotaSamplesPath(pluginDataDir) {
  return join(pluginDataDir, 'quota-samples.json');
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function normalizeModel(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function toNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function emptyPending() {
  return { input: 0, cacheRead: 0, output: 0, steps: 0, model: '', mixed: false, startedAt: 0 };
}

function defaultModelWeights(model) {
  const m = normalizeModel(model);
  if (!m) return { cacheReadWeight: 0.1, outputWeight: 6 };
  return {
    cacheReadWeight: GEMINI_4_MODEL_RE.test(m) ? 0.05 : 0.1,
    outputWeight: CLAUDE_MODEL_RE.test(m) ? 5 : 6,
  };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function solveLinearSystem(A, b) {
  const n = b.length;
  if (n === 0) return [];
  const M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i += 1) {
    let pivot = i;
    for (let r = i + 1; r < n; r += 1) {
      if (Math.abs(M[r][i]) > Math.abs(M[pivot][i])) pivot = r;
    }
    if (Math.abs(M[pivot][i]) < 1e-18) return null;
    if (pivot !== i) [M[i], M[pivot]] = [M[pivot], M[i]];
    for (let r = 0; r < n; r += 1) {
      if (r === i) continue;
      const factor = M[r][i] / M[i][i];
      for (let c = i; c <= n; c += 1) M[r][c] -= factor * M[i][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

function fitWithinModelWeights(samples) {
  if (samples.length < MIN_OLS_SAMPLES) return null;
  const XtX = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const Xty = [0, 0, 0];
  const n = samples.length;
  const weights = samples.map((_, idx) => RECENCY_DECAY ** (n - 1 - idx));
  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    const w = weights[i];
    const x = [toNonNeg(s.inputTokens), toNonNeg(s.cacheReadTokens), toNonNeg(s.outputTokens)];
    const y = toNonNeg(s.deltaFraction);
    for (let a = 0; a < 3; a += 1) {
      Xty[a] += w * x[a] * y;
      for (let b = 0; b < 3; b += 1) XtX[a][b] += w * x[a] * x[b];
    }
  }
  const beta = solveLinearSystem(XtX, Xty);
  if (!beta || !(beta[0] > 0) || !beta.every(Number.isFinite)) return null;
  const cacheRatio = beta[1] / beta[0];
  const outRatio = beta[2] / beta[0];
  if (cacheRatio < 0.01 || cacheRatio > 0.5 || outRatio < 1 || outRatio > 15) return null;
  let wSum = 0;
  let yWeighted = 0;
  for (let i = 0; i < n; i += 1) {
    wSum += weights[i];
    yWeighted += weights[i] * toNonNeg(samples[i].deltaFraction);
  }
  const yMean = wSum > 0 ? yWeighted / wSum : 0;
  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    const w = weights[i];
    const y = toNonNeg(s.deltaFraction);
    const pred = toNonNeg(s.inputTokens) * beta[0]
      + toNonNeg(s.cacheReadTokens) * beta[1]
      + toNonNeg(s.outputTokens) * beta[2];
    ssTot += w * (y - yMean) ** 2;
    ssRes += w * (y - pred) ** 2;
  }
  if (!(ssTot > 0)) return null;
  const r2 = 1 - ssRes / ssTot;
  if (!Number.isFinite(r2) || r2 < MIN_OLS_R2) return null;
  return {
    cacheReadWeight: Number(cacheRatio.toFixed(4)),
    outputWeight: Number(outRatio.toFixed(3)),
    r2: Number(r2.toFixed(4)),
  };
}

function selectActiveRegimeInliers(orderedSamples) {
  if (!orderedSamples.length) return [];
  let recent = orderedSamples.slice(-RECENT_WINDOW_SAMPLES);
  if (recent.length >= REGIME_TAIL_SAMPLES + MIN_UNIT_SAMPLES) {
    const tail = recent.slice(-REGIME_TAIL_SAMPLES);
    const head = recent.slice(0, -REGIME_TAIL_SAMPLES);
    const tailMed = median(tail.map((x) => x.eqPerFull));
    const headMed = median(head.map((x) => x.eqPerFull));
    const tailConsistentCount = tailMed > 0
      ? tail.filter((x) => x.eqPerFull >= tailMed * 0.6 && x.eqPerFull <= tailMed * 1.67).length
      : 0;
    const shifted = tailMed > 0 && headMed > 0 && (tailMed < headMed * 0.7 || tailMed > headMed * 1.4);
    if (shifted && tailConsistentCount >= REGIME_TAIL_SAMPLES - 1) {
      let cut = recent.length - REGIME_TAIL_SAMPLES;
      while (cut > 0) {
        const v = recent[cut - 1].eqPerFull;
        if (v >= tailMed * 0.5 && v <= tailMed * 2.0) {
          cut -= 1;
        } else {
          break;
        }
      }
      recent = recent.slice(cut);
    }
  }
  const med = median(recent.map((x) => x.eqPerFull));
  if (!(med > 0)) return [];
  return recent.filter((x) => x.eqPerFull >= med * 0.5 && x.eqPerFull <= med * 2.0);
}

function normalizeModelTotalsMap(modelTotals, model, totals) {
  const out = {};
  if (modelTotals && typeof modelTotals === 'object' && !Array.isArray(modelTotals)) {
    for (const [rawKey, val] of Object.entries(modelTotals)) {
      if (!val || typeof val !== 'object') continue;
      const k = normalizeModel(rawKey);
      const input = Math.round(toNonNeg(val.input));
      const cacheRead = Math.round(toNonNeg(val.cacheRead));
      const output = Math.round(toNonNeg(val.output));
      const steps = Math.round(toNonNeg(val.steps));
      if ((input + cacheRead + output + steps) <= 0) continue;
      if (!out[k]) out[k] = { input: 0, cacheRead: 0, output: 0, steps: 0 };
      out[k].input += input;
      out[k].cacheRead += cacheRead;
      out[k].output += output;
      out[k].steps += steps;
    }
    return out;
  }
  if (totals && typeof totals === 'object') {
    const k = normalizeModel(model);
    const input = Math.round(toNonNeg(totals.input));
    const cacheRead = Math.round(toNonNeg(totals.cacheRead));
    const output = Math.round(toNonNeg(totals.output));
    const steps = Math.round(toNonNeg(totals.steps));
    if ((input + cacheRead + output + steps) > 0) {
      out[k] = { input, cacheRead, output, steps };
    }
  }
  return out;
}

function sumModelTotalsMap(map) {
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  let steps = 0;
  for (const v of Object.values(map || {})) {
    input += Math.round(toNonNeg(v?.input));
    cacheRead += Math.round(toNonNeg(v?.cacheRead));
    output += Math.round(toNonNeg(v?.output));
    steps += Math.round(toNonNeg(v?.steps));
  }
  return { input, cacheRead, output, steps };
}

function diffModelTotals(nextByModel, prevCursor, email, hasExplicitModelTotals) {
  const deltas = {};
  if (!prevCursor || typeof prevCursor !== 'object' || normalizeEmail(prevCursor.accountKey) !== email) {
    return { hadCursor: false, deltas };
  }
  if (hasExplicitModelTotals && prevCursor.byModel && typeof prevCursor.byModel === 'object' && !Array.isArray(prevCursor.byModel)) {
    for (const [m, cur] of Object.entries(nextByModel)) {
      const prev = prevCursor.byModel[m] || {};
      const dIn = Math.max(0, Math.round(toNonNeg(cur.input)) - Math.round(toNonNeg(prev.input)));
      const dCr = Math.max(0, Math.round(toNonNeg(cur.cacheRead)) - Math.round(toNonNeg(prev.cacheRead)));
      const dOut = Math.max(0, Math.round(toNonNeg(cur.output)) - Math.round(toNonNeg(prev.output)));
      const dSteps = Math.max(0, Math.round(toNonNeg(cur.steps)) - Math.round(toNonNeg(prev.steps)));
      if ((dIn + dCr + dOut) > 0) {
        deltas[m] = { input: dIn, cacheRead: dCr, output: dOut, steps: dSteps };
      }
    }
    return { hadCursor: true, deltas };
  }
  const sum = sumModelTotalsMap(nextByModel);
  const dIn = Math.max(0, sum.input - Math.round(toNonNeg(prevCursor.input)));
  const dCr = Math.max(0, sum.cacheRead - Math.round(toNonNeg(prevCursor.cacheRead)));
  const dOut = Math.max(0, sum.output - Math.round(toNonNeg(prevCursor.output)));
  const dSteps = Math.max(0, sum.steps - Math.round(toNonNeg(prevCursor.steps)));
  if ((dIn + dCr + dOut) > 0) {
    const keys = Object.keys(nextByModel).filter(Boolean);
    const m = keys.length === 1 ? keys[0] : '';
    deltas[m] = { input: dIn, cacheRead: dCr, output: dOut, steps: dSteps };
  }
  return { hadCursor: true, deltas };
}

function modelTotalsEqual(a, b) {
  const keysA = Object.keys(a || {});
  const keysB = Object.keys(b || {});
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const va = a[k];
    const vb = b?.[k];
    if (!vb || va.input !== vb.input || va.cacheRead !== vb.cacheRead || va.output !== vb.output || va.steps !== vb.steps) {
      return false;
    }
  }
  return true;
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

function applyPendingModel(pending, model) {
  const norm = normalizeModel(model);
  if (!norm) {
    pending.mixed = true;
    pending.model = '';
    return;
  }
  if (pending.mixed) return;
  if (!pending.model) {
    pending.model = norm;
  } else if (pending.model !== norm) {
    pending.mixed = true;
    pending.model = '';
  }
}

function collectBucketModelDeltas(groups, deltasByModel) {
  const perBucket = new Map();
  for (const [m, d] of Object.entries(deltasByModel || {})) {
    if (!d || (d.input + d.cacheRead + d.output) <= 0) continue;
    const g = matchQuotaGroupForModel(groups, m);
    if (!g || !Array.isArray(g.buckets)) continue;
    for (const rawB of g.buckets) {
      const bid = typeof rawB?.bucketId === 'string' ? rawB.bucketId.trim() : '';
      if (!bid) continue;
      let list = perBucket.get(bid);
      if (!list) {
        list = [];
        perBucket.set(bid, list);
      }
      list.push({ model: m, delta: d });
    }
  }
  return perBucket;
}

export function recordQuotaSample({
  pluginDataDir,
  accountKey = '',
  quotaSummary = null,
  conversationId = '',
  model = '',
  totals = null,
  modelTotals = null,
  firstUsageTimestampMs = 0,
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

  const hasExplicitModelTotals = Boolean(modelTotals && typeof modelTotals === 'object' && !Array.isArray(modelTotals));
  const hasUsageInput = Boolean(conversationId && (totals || hasExplicitModelTotals));
  const nextByModel = hasUsageInput ? normalizeModelTotalsMap(modelTotals, model, totals) : {};
  const nextTotals = sumModelTotalsMap(nextByModel);
  const firstUsageTs = toNonNeg(firstUsageTimestampMs);
  let hadCursor = false;
  let cursorDeltas = {};

  if (hasUsageInput) {
    const prev = store.convCursors[conversationId];
    const diff = diffModelTotals(nextByModel, prev, email, hasExplicitModelTotals);
    hadCursor = diff.hadCursor;
    cursorDeltas = diff.deltas;

    const cursorModel = normalizeModel(model) || (Object.keys(nextByModel).length === 1 ? Object.keys(nextByModel)[0] : '');
    const nextStoredByModel = hasExplicitModelTotals ? nextByModel : (prev?.byModel || undefined);
    const cursorChanged = !prev
      || prev.input !== nextTotals.input
      || prev.cacheRead !== nextTotals.cacheRead
      || prev.output !== nextTotals.output
      || prev.steps !== nextTotals.steps
      || normalizeEmail(prev.accountKey) !== email
      || (hasExplicitModelTotals && !modelTotalsEqual(nextByModel, prev.byModel));
    if (cursorChanged) {
      store.convCursors[conversationId] = {
        accountKey: email,
        model: cursorModel,
        ...nextTotals,
        ...(nextStoredByModel ? { byModel: nextStoredByModel } : {}),
        ts: nowMs,
      };
      dirty = true;
    }
  }

  const cursorBucketDeltas = collectBucketModelDeltas(groups, cursorDeltas);
  const freshBucketDeltas = !hadCursor && hasUsageInput && Object.keys(nextByModel).length > 0
    ? collectBucketModelDeltas(groups, nextByModel)
    : new Map();

  for (const group of groups) {
    const groupName = typeof group?.displayName === 'string' ? group.displayName.trim() : '';
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const rawBucket of rawBuckets) {
      const b = normalizeBucket(rawBucket, groupName);
      if (!b) continue;

      const key = `${email}::${b.bucketId}`;
      const existing = store.buckets[key];

      if (!existing || typeof existing !== 'object') {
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
        continue;
      }

      const isFreshConvForBucket = !hadCursor
        && firstUsageTs > 0
        && toNonNeg(existing.updatedAt) > 0
        && firstUsageTs >= toNonNeg(existing.updatedAt) - FRESH_CONV_GRACE_MS;
      const bucketDeltaItems = hadCursor
        ? (cursorBucketDeltas.get(b.bucketId) || [])
        : (isFreshConvForBucket ? (freshBucketDeltas.get(b.bucketId) || []) : []);
      const matchesDelta = bucketDeltaItems.length > 0;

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
          pending: emptyPending(),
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
          model: normalizeModel(existing.pending.model),
          mixed: Boolean(existing.pending.mixed),
          startedAt: toNonNeg(existing.pending.startedAt),
        }
        : emptyPending();

      if (matchesDelta) {
        for (const item of bucketDeltaItems) {
          pending.input += item.delta.input;
          pending.cacheRead += item.delta.cacheRead;
          pending.output += item.delta.output;
          pending.steps += item.delta.steps;
          if (!pending.startedAt) pending.startedAt = nowMs;
          applyPendingModel(pending, item.model);
        }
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
            model: pending.mixed ? '' : pending.model,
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

function samplePoolKey(sample) {
  const id = String(sample?.bucketId || '').trim().toLowerCase();
  const group = String(sample?.groupName || '').trim().toLowerCase();
  if (id.includes('3p') || /claude|gpt/i.test(group)) return '3p';
  return 'gemini';
}

function isWeeklySample(sample) {
  const w = String(sample?.window || '').toLowerCase();
  const id = String(sample?.bucketId || '').toLowerCase();
  return w === 'weekly' || id.includes('weekly');
}

function isFiveHourSample(sample) {
  const w = String(sample?.window || '').toLowerCase();
  const id = String(sample?.bucketId || '').toLowerCase();
  return w === '5h' || id.includes('5h');
}

function buildDesyncIndex(samples) {
  const fiveHourByKey = new Map();
  for (const s of samples) {
    if (!s || typeof s !== 'object' || !isFiveHourSample(s)) continue;
    const acct = normalizeEmail(s.accountKey);
    const ts = toNonNeg(s.ts);
    if (!acct || !(ts > 0)) continue;
    fiveHourByKey.set(`${acct}::${samplePoolKey(s)}::${ts}`, s);
  }

  const ratiosByAcctPool = new Map();
  const pairs = [];
  for (const s of samples) {
    if (!s || typeof s !== 'object' || !isWeeklySample(s)) continue;
    const acct = normalizeEmail(s.accountKey);
    const ts = toNonNeg(s.ts);
    const df = toNonNeg(s.deltaFraction);
    if (!acct || !(ts > 0) || !(df > 0)) continue;
    const pool = samplePoolKey(s);
    const h = fiveHourByKey.get(`${acct}::${pool}::${ts}`);
    if (!h) continue;
    const hDf = toNonNeg(h.deltaFraction);
    if (!(hDf > 0)) continue;
    const sameTokens = toNonNeg(s.inputTokens) === toNonNeg(h.inputTokens)
      && toNonNeg(s.cacheReadTokens) === toNonNeg(h.cacheReadTokens)
      && toNonNeg(s.outputTokens) === toNonNeg(h.outputTokens);
    const ratio = hDf / df;
    const apKey = `${acct}::${pool}`;
    if (sameTokens) {
      let arr = ratiosByAcctPool.get(apKey);
      if (!arr) {
        arr = [];
        ratiosByAcctPool.set(apKey, arr);
      }
      arr.push(ratio);
    }
    pairs.push({ sample: s, apKey, sameTokens, ratio });
  }

  const medianRatioByAcctPool = new Map();
  for (const [apKey, arr] of ratiosByAcctPool.entries()) {
    if (arr.length >= 2) medianRatioByAcctPool.set(apKey, median(arr));
  }

  const rejected = new Set();
  for (const p of pairs) {
    if (!p.sameTokens) {
      rejected.add(p.sample);
      continue;
    }
    const med = medianRatioByAcctPool.get(p.apKey);
    if (med > 0 && (p.ratio < med * 0.8 || p.ratio > med * 1.25)) {
      rejected.add(p.sample);
    }
  }
  return rejected;
}

function solvePairwiseLogWeights(accountModelRates, totalSamplesByModel) {
  const adj = new Map();
  const addEdge = (a, b, logRatio, weight) => {
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a).push({ to: b, logRatio, weight });
    adj.get(b).push({ to: a, logRatio: -logRatio, weight });
  };

  for (const mMap of accountModelRates.values()) {
    const list = Array.from(mMap.entries());
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i += 1) {
      const [mA, infoA] = list[i];
      for (let j = i + 1; j < list.length; j += 1) {
        const [mB, infoB] = list[j];
        if (!(infoA.rate > 0) || !(infoB.rate > 0)) continue;
        const w = (infoA.count * infoB.count) / (infoA.count + infoB.count);
        addEdge(mA, mB, Math.log(infoB.rate / infoA.rate), w);
      }
    }
  }

  const solved = new Map();
  const visited = new Set();
  for (const start of adj.keys()) {
    if (visited.has(start)) continue;
    const comp = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const cur = queue.shift();
      comp.push(cur);
      for (const edge of (adj.get(cur) || [])) {
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    if (comp.length < 2) continue;
    comp.sort((a, b) => {
      const aHelium = /helium/i.test(a) ? 1 : 0;
      const bHelium = /helium/i.test(b) ? 1 : 0;
      if (bHelium !== aHelium) return bHelium - aHelium;
      const cDiff = (totalSamplesByModel.get(b) || 0) - (totalSamplesByModel.get(a) || 0);
      if (cDiff !== 0) return cDiff;
      return a.localeCompare(b);
    });
    const anchor = comp[0];
    const unknowns = comp.slice(1);
    const idxOf = new Map(unknowns.map((m, i) => [m, i]));
    const k = unknowns.length;
    const A = Array.from({ length: k }, () => Array(k).fill(0));
    const b = Array(k).fill(0);

    for (const u of comp) {
      const iu = idxOf.get(u);
      for (const edge of (adj.get(u) || [])) {
        if (u >= edge.to) continue;
        const iv = idxOf.get(edge.to);
        const w = edge.weight;
        const y = edge.logRatio;
        if (iu !== undefined) {
          A[iu][iu] += w;
          b[iu] -= w * y;
        }
        if (iv !== undefined) {
          A[iv][iv] += w;
          b[iv] += w * y;
        }
        if (iu !== undefined && iv !== undefined) {
          A[iu][iv] -= w;
          A[iv][iu] -= w;
        }
      }
    }

    const sol = solveLinearSystem(A, b);
    if (!sol || !sol.every(Number.isFinite)) continue;
    solved.set(anchor, 1);
    for (let i = 0; i < unknowns.length; i += 1) {
      const raw = Math.exp(sol[i]);
      solved.set(unknowns[i], Number(Math.min(20, Math.max(0.1, raw)).toFixed(4)));
    }
  }
  return solved;
}

export function deriveModelWeights(pluginDataDir) {
  const store = loadQuotaStore(pluginDataDir);
  const desynced = buildDesyncIndex(store.samples);
  const weeklyByBucket = new Map();

  for (const s of store.samples) {
    if (!s || typeof s !== 'object' || !isWeeklySample(s)) continue;
    const acct = normalizeEmail(s.accountKey);
    const bucketId = String(s.bucketId || '').trim();
    if (!acct || !bucketId) continue;
    const bKey = `${acct}::${bucketId}`;
    let list = weeklyByBucket.get(bKey);
    if (!list) {
      list = [];
      weeklyByBucket.set(bKey, list);
    }
    list.push(s);
  }

  const bucketGroups = new Map();
  for (const [bKey, list] of weeklyByBucket.entries()) {
    const ordered = [...list].sort((a, b) => toNonNeg(a.ts) - toNonNeg(b.ts));
    let prevSample = null;
    for (const s of ordered) {
      const curModel = normalizeModel(s.model);
      const prevModel = prevSample ? normalizeModel(prevSample.model) : '';
      const dt = prevSample ? toNonNeg(s.ts) - toNonNeg(prevSample.ts) : Infinity;
      const crossModelMixedBoundary = Boolean(
        prevSample
        && dt >= 0
        && dt < BOUNDARY_LAG_MS
        && !prevModel,
      );
      prevSample = s;
      if (desynced.has(s) || crossModelMixedBoundary || !curModel) continue;

      const df = toNonNeg(s.deltaFraction);
      if (!(df > 0)) continue;
      const defs = defaultModelWeights(curModel);
      const rawEq = toNonNeg(s.inputTokens)
        + defs.cacheReadWeight * toNonNeg(s.cacheReadTokens)
        + defs.outputWeight * toNonNeg(s.outputTokens);
      if (!(rawEq > 0)) continue;

      let mMap = bucketGroups.get(bKey);
      if (!mMap) {
        mMap = new Map();
        bucketGroups.set(bKey, mMap);
      }
      let arr = mMap.get(curModel);
      if (!arr) {
        arr = [];
        mMap.set(curModel, arr);
      }
      arr.push({ ...s, eqPerFull: rawEq / df });
    }
  }

  const inliersByAccount = new Map();
  const bestOlsPool = new Map();
  const totalInliersByModel = new Map();

  for (const [bKey, mMap] of bucketGroups.entries()) {
    const acct = bKey.split('::')[0];
    for (const [model, arr] of mMap.entries()) {
      const inliers = selectActiveRegimeInliers(arr);
      if (inliers.length === 0) continue;
      totalInliersByModel.set(model, (totalInliersByModel.get(model) || 0) + inliers.length);
      const prevBest = bestOlsPool.get(model);
      if (!prevBest || inliers.length > prevBest.length) {
        bestOlsPool.set(model, inliers);
      }
      let acctMap = inliersByAccount.get(acct);
      if (!acctMap) {
        acctMap = new Map();
        inliersByAccount.set(acct, acctMap);
      }
      let acctArr = acctMap.get(model);
      if (!acctArr) {
        acctArr = [];
        acctMap.set(model, acctArr);
      }
      acctArr.push(...inliers);
    }
  }

  const byModel = {};
  for (const [model, count] of totalInliersByModel.entries()) {
    const defs = defaultModelWeights(model);
    const fitted = fitWithinModelWeights(bestOlsPool.get(model) || []);
    byModel[model] = {
      cacheReadWeight: fitted ? fitted.cacheReadWeight : defs.cacheReadWeight,
      outputWeight: fitted ? fitted.outputWeight : defs.outputWeight,
      unitWeight: 1,
      sampleCount: count,
      calibratedWeights: Boolean(fitted),
      calibratedUnit: false,
      ...(fitted ? { r2: fitted.r2 } : {}),
    };
  }

  const accountModelRates = new Map();
  for (const [acct, mMap] of inliersByAccount.entries()) {
    const rateMap = new Map();
    for (const [model, arr] of mMap.entries()) {
      if (arr.length < MIN_UNIT_SAMPLES) continue;
      const w = byModel[model] || defaultModelWeights(model);
      const ordered = [...arr].sort((a, b) => toNonNeg(a.ts) - toNonNeg(b.ts));
      let sumEq = 0;
      let sumDf = 0;
      for (let i = 0; i < ordered.length; i += 1) {
        const s = ordered[i];
        const decay = RECENCY_DECAY ** (ordered.length - 1 - i);
        sumEq += decay * (
          toNonNeg(s.inputTokens)
          + w.cacheReadWeight * toNonNeg(s.cacheReadTokens)
          + w.outputWeight * toNonNeg(s.outputTokens)
        );
        sumDf += decay * toNonNeg(s.deltaFraction);
      }
      if (sumEq > 0 && sumDf > 0) {
        rateMap.set(model, { rate: sumDf / sumEq, count: ordered.length });
      }
    }
    if (rateMap.size >= 2) accountModelRates.set(acct, rateMap);
  }

  const solvedUnits = solvePairwiseLogWeights(accountModelRates, totalInliersByModel);
  for (const [model, unitWeight] of solvedUnits.entries()) {
    if (!byModel[model]) continue;
    byModel[model].unitWeight = unitWeight;
    byModel[model].calibratedUnit = true;
  }

  return {
    byModel,
    calibratedWeightsCount: Object.values(byModel).filter((v) => v.calibratedWeights).length,
    calibratedUnitCount: Object.values(byModel).filter((v) => v.calibratedUnit).length,
  };
}

export async function sampleQuotaBestEffort({
  pluginDataDir,
  accountKey = '',
  client = null,
  conversationId = '',
  model = '',
  totals = null,
  modelTotals = null,
  firstUsageTimestampMs = 0,
  nowMs = Date.now(),
} = {}) {
  if (!pluginDataDir || !accountKey || !client || typeof client.retrieveUserQuotaSummary !== 'function') {
    return { recorded: false, flushedCount: 0 };
  }
  try {
    const quotaSummary = await client.retrieveUserQuotaSummary();
    return recordQuotaSample({
      pluginDataDir,
      accountKey,
      quotaSummary,
      conversationId,
      model,
      totals,
      modelTotals,
      firstUsageTimestampMs,
      nowMs,
    });
  } catch {
    return { recorded: false, flushedCount: 0 };
  }
}

export async function sampleQuotaViaBridge({
  bridge = null,
  conversationId = '',
  model = '',
  totals = null,
  modelTotals = null,
  firstUsageTimestampMs = 0,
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
      body: JSON.stringify({ conversationId, model, totals, modelTotals, firstUsageTimestampMs }),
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
