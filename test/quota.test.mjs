import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import {
  matchQuotaGroupForModel,
  recordQuotaSample,
  sampleQuotaBestEffort,
  summarizeQuotaSamples,
} from '../src/quota.mjs';
import { startSidecar } from '../src/sidecar.mjs';

const CONV_1 = '11111111-2222-3333-4444-555555555555';
const CONV_2 = '22222222-2222-3333-4444-555555555555';
const ACCT_A = 'a@example.com';
const ACCT_B = 'b@example.com';

function makeQuotaSummary({ geminiWeekly, gemini5h, resetWeekly = '2026-12-31T03:00:00Z', reset5h = '2026-12-28T18:00:00Z', claudeWeekly = null }) {
  const groups = [
    {
      displayName: 'Gemini Models',
      description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
      buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: geminiWeekly, resetTime: resetWeekly },
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: gemini5h, resetTime: reset5h },
      ],
    },
  ];
  if (claudeWeekly !== null) {
    groups.push({
      displayName: 'Claude and GPT models',
      description: 'Models within this group: Claude Opus, Claude Sonnet',
      buckets: [
        { bucketId: 'claude-weekly', window: 'weekly', remainingFraction: claudeWeekly, resetTime: resetWeekly },
      ],
    });
  }
  return { groups };
}

test('quota: matches model families to their quota groups', () => {
  const qs = makeQuotaSummary({ geminiWeekly: 0.9, gemini5h: 0.95, claudeWeekly: 0.8 });
  assert.equal(matchQuotaGroupForModel(qs.groups, 'gemini-helium-high')?.displayName, 'Gemini Models');
  assert.equal(matchQuotaGroupForModel(qs.groups, 'gemini-4-neon-high')?.displayName, 'Gemini Models');
  assert.equal(matchQuotaGroupForModel(qs.groups, 'claude-opus-5-5')?.displayName, 'Claude and GPT models');
  assert.equal(matchQuotaGroupForModel(qs.groups, 'gpt-5')?.displayName, 'Claude and GPT models');
});

test('quota: accumulates lagged turns and flushes accurate interval sample on drop', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-'));
  try {
    const t0 = Date.parse('2026-12-28T12:00:00Z');
    const init = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.65, gemini5h: 1.0 }),
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 100000, cacheRead: 900000, output: 10000, steps: 10 },
      nowMs: t0,
    });
    assert.equal(init.recorded, true);
    assert.equal(init.flushedCount, 0);

    const lag1 = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.65, gemini5h: 1.0 }),
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 120000, cacheRead: 1380000, output: 15000, steps: 15 },
      nowMs: t0 + 30000,
    });
    assert.equal(lag1.flushedCount, 0);

    const dup = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.65, gemini5h: 1.0 }),
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 120000, cacheRead: 1380000, output: 15000, steps: 15 },
      nowMs: t0 + 31000,
    });
    assert.equal(dup.flushedCount, 0);

    const lag2 = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.65, gemini5h: 1.0 }),
      conversationId: CONV_2,
      model: 'gemini-helium-high',
      totals: { input: 50000, cacheRead: 450000, output: 5000, steps: 4 },
      nowMs: t0 + 40000,
    });
    assert.equal(lag2.flushedCount, 0);

    const flushed = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.64, gemini5h: 0.98 }),
      conversationId: CONV_2,
      model: 'gemini-helium-high',
      totals: { input: 60000, cacheRead: 540000, output: 6000, steps: 5 },
      nowMs: t0 + 60000,
    });
    assert.equal(flushed.flushedCount, 2);

    const summary = summarizeQuotaSamples({ pluginDataDir: dir, accountKey: ACCT_A, includeSamples: true });
    assert.equal(summary.hasData, true);
    assert.equal(summary.totalSamples, 2);
    const weekly = summary.buckets.find((b) => b.bucketId === 'gemini-weekly');
    assert.ok(weekly);
    assert.equal(weekly.remainingFraction, 0.64);
    assert.equal(weekly.totalInputTokens, 30000);
    assert.equal(weekly.totalCacheReadTokens, 570000);
    assert.equal(weekly.totalOutputTokens, 6000);
    assert.equal(weekly.totalTokens, 606000);
    assert.equal(weekly.totalSteps, 6);
    assert.equal(weekly.tokensPer1Pct, 606000);
    assert.equal(weekly.fullBucketEstimate, 60600000);
    assert.equal(weekly.stepsPer1Pct, 6);
    assert.equal(weekly.cacheHitRate, 0.95);
    assert.equal(weekly.pendingTokens, 0);

    const fiveH = summary.buckets.find((b) => b.bucketId === 'gemini-5h');
    assert.ok(fiveH);
    assert.equal(fiveH.tokensPer1Pct, 303000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota: isolates accounts and resets cleanly across resetTime boundary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-iso-'));
  try {
    const t0 = Date.parse('2026-12-28T12:00:00Z');
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.7, gemini5h: 0.9 }),
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 0, cacheRead: 0, output: 0, steps: 0 },
      nowMs: t0,
    });
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_B,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.95, gemini5h: 1.0 }),
      conversationId: CONV_2,
      model: 'gemini-helium-high',
      totals: { input: 0, cacheRead: 0, output: 0, steps: 0 },
      nowMs: t0 + 1000,
    });

    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({ geminiWeekly: 0.69, gemini5h: 0.89 }),
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 10000, cacheRead: 90000, output: 2000, steps: 2 },
      nowMs: t0 + 2000,
    });

    const reset = recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: makeQuotaSummary({
        geminiWeekly: 1.0,
        gemini5h: 1.0,
        resetWeekly: '2027-01-07T03:00:00Z',
        reset5h: '2026-12-28T23:00:00Z',
      }),
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 15000, cacheRead: 135000, output: 3000, steps: 3 },
      nowMs: t0 + 3000,
    });
    assert.equal(reset.flushedCount, 0);

    const sumA = summarizeQuotaSamples({ pluginDataDir: dir, accountKey: ACCT_A });
    const sumB = summarizeQuotaSamples({ pluginDataDir: dir, accountKey: ACCT_B });
    assert.equal(sumA.totalSamples, 2);
    assert.equal(sumB.totalSamples, 0);
    const weeklyA = sumA.buckets.find((b) => b.bucketId === 'gemini-weekly');
    assert.equal(weeklyA.remainingFraction, 1.0);
    assert.equal(weeklyA.pendingTokens, 51000);
    assert.equal(weeklyA.totalTokens, 102000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota: sidecar bridge, /api/state, and cli expose real quota summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-sidecar-'));
  let remWeekly = 0.8;
  let rem5h = 0.95;
  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-quota-tok',
    pluginDataDir: dir,
    env: { PLUGIN_DATA: dir },
    lsClient: {
      async getAuthStatus() {
        return { hasValidAuth: true, sessionGeneration: '1' };
      },
      async getUserStatus() {
        return { email: ACCT_A };
      },
      async retrieveUserQuotaSummary() {
        return makeQuotaSummary({ geminiWeekly: remWeekly, gemini5h: rem5h });
      },
    },
    pendingPollIntervalMs: 0,
    registerSignals: false,
  });

  try {
    const r1 = await fetch(`http://127.0.0.1:${handle.port}/_internal/quota-sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': handle.bridgeToken },
      body: JSON.stringify({
        conversationId: CONV_1,
        model: 'gemini-helium-high',
        totals: { input: 0, cacheRead: 0, output: 0, steps: 0 },
      }),
    });
    assert.equal(r1.status, 200);

    remWeekly = 0.79;
    rem5h = 0.93;
    const r2 = await fetch(`http://127.0.0.1:${handle.port}/_internal/quota-sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': handle.bridgeToken },
      body: JSON.stringify({
        conversationId: CONV_1,
        model: 'gemini-helium-high',
        totals: { input: 20000, cacheRead: 180000, output: 4000, steps: 3 },
      }),
    });
    const j2 = await r2.json();
    assert.equal(j2.ok, true);
    assert.equal(j2.flushedCount, 2);

    const stateRes = await fetch(`http://127.0.0.1:${handle.port}/api/state`, {
      headers: { 'X-Sidecar-Token': 'ui-quota-tok' },
    });
    assert.equal(stateRes.status, 200);
    const stateBody = await stateRes.json();
    assert.equal(stateBody.quota.totalSamples, 2);
    const weekly = stateBody.quota.buckets.find((b) => b.bucketId === 'gemini-weekly');
    assert.equal(weekly.tokensPer1Pct, 204000);

    const cliOut = await runCli({
      argv: ['node', 'cli.mjs', 'quota', '--window', 'weekly', '--samples', 'true'],
      env: { PLUGIN_DATA: dir },
    });
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.buckets.length, 1);
    assert.equal(cliOut.buckets[0].bucketId, 'gemini-weekly');
    assert.equal(cliOut.samples.length, 1);

    const failOpen = await sampleQuotaBestEffort({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      client: {
        async retrieveUserQuotaSummary() {
          throw new Error('offline');
        },
      },
    });
    assert.deepEqual(failOpen, { recorded: false, flushedCount: 0 });
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota: sorts active gemini buckets ahead of untouched 3p buckets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-sort-'));
  try {
    const t0 = Date.parse('2026-12-28T12:00:00Z');
    const summaryWith3p = {
      groups: [
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '' },
          ],
        },
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: '2027-01-04T00:00:00Z' },
          ],
        },
      ],
    };
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: summaryWith3p,
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 0, cacheRead: 0, output: 0, steps: 0 },
      nowMs: t0,
    });
    recordQuotaSample({
      pluginDataDir: dir,
      accountKey: ACCT_A,
      quotaSummary: {
        groups: [
          summaryWith3p.groups[0],
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.84, resetTime: '2027-01-04T00:00:00Z' },
            ],
          },
        ],
      },
      conversationId: CONV_1,
      model: 'gemini-helium-high',
      totals: { input: 10000, cacheRead: 90000, output: 2000, steps: 1 },
      nowMs: t0 + 1000,
    });
    const out = summarizeQuotaSamples({ pluginDataDir: dir, accountKey: ACCT_A, window: 'weekly' });
    assert.equal(out.buckets[0].bucketId, 'gemini-weekly');
    assert.equal(out.buckets[1].bucketId, '3p-weekly');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
