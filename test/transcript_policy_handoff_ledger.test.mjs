import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { buildContinuationPrompt, buildHandoffMarkdown, writeHandoffFile } from '../src/handoff.mjs';
import { appendLedgerEntry, computeSavingsSummary, loadState, recordHandoffState } from '../src/ledger.mjs';
import { evaluateHandoff, shouldEmitFallbackReminder } from '../src/policy.mjs';
import { analyzeEntries, resolveEffectiveModel } from '../src/transcript.mjs';

test('transcript: extracts context tokens, cache hit rate, attachment state, and effective model', () => {
  const t0 = Date.parse('2026-12-26T10:00:00Z');
  const t1 = Date.parse('2026-12-26T10:05:00Z');
  const entries = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(t0).toISOString(),
      content: '<USER_REQUEST>\nCheck the build\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 20000,
      cache_read_tokens: 180000,
      output_tokens: 400,
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      created_at: new Date(t1).toISOString(),
      content: '<USER_REQUEST>\nInspect screenshot\n</USER_REQUEST>',
      media: [{ mime_type: 'image/png', uri: 'file:///img.png' }],
    },
  ];
  const m = analyzeEntries(entries, { nowMs: t1 + 10 * 60000 });
  assert.equal(m.plannerStepCount, 1);
  assert.equal(m.contextTokens, 200000);
  assert.equal(m.cacheHitRate, 0.9);
  assert.equal(m.lastModel, 'gemini-4-neon-high');
  assert.equal(m.idleMinutes, 15);
  assert.equal(m.latestUserInput?.hasAttachment, true);
  assert.equal(m.latestUserInput?.text, 'Inspect screenshot');

  assert.equal(resolveEffectiveModel({ stdinModelName: 'auto', lastTranscriptModel: 'gemini-4-neon-high' }), 'gemini-4-neon-high');
  assert.equal(resolveEffectiveModel({ stdinModelName: 'gemini-3.5-flash', lastTranscriptModel: 'gemini-4-neon-high' }), 'gemini-3.5-flash');
  assert.equal(resolveEffectiveModel({ stdinModelName: 'auto', lastTranscriptModel: 'auto' }), '');
});

test('policy: evaluates isolation guards, hot/cold thresholds, and cold stay-in-place anchor', () => {
  const convId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const baseNow = Date.parse('2026-12-26T12:00:00Z');
  const fiveMinAgo = baseNow - 5 * 60000;
  const sixtyMinAgo = baseNow - 60 * 60000;
  const emptyState = { handedOff: {}, handoffTargets: {}, reminded: {}, detectedLocale: '' };

  assert.equal(
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: 'bbbbbbbb-1111-2222-3333-444444444444',
      invocationNum: 0,
      lastUserInput: 'next',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'subagent',
  );

  const missingRootHot = evaluateHandoff({
    conversationId: convId,
    rootConversationId: '',
    invocationNum: 0,
    lastUserInput: 'continue',
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 3, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo },
    state: emptyState,
    nowMs: baseNow,
  });
  assert.equal(missingRootHot.shouldHandoff, true);
  assert.equal(missingRootHot.triggerType, 'hot');

  assert.equal(
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 1,
      lastUserInput: 'continue',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'mid_turn',
  );

  assert.equal(
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 0,
      lastUserInput: '/compact',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'slash_command',
  );

  assert.equal(
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 0,
      lastUserInput: 'check this image',
      hasAttachment: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'has_attachment',
  );

  assert.equal(
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 0,
      lastUserInput: 'small',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 2, contextTokens: 90000, lastAssistantTimestampMs: sixtyMinAgo },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'below_threshold',
  );

  assert.equal(
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 0,
      lastUserInput: 'healthy hot',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 5, contextTokens: 220000, lastAssistantTimestampMs: fiveMinAgo },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'below_threshold',
  );

  const coldTrigger = evaluateHandoff({
    conversationId: convId,
    rootConversationId: convId,
    invocationNum: 0,
    lastUserInput: 'resume after lunch',
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 5, contextTokens: 150000, lastAssistantTimestampMs: sixtyMinAgo },
    state: emptyState,
    nowMs: baseNow,
  });
  assert.equal(coldTrigger.shouldHandoff, true);
  assert.equal(coldTrigger.triggerType, 'cold');

  const stateAfterCold = {
    handedOff: { [convId]: { handedOffAt: baseNow, newConversationId: 'new-1' } },
    handoffTargets: { 'new-1': { fromConversationId: convId, createdAt: baseNow } },
    reminded: {},
    detectedLocale: '',
  };

  const stayOneMinLater = evaluateHandoff({
    conversationId: convId,
    rootConversationId: convId,
    invocationNum: 0,
    lastUserInput: 'staying in old window',
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 5, contextTokens: 150000, lastAssistantTimestampMs: sixtyMinAgo },
    state: stateAfterCold,
    nowMs: baseNow + 60000,
  });
  assert.equal(stayOneMinLater.shouldHandoff, false);
  assert.equal(stayOneMinLater.reason, 'already_handed_off_stay');

  const newColdCycle = evaluateHandoff({
    conversationId: convId,
    rootConversationId: convId,
    invocationNum: 0,
    lastUserInput: 'back after 46 minutes',
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 5, contextTokens: 150000, lastAssistantTimestampMs: sixtyMinAgo },
    state: stateAfterCold,
    nowMs: baseNow + 46 * 60000,
  });
  assert.equal(newColdCycle.shouldHandoff, true);
  assert.equal(newColdCycle.triggerType, 'cold');

  assert.equal(
    evaluateHandoff({
      conversationId: 'new-1',
      rootConversationId: 'new-1',
      invocationNum: 0,
      lastUserInput: 'first turn',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 0, contextTokens: 0, lastAssistantTimestampMs: 0 },
      state: stateAfterCold,
      nowMs: baseNow + 5000,
    }).reason,
    'handoff_target_first_turn',
  );

  assert.equal(
    shouldEmitFallbackReminder({
      conversationId: convId,
      lastAssistantTimestampMs: sixtyMinAgo,
      state: { reminded: { [convId]: { remindedAt: baseNow } } },
      coldIdleMinutes: 45,
      nowMs: baseNow + 60000,
    }),
    false,
  );
  assert.equal(
    shouldEmitFallbackReminder({
      conversationId: convId,
      lastAssistantTimestampMs: sixtyMinAgo,
      state: { reminded: { [convId]: { remindedAt: baseNow } } },
      coldIdleMinutes: 45,
      nowMs: baseNow + 46 * 60000,
    }),
    true,
  );
});

test('handoff: generates bounded zero-token handoff file and continuation prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-handoff-'));
  try {
    const convId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const entries = [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\nBuild plugin core\n</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE',
        response: 'Implemented config and policy modules.',
        tool_calls: [{ name: 'write_file', args: { Path: 'd:\\workspace\\src\\policy.mjs' } }],
      },
    ];
    const md = buildHandoffMarkdown({
      conversationId: convId,
      oldTitle: 'Plugin Build',
      triggerType: 'hot',
      contextTokens: 312000,
      idleMinutes: 4,
      entries,
      currentUserInput: 'Add unit tests next',
      nowIso: '2026-12-26T12:00:00.000Z',
    });
    assert.ok(md.includes('# Conversation Handoff'));
    assert.ok(md.includes('Build plugin core'));
    assert.ok(md.includes('d:\\workspace\\src\\policy.mjs'));
    assert.ok(md.includes('Add unit tests next'));
    assert.ok(md.length <= 6000);

    const outPath = writeHandoffFile({ pluginDataDir: dir, conversationId: convId, markdown: md });
    assert.equal(readFileSync(outPath, 'utf-8'), md);

    const prompt = buildContinuationPrompt({
      handoffPath: outPath,
      oldConversationId: convId,
      oldTitle: 'Plugin Build',
      currentUserInput: 'Add unit tests next',
    });
    assert.ok(prompt.includes(outPath));
    assert.ok(prompt.includes('Add unit tests next'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger: computes cold/hot counterfactual savings, net loss, and zero-step guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-ledger-'));
  try {
    assert.equal(computeSavingsSummary({ pluginDataDir: dir, readMetricsFn: () => null }).hasData, false);

    appendLedgerEntry(dir, {
      oldConversationId: 'old-1',
      newConversationId: 'new-zero',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
    });
    const zeroOnly = computeSavingsSummary({
      pluginDataDir: dir,
      readMetricsFn: () => ({ plannerSteps: [] }),
    });
    assert.equal(zeroOnly.hasData, false);
    assert.equal(Number.isNaN(zeroOnly.savedPct), false);

    appendLedgerEntry(dir, {
      oldConversationId: 'old-2',
      newConversationId: 'new-cold',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
    });
    const coldSummary = computeSavingsSummary({
      pluginDataDir: dir,
      readMetricsFn: (id) => (id === 'new-cold' ? {
        plannerSteps: [
          { inputTokens: 20000, cacheReadTokens: 0 },
          { inputTokens: 2000, cacheReadTokens: 20000 },
        ],
      } : { plannerSteps: [] }),
    });
    assert.equal(coldSummary.hasData, true);
    assert.equal(coldSummary.countedHandoffs, 1);
    assert.equal(coldSummary.totalBaseline, 220000);
    assert.equal(coldSummary.totalActual, 24000);
    assert.equal(coldSummary.savedTokens, 196000);
    assert.ok(coldSummary.savedPct > 89);

    const lossDir = mkdtempSync(join(tmpdir(), 'dynctx-loss-'));
    try {
      appendLedgerEntry(lossDir, {
        oldConversationId: 'old-hot',
        newConversationId: 'new-short-hot',
        triggerType: 'hot',
        oldContextTokens: 300000,
        idleMinutes: 2,
      });
      const lossSummary = computeSavingsSummary({
        pluginDataDir: lossDir,
        readMetricsFn: () => ({
          plannerSteps: [{ inputTokens: 45000, cacheReadTokens: 0 }],
        }),
      });
      assert.equal(lossSummary.hasData, true);
      assert.equal(lossSummary.totalBaseline, 30000);
      assert.equal(lossSummary.totalActual, 45000);
      assert.equal(lossSummary.savedTokens, -15000);
      assert.equal(lossSummary.savedPct, -50);
    } finally {
      rmSync(lossDir, { recursive: true, force: true });
    }

    recordHandoffState(dir, { oldConversationId: 'old-2', newConversationId: 'new-cold', nowMs: 123456 });
    const st = loadState(dir);
    assert.equal(st.handedOff['old-2'].handedOffAt, 123456);
    assert.equal(st.handoffTargets['new-cold'].fromConversationId, 'old-2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
