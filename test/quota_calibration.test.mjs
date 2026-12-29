import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  appendLedgerEntry,
  computeSavingsSummary,
  resolveCacheReadWeight,
  resolveModelUnitWeight,
  resolveOutputWeight,
} from '../src/ledger.mjs';
import {
  deriveModelWeights,
  loadQuotaStore,
  quotaSamplesPath,
  recordQuotaSample,
} from '../src/quota.mjs';
import { writeJsonAtomic } from '../src/paths.mjs';

function makeSummary(remainingFraction, { bucketId = 'gemini-weekly', window = 'weekly', resetTime = '2027-01-01T00:00:00Z' } = {}) {
  return {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [{ bucketId, window, remainingFraction, resetTime }],
      },
    ],
  };
}

test('quota sampler: tracks single-model purity, marks mixed windows empty, and skips cross-account cursor delta', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-qsample-'));
  try {
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u1@example.com',
      quotaSummary: makeSummary(0.9),
      conversationId: 'c1',
      model: 'gemini-helium-high',
      totals: { input: 1000, cacheRead: 0, output: 100, steps: 1 },
      nowMs: 1000,
    });
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u1@example.com',
      quotaSummary: makeSummary(0.9),
      conversationId: 'c1',
      model: 'gemini-helium-high',
      totals: { input: 11000, cacheRead: 50000, output: 1100, steps: 2 },
      nowMs: 2000,
    });
    const f1 = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u1@example.com',
      quotaSummary: makeSummary(0.89),
      conversationId: 'c1',
      model: 'gemini-4-neon-high',
      totals: { input: 11000, cacheRead: 50000, output: 1100, steps: 2 },
      nowMs: 3000,
    });
    assert.equal(f1.flushedCount, 1);
    assert.equal(loadQuotaStore(dir).samples[0].model, 'gemini-helium-high');

    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u1@example.com',
      quotaSummary: makeSummary(0.89),
      conversationId: 'c1',
      model: 'gemini-helium-high',
      totals: { input: 21000, cacheRead: 50000, output: 1100, steps: 3 },
      nowMs: 4000,
    });
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u1@example.com',
      quotaSummary: makeSummary(0.88),
      conversationId: 'c1',
      model: 'gemini-4-neon-high',
      totals: { input: 31000, cacheRead: 50000, output: 1100, steps: 4 },
      nowMs: 5000,
    });
    assert.equal(loadQuotaStore(dir).samples[1].model, '');

    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u2@example.com',
      quotaSummary: makeSummary(0.99),
      conversationId: 'c1',
      model: 'gemini-4-neon-high',
      totals: { input: 51000, cacheRead: 100000, output: 2000, steps: 5 },
      nowMs: 6000,
    });
    const s = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u2@example.com',
      quotaSummary: makeSummary(0.98),
      conversationId: 'c1',
      model: 'gemini-4-neon-high',
      totals: { input: 51000, cacheRead: 100000, output: 2000, steps: 5 },
      nowMs: 7000,
    });
    assert.equal(s.flushedCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota calibration: rejects outliers, fits within-model OLS, computes same-account unit weights, and feeds ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-qcal-'));
  try {
    let rem = 1.0;
    const heliumSamples = [
      [10000, 100000, 1000],
      [25000, 200000, 2500],
      [5000, 350000, 4000],
      [40000, 150000, 1500],
      [15000, 420000, 5000],
      [30000, 120000, 6000],
      [8000, 500000, 3000],
      [22000, 280000, 4500],
    ];
    let curIn = 0;
    let curCr = 0;
    let curOut = 0;
    let step = 0;
    let t = 1000;
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'acct@example.com',
      quotaSummary: makeSummary(rem),
      conversationId: 'h-conv',
      model: 'gemini-helium-high',
      totals: { input: 0, cacheRead: 0, output: 0, steps: 0 },
      nowMs: t,
    });
    for (const [dIn, dCr, dOut] of heliumSamples) {
      curIn += dIn;
      curCr += dCr;
      curOut += dOut;
      step += 1;
      t += 1000;
      const eq = dIn + 0.06 * dCr + 7 * dOut;
      rem = Number((rem - eq / 40_000_000).toFixed(8));
      recordQuotaSample({
        pluginDataDir: dir,
        accountKey: 'acct@example.com',
        quotaSummary: makeSummary(rem),
        conversationId: 'h-conv',
        model: 'gemini-helium-high',
        totals: { input: curIn, cacheRead: curCr, output: curOut, steps: step },
        nowMs: t,
      });
    }
    curIn += 10000;
    curCr += 100000;
    curOut += 1000;
    step += 1;
    t += 1000;
    rem = Number((rem - 0.00001).toFixed(8));
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'acct@example.com',
      quotaSummary: makeSummary(rem),
      conversationId: 'h-conv',
      model: 'gemini-helium-high',
      totals: { input: curIn, cacheRead: curCr, output: curOut, steps: step },
      nowMs: t,
    });

    const neonSamples = [
      [20000, 100000, 2000],
      [15000, 150000, 3000],
      [30000, 200000, 1500],
    ];
    let nIn = 0;
    let nCr = 0;
    let nOut = 0;
    let nStep = 0;
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'acct@example.com',
      quotaSummary: makeSummary(rem),
      conversationId: 'n-conv',
      model: 'gemini-4-neon-high',
      totals: { input: 0, cacheRead: 0, output: 0, steps: 0 },
      nowMs: (t += 1000),
    });
    for (const [dIn, dCr, dOut] of neonSamples) {
      nIn += dIn;
      nCr += dCr;
      nOut += dOut;
      nStep += 1;
      t += 1000;
      const eq = dIn + 0.05 * dCr + 6 * dOut;
      rem = Number((rem - (2 * eq) / 40_000_000).toFixed(8));
      recordQuotaSample({
        pluginDataDir: dir,
        accountKey: 'acct@example.com',
        quotaSummary: makeSummary(rem),
        conversationId: 'n-conv',
        model: 'gemini-4-neon-high',
        totals: { input: nIn, cacheRead: nCr, output: nOut, steps: nStep },
        nowMs: t,
      });
    }

    const cal = deriveModelWeights(dir);
    const h = cal.byModel['gemini-helium-high'];
    const n = cal.byModel['gemini-4-neon-high'];
    assert.ok(h);
    assert.ok(n);
    assert.equal(h.calibratedWeights, true);
    assert.ok(Math.abs(h.cacheReadWeight - 0.06) < 0.005);
    assert.ok(Math.abs(h.outputWeight - 7) < 0.2);
    assert.equal(h.sampleCount, 8);
    assert.equal(h.calibratedUnit, true);
    assert.equal(h.unitWeight, 1);
    assert.equal(n.calibratedUnit, true);
    assert.ok(n.unitWeight > 1.8 && n.unitWeight < 2.2);

    assert.equal(resolveCacheReadWeight('gemini-helium-high', cal), h.cacheReadWeight);
    assert.equal(resolveOutputWeight('gemini-helium-high', cal), h.outputWeight);
    assert.equal(resolveModelUnitWeight('gemini-4-neon-high', cal), n.unitWeight);
    assert.equal(resolveModelUnitWeight('gemini-carbon-high', cal), 1);

    appendLedgerEntry(dir, {
      oldConversationId: 'o1',
      newConversationId: 'c-neon',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
    });
    appendLedgerEntry(dir, {
      oldConversationId: 'o2',
      newConversationId: 'c-helium',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
    });
    const summary = computeSavingsSummary({
      pluginDataDir: dir,
      readMetricsFn: (id) => (id === 'c-neon' || id === 'c-helium'
        ? {
          plannerSteps: [
            {
              stepIndex: 1,
              model: id === 'c-neon' ? 'gemini-4-neon-high' : 'gemini-helium-high',
              inputTokens: 20000,
              cacheReadTokens: 0,
              outputTokens: 0,
            },
          ],
        }
        : null),
    });
    const expectedBase = (1 + n.unitWeight) * 200000;
    const expectedActual = (1 + n.unitWeight) * 20000;
    assert.ok(Math.abs(summary.totalBaseline - expectedBase) < 1);
    assert.ok(Math.abs(summary.totalActual - expectedActual) < 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota sampler: captures fresh conversation first turn, isolates per-model deltas, and includes checkpoint usage', async () => {
  const { analyzeEntries } = await import('../src/transcript.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-qfresh-'));
  try {
    const parsed = analyzeEntries([
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T10:00:00Z',
        model: 'gemini-helium-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 1000,
      },
      {
        step_index: 2,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-29T10:01:00Z',
        input_tokens: 3000,
        cache_read_tokens: 300000,
        output_tokens: 4000,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T10:02:00Z',
        model: 'claude-opus-5-5',
        input_tokens: 10000,
        cache_read_tokens: 0,
        output_tokens: 500,
      },
    ]);
    assert.deepEqual(parsed.usageByModel['gemini-helium-high'], {
      input: 23000,
      cacheRead: 300000,
      output: 5000,
      steps: 2,
    });
    assert.deepEqual(parsed.usageByModel['claude-opus-5-5'], {
      input: 10000,
      cacheRead: 0,
      output: 500,
      steps: 1,
    });
    assert.equal(parsed.checkpoints[0].model, 'gemini-helium-high');

    const dualSummary = (gRem, cRem) => ({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: gRem, resetTime: '2027-01-01T00:00:00Z' }],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [{ bucketId: '3p-weekly', window: 'weekly', remainingFraction: cRem, resetTime: '2027-01-01T00:00:00Z' }],
        },
      ],
    });

    const t0 = Date.parse('2026-12-29T09:59:00Z');
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u@example.com',
      quotaSummary: dualSummary(0.9, 0.9),
      conversationId: 'seed-conv',
      modelTotals: { 'gemini-helium-high': { input: 1000, cacheRead: 0, output: 100, steps: 1 } },
      firstUsageTimestampMs: t0 - 10000,
      nowMs: t0,
    });

    const freshOut = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u@example.com',
      quotaSummary: dualSummary(0.898, 0.895),
      conversationId: 'brand-new-conv',
      modelTotals: parsed.usageByModel,
      firstUsageTimestampMs: parsed.firstUsageTimestampMs,
      nowMs: t0 + 180000,
    });
    assert.equal(freshOut.flushedCount, 2);
    const samples = loadQuotaStore(dir).samples;
    const gSample = samples.find((s) => s.bucketId === 'gemini-weekly');
    const cSample = samples.find((s) => s.bucketId === '3p-weekly');
    assert.equal(gSample.model, 'gemini-helium-high');
    assert.equal(gSample.inputTokens, 23000);
    assert.equal(gSample.cacheReadTokens, 300000);
    assert.equal(cSample.model, 'claude-opus-5-5');
    assert.equal(cSample.inputTokens, 10000);

    const ancientOut = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: 'u@example.com',
      quotaSummary: dualSummary(0.897, 0.895),
      conversationId: 'ancient-conv',
      modelTotals: { 'gemini-helium-high': { input: 500000, cacheRead: 0, output: 10000, steps: 50 } },
      firstUsageTimestampMs: t0 - 24 * 3600000,
      nowMs: t0 + 240000,
    });
    assert.equal(ancientOut.flushedCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota calibration: pairwise log-ratio solver avoids anchor drift across accounts, bridges transitive models, and unifies Gemini and 3p pools', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-qgraph-'));
  try {
    const store = { buckets: {}, convCursors: {}, samples: [] };
    const pushWeeklyAnd5h = (acct, bucketPrefix, groupName, model, count, ratePerToken, baseTs, { desyncLast = false } = {}) => {
      let remW = 0.9;
      let remH = 0.9;
      for (let i = 0; i < count; i += 1) {
        const input = 20000 + i * 2000;
        const cacheRead = 100000;
        const output = 1000;
        const eq = input + (bucketPrefix === 'gemini' ? 0.05 : 0.1) * cacheRead + (bucketPrefix === 'gemini' ? 6 : 5) * output;
        const dfW = Number((eq * ratePerToken).toFixed(8));
        const dfH = desyncLast && i === count - 1
          ? Number((dfW * 1.5).toFixed(8))
          : Number((dfW * 4).toFixed(8));
        remW = Number((remW - dfW).toFixed(8));
        remH = Number((remH - dfH).toFixed(8));
        const ts = baseTs + i * 60000;
        store.samples.push({
          ts,
          accountKey: acct,
          bucketId: `${bucketPrefix}-weekly`,
          window: 'weekly',
          groupName,
          model,
          deltaFraction: dfW,
          inputTokens: input,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          steps: 1,
          remainingFraction: remW,
          resetTime: '2027-01-01T00:00:00Z',
          conversationId: `${acct}-${model}`,
        });
        store.samples.push({
          ts,
          accountKey: acct,
          bucketId: `${bucketPrefix}-5h`,
          window: '5h',
          groupName,
          model,
          deltaFraction: dfH,
          inputTokens: input,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          steps: 1,
          remainingFraction: remH,
          resetTime: '2026-12-29T18:00:00Z',
          conversationId: `${acct}-${model}`,
        });
      }
    };

    const t0 = 1798500000000;
    pushWeeklyAnd5h('a1@example.com', 'gemini', 'Gemini Models', 'gemini-helium-high', 10, 1 / 40_000_000, t0);
    pushWeeklyAnd5h('a1@example.com', 'gemini', 'Gemini Models', 'gemini-4-neon-high', 5, 2 / 40_000_000, t0 + 2_000_000);
    pushWeeklyAnd5h('a1@example.com', '3p', 'Claude and GPT models', 'claude-opus-5-5', 4, 4 / 40_000_000, t0 + 4_000_000);

    pushWeeklyAnd5h('a2@example.com', 'gemini', 'Gemini Models', 'gemini-4-neon-high', 10, 2 / 20_000_000, t0);
    pushWeeklyAnd5h('a2@example.com', 'gemini', 'Gemini Models', 'gemini-helium-high', 5, 1 / 20_000_000, t0 + 2_000_000);
    pushWeeklyAnd5h('a2@example.com', 'gemini', 'Gemini Models', 'gemini-carbon-high', 4, 3 / 20_000_000, t0 + 4_000_000, { desyncLast: true });

    writeJsonAtomic(quotaSamplesPath(dir), store);
    const cal = deriveModelWeights(dir);

    assert.equal(cal.byModel['gemini-helium-high'].unitWeight, 1);
    assert.ok(Math.abs(cal.byModel['gemini-4-neon-high'].unitWeight - 2) < 0.05);
    assert.ok(Math.abs(cal.byModel['gemini-carbon-high'].unitWeight - 3) < 0.05);
    assert.equal(cal.byModel['gemini-carbon-high'].sampleCount, 3);
    assert.ok(Math.abs(cal.byModel['claude-opus-5-5'].unitWeight - 4) < 0.05);
    assert.equal(cal.calibratedUnitCount, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota calibration: adapts dynamically to official model weight changes via regime-shift detection while ignoring isolated noise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-qregime-'));
  try {
    const store = { buckets: {}, convCursors: {}, samples: [] };
    const t0 = 1798600000000;
    const addSample = (model, ts, input, cacheRead, output, ratePerEq, cacheW = 0.05, outW = 6) => {
      const eq = input + cacheW * cacheRead + outW * output;
      const df = Number((eq * ratePerEq).toFixed(8));
      store.samples.push({
        ts,
        accountKey: 'acct@example.com',
        bucketId: 'gemini-weekly',
        window: 'weekly',
        groupName: 'Gemini Models',
        model,
        deltaFraction: df,
        inputTokens: input,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        steps: 1,
        remainingFraction: 0.8,
        resetTime: '2027-01-01T00:00:00Z',
        conversationId: `conv-${model}`,
      });
    };

    for (let i = 0; i < 10; i += 1) {
      addSample('gemini-helium-high', t0 + i * 60000, 20000 + i * 1500, 100000 + i * 10000, 1500 + i * 200, 1 / 40_000_000);
    }
    for (let i = 0; i < 20; i += 1) {
      addSample('gemini-4-neon-high', t0 + (20 + i) * 60000, 20000 + i * 1000, 100000 + i * 5000, 1500 + i * 100, 2 / 40_000_000);
    }
    addSample('gemini-4-neon-high', t0 + 45 * 60000, 25000, 120000, 2000, 15 / 40_000_000);
    writeJsonAtomic(quotaSamplesPath(dir), store);
    const beforeShift = deriveModelWeights(dir);
    assert.ok(Math.abs(beforeShift.byModel['gemini-4-neon-high'].unitWeight - 2) < 0.08);

    const shiftedInputs = [
      [10000, 120000, 1200],
      [35000, 180000, 2800],
      [8000, 400000, 5000],
      [45000, 100000, 1500],
      [18000, 320000, 4200],
      [28000, 150000, 6000],
      [12000, 460000, 3100],
      [30000, 240000, 4800],
    ];
    for (let i = 0; i < shiftedInputs.length; i += 1) {
      const [inp, cr, out] = shiftedInputs[i];
      addSample('gemini-4-neon-high', t0 + (50 + i) * 60000, inp, cr, out, 6 / 40_000_000, 0.08, 8);
    }
    writeJsonAtomic(quotaSamplesPath(dir), store);
    const afterShift = deriveModelWeights(dir);
    const neon = afterShift.byModel['gemini-4-neon-high'];
    assert.equal(neon.calibratedUnit, true);
    assert.ok(Math.abs(neon.unitWeight - 6) < 0.25);
    assert.equal(neon.calibratedWeights, true);
    assert.ok(Math.abs(neon.cacheReadWeight - 0.08) < 0.01);
    assert.ok(Math.abs(neon.outputWeight - 8) < 0.3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
