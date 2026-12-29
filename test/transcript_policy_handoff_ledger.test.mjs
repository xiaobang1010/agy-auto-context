import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  appendSegmentToChain,
  backupConversationAssets,
  enrichSegmentMetadata,
  extractCleanUserRequestText,
  extractSegmentTopic,
  formatChapterTitle,
  readChainSegments,
  stripContinuationTitle,
} from '../src/chain.mjs';
import { compactConversationWithModel, resolveCompactionModel } from '../src/compactor.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import {
  buildCompactTranscriptInput,
  buildContinuationPrompt,
  buildHandoffMarkdown,
  writeHandoffFile,
} from '../src/handoff.mjs';
import {
  appendLedgerEntry,
  clearInPlaceCompactPending,
  computeSavingsSummary,
  freezeConversationLedgerMetrics,
  loadState,
  markInPlaceCompactPending,
  recordHandoffState,
  resolveCacheReadWeight,
  resolveOutputWeight,
} from '../src/ledger.mjs';
import {
  evaluateHandoff,
  evaluatePostInvocationCompact,
  evaluateStopCompact,
  hasPendingSentCompact,
  IN_PLACE_COMPACT_PENDING_TTL_MS,
  shouldEmitFallbackReminder,
} from '../src/policy.mjs';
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

  const t2 = t1 + 60000;
  const postCheckpoint = analyzeEntries([
    ...entries,
    {
      step_index: 3,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: new Date(t2).toISOString(),
      input_tokens: 2500,
      cache_read_tokens: 198000,
      output_tokens: 4000,
    },
    {
      step_index: 4,
      type: 'USER_INPUT',
      created_at: new Date(t2 + 5000).toISOString(),
      content: '<USER_REQUEST>\nResend after checkpoint\n</USER_REQUEST>',
    },
  ], { nowMs: t2 + 10000 });
  assert.equal(postCheckpoint.checkpointCount, 1);
  assert.equal(postCheckpoint.lastCheckpointStepIndex, 3);
  assert.equal(postCheckpoint.hasFreshCheckpoint, true);
  assert.equal(postCheckpoint.contextTokens, 0);
  assert.ok(postCheckpoint.idleMinutes < 1);

  const midTurnMetrics = analyzeEntries([
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(t0).toISOString(),
      content: '<USER_REQUEST>\nRun check\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      input_tokens: 10000,
      cache_read_tokens: 310000,
      tool_calls: [{ name: 'run_command' }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: new Date(t0).toISOString(),
    },
  ], { nowMs: t0 + 5000 });
  assert.equal(midTurnMetrics.latestPlannerHasToolCalls, true);
  assert.equal(midTurnMetrics.hasRunningSteps, true);
  assert.equal(
    evaluatePostInvocationCompact({
      conversationId: 'conv-post-mid',
      config: DEFAULT_CONFIG,
      metrics: midTurnMetrics,
      state: { inPlaceCompacting: {}, internalHelpers: {} },
      nowMs: t0 + 5000,
    }).reason,
    'has_tool_calls',
  );
  assert.equal(
    evaluatePostInvocationCompact({
      conversationId: 'conv-post-run',
      config: DEFAULT_CONFIG,
      metrics: { ...midTurnMetrics, latestPlannerHasToolCalls: false },
      state: { inPlaceCompacting: {}, internalHelpers: {} },
      nowMs: t0 + 5000,
    }).reason,
    'running_steps',
  );
  assert.equal(
    evaluatePostInvocationCompact({
      conversationId: 'conv-post-ok',
      config: DEFAULT_CONFIG,
      metrics: { ...midTurnMetrics, latestPlannerHasToolCalls: false, hasRunningSteps: false },
      state: { inPlaceCompacting: {}, internalHelpers: {} },
      nowMs: t0 + 5000,
    }).shouldCompact,
    true,
  );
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

  const resolvableImgHot = evaluateHandoff({
    conversationId: convId,
    rootConversationId: convId,
    invocationNum: 0,
    lastUserInput: 'check this image',
    hasAttachment: true,
    attachmentPaths: ['C:/brain/conv/.user_uploaded/shot.png'],
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
    state: emptyState,
    nowMs: baseNow,
  });
  assert.equal(resolvableImgHot.shouldHandoff, true);
  assert.equal(resolvableImgHot.triggerType, 'hot');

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
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 0,
      lastUserInput: 'during compact',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
      state: { ...emptyState, inPlaceCompacting: { [convId]: baseNow - 5000 } },
      nowMs: baseNow,
    }).reason,
    'in_place_compacting',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).shouldCompact,
    true,
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'USER_CANCELED',
      fullyIdle: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'non_normal_stop',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: false,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'not_fully_idle',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      config: { ...DEFAULT_CONFIG, nativeCompact: false },
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'native_compact_disabled',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: true },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'fresh_checkpoint',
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
    evaluateHandoff({
      conversationId: convId,
      rootConversationId: convId,
      invocationNum: 0,
      lastUserInput: 'during compact',
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 3, contextTokens: 350000, lastAssistantTimestampMs: fiveMinAgo },
      state: { ...emptyState, inPlaceCompacting: { [convId]: baseNow - 5000 } },
      nowMs: baseNow,
    }).reason,
    'in_place_compacting',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).shouldCompact,
    true,
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'USER_CANCELED',
      fullyIdle: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'non_normal_stop',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: false,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'not_fully_idle',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      config: { ...DEFAULT_CONFIG, nativeCompact: false },
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: false },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'native_compact_disabled',
  );

  assert.equal(
    evaluateStopCompact({
      conversationId: convId,
      rootConversationId: convId,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      config: DEFAULT_CONFIG,
      metrics: { plannerStepCount: 4, contextTokens: 310000, lastAssistantTimestampMs: fiveMinAgo, hasFreshCheckpoint: true },
      state: emptyState,
      nowMs: baseNow,
    }).reason,
    'fresh_checkpoint',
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
      {
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nBuild plugin core\n</USER_REQUEST>',
        media: [{ mime_type: 'image/png', uri: 'file:///shot.png' }],
      },
      {
        type: 'PLANNER_RESPONSE',
        response: 'Implemented [ui.mjs](file:///workspace/src/ui.mjs)）：居中 and config modules.',
        tool_calls: [
          { name: 'write_file', args: { Path: 'd:\\workspace\\src\\policy.mjs' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: 'Audit edge cases' } },
        ],
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        content: 'Created At: 2026-12-26T10:00:00Z Completed At: 2026-12-26T10:00:01Z Showing lines 1-200 of 200\nconst rawDump = true;',
      },
      {
        type: 'GENERIC',
        status: 'ERROR',
        content: 'Created At: 2026-12-26T10:00:02Z Completed At: 2026-12-26T10:00:03Z Command exited with code 1\nAssertionError: mismatch',
      },
    ];
    const md = buildHandoffMarkdown({
      conversationId: convId,
      chainId: convId,
      chainPath: join(dir, 'chains', `${convId}.md`),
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
    const keyFilesSection = md.split('## Key Files')[1]?.split('## ')[0] || '';
    assert.ok(keyFilesSection.includes('/workspace/src/ui.mjs'));
    assert.equal(keyFilesSection.includes('）：居中'), false);
    assert.ok(md.includes('Add unit tests next'));
    assert.ok(md.length <= 6000);

    const compactInput = buildCompactTranscriptInput({
      entries,
      priorSummary: 'Prior summary context',
      preservedAssets: [{ relativePath: 'plan.md', fullPath: join(dir, 'chains', `${convId}_assets`, convId, 'plan.md') }],
      currentUserInput: 'Add unit tests next',
    });
    assert.ok(compactInput.includes('[PRIOR_COMPACTION_SUMMARY]'));
    assert.ok(compactInput.includes('[PRESERVED_ARTIFACTS_AND_UPLOADS]'));
    assert.ok(compactInput.includes('[ATTACHMENTS: 1 file(s)]'));
    assert.ok(compactInput.includes('[SUBAGENT] invoke_subagent(research / Code Reviewer: Audit edge cases)'));
    assert.ok(compactInput.includes('[TOOL_ERROR]'));
    assert.ok(compactInput.includes('AssertionError: mismatch'));
    assert.equal(compactInput.includes('const rawDump = true;'), false);
    assert.ok(compactInput.includes('Build plugin core'));
    assert.ok(compactInput.includes('write_file(d:\\workspace\\src\\policy.mjs)'));

    const outPath = writeHandoffFile({ pluginDataDir: dir, conversationId: convId, markdown: md });
    assert.equal(readFileSync(outPath, 'utf-8'), md);

    const chainFile = join(dir, 'chains', `${convId}.md`);
    const prompt = buildContinuationPrompt({
      handoffPath: outPath,
      chainPath: chainFile,
      oldConversationId: convId,
      oldTitle: 'Plugin Build',
      currentUserInput: 'Add unit tests next',
    });
    assert.ok(prompt.includes(outPath));
    assert.ok(prompt.includes(chainFile));
    assert.ok(prompt.includes('Add unit tests next'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chain and compactor: stitches multi-hop segments and always deletes ephemeral summarizer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-chain-'));
  try {
    const chainId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const seg2Id = 'bbbbbbbb-1111-2222-3333-444444444444';

    const first = appendSegmentToChain({
      pluginDataDir: dir,
      chainId,
      conversationId: chainId,
      title: 'Session One',
      triggerType: 'hot',
      contextTokens: 305000,
      entries: [
        { type: 'USER_INPUT', created_at: '2026-12-26T10:00:00Z', content: '<USER_REQUEST>\nFirst goal\n</USER_REQUEST>' },
        { type: 'PLANNER_RESPONSE', created_at: '2026-12-26T10:01:00Z', response: 'First result' },
      ],
      nowIso: '2026-12-26T10:02:00Z',
    });
    assert.equal(first.segmentCount, 1);

    const second = appendSegmentToChain({
      pluginDataDir: dir,
      chainId,
      conversationId: seg2Id,
      title: 'Session One (cont.)',
      triggerType: 'cold',
      contextTokens: 180000,
      entries: [
        { type: 'USER_INPUT', created_at: '2026-12-26T12:00:00Z', content: '<USER_REQUEST>\nSecond goal\n</USER_REQUEST>' },
        { type: 'PLANNER_RESPONSE', created_at: '2026-12-26T12:01:00Z', response: 'Second result' },
      ],
      nowIso: '2026-12-26T12:02:00Z',
    });
    assert.equal(second.segmentCount, 2);
    assert.equal(readChainSegments(dir, chainId).length, 2);

    const unifiedMd = readFileSync(second.markdownPath, 'utf-8');
    assert.ok(unifiedMd.includes('## Segment 1 · Session One'));
    assert.ok(unifiedMd.includes('First goal'));
    assert.ok(unifiedMd.includes('## Segment 2 · Session One (cont.)'));
    assert.ok(unifiedMd.includes('Second result'));

    const upserted = appendSegmentToChain({
      pluginDataDir: dir,
      chainId,
      conversationId: seg2Id,
      title: 'Session One (cont.)',
      triggerType: 'cold',
      contextTokens: 182000,
      entries: [
        { type: 'USER_INPUT', created_at: '2026-12-26T12:00:00Z', content: '<USER_REQUEST>\nSecond goal updated\n</USER_REQUEST>' },
      ],
      nowIso: '2026-12-26T12:03:00Z',
    });
    assert.equal(upserted.segmentCount, 2);
    assert.ok(readFileSync(upserted.markdownPath, 'utf-8').includes('Second goal updated'));

    const fakeAppData = join(dir, 'appdata');
    const brainConv = join(fakeAppData, 'brain', chainId);
    mkdirSync(join(brainConv, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(brainConv, '.user_uploaded'), { recursive: true });
    mkdirSync(join(brainConv, 'scratch'), { recursive: true });
    writeFileSync(join(brainConv, 'design.html'), '<h1>Design</h1>', 'utf-8');
    writeFileSync(join(brainConv, '.user_uploaded', 'shot.png'), 'pngbytes', 'utf-8');
    writeFileSync(join(brainConv, 'scratch', 'note.txt'), 'scratch', 'utf-8');
    writeFileSync(join(brainConv, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n', 'utf-8');

    const backed = backupConversationAssets({
      pluginDataDir: dir,
      chainId,
      conversationId: chainId,
      env: { ANTIGRAVITY_APP_DATA_DIR: fakeAppData },
    });
    assert.equal(backed.files.length, 3);
    assert.equal(existsSync(join(backed.assetsDir, 'design.html')), true);
    assert.equal(existsSync(join(backed.assetsDir, '.user_uploaded', 'shot.png')), true);
    assert.equal(existsSync(join(backed.assetsDir, 'scratch', 'note.txt')), true);
    assert.equal(existsSync(join(backed.assetsDir, '.system_generated')), false);
    assert.equal(existsSync(backed.transcriptPath), true);

    const deletedHelpers = [];
    let createdPayload = null;
    const mockClient = {
      async createConversation(payload) {
        createdPayload = payload;
        return { id: 'cccccccc-1111-2222-3333-444444444444' };
      },
      async getConversation(id) {
        return { id, state: { runState: 'RUN_STATE_IDLE' } };
      },
      async deleteConversation(id) {
        deletedHelpers.push(id);
        return {};
      },
    };

    assert.equal(resolveCompactionModel({ configuredModel: 'same', conversationModel: 'gemini-4-neon-high' }), 'gemini-4-neon-high');
    assert.equal(resolveCompactionModel({ configuredModel: 'claude-sonnet-5-5-medium', conversationModel: 'gemini-4-neon-high' }), 'claude-sonnet-5-5-medium');
    assert.equal(resolveCompactionModel({ configuredModel: 'local', conversationModel: 'gemini-4-neon-high' }), 'gemini-4-neon-high');

    const summaryText = '## 1. Core Goal & User Requirements\nFull compaction checkpoint covering all requirements, decisions, files, and next steps.';
    const res = await compactConversationWithModel({
      lsClient: mockClient,
      entries: [{ type: 'USER_INPUT', content: '<USER_REQUEST>\nKeep quality aligned\n</USER_REQUEST>' }],
      oldTitle: 'Quality Test',
      locale: 'zh-CN',
      configuredModel: 'claude-sonnet-5-5-medium',
      pollIntervalMs: 10,
      timeoutMs: 2000,
      readHelperReplyFn: () => ({ text: summaryText, usage: { inputTokens: 12000 } }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.model, 'claude-sonnet-5-5-medium');
    assert.equal(res.summary, summaryText);
    assert.equal(createdPayload.projectId, undefined);
    assert.deepEqual(deletedHelpers, ['cccccccc-1111-2222-3333-444444444444']);

    const failDeleted = [];
    const failingClient = {
      async createConversation() {
        return { id: 'dddddddd-1111-2222-3333-444444444444' };
      },
      async getConversation() {
        throw new Error('boom');
      },
      async deleteConversation(id) {
        failDeleted.push(id);
      },
    };
    const failRes = await compactConversationWithModel({
      lsClient: failingClient,
      entries: [{ type: 'USER_INPUT', content: 'Test failure cleanup' }],
      configuredModel: 'flash',
      pollIntervalMs: 10,
      timeoutMs: 500,
    });
    assert.equal(failRes.ok, false);
    assert.deepEqual(failDeleted, ['dddddddd-1111-2222-3333-444444444444']);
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
    assert.equal(coldSummary.totalBaseline, 222000);
    assert.equal(coldSummary.totalActual, 24000);
    assert.equal(coldSummary.savedTokens, 198000);
    assert.equal(coldSummary.quotaMultiplier, 9.25);
    assert.ok(coldSummary.savedPct > 89);

    const froze = freezeConversationLedgerMetrics(dir, 'new-cold', {
      plannerSteps: [
        { inputTokens: 20000, cacheReadTokens: 0 },
        { inputTokens: 2000, cacheReadTokens: 20000 },
      ],
    });
    assert.equal(froze, true);
    const frozenSummary = computeSavingsSummary({
      pluginDataDir: dir,
      readMetricsFn: () => null,
    });
    assert.equal(frozenSummary.hasData, true);
    assert.equal(frozenSummary.totalActual, 24000);
    assert.equal(frozenSummary.totalBaseline, 222000);
    assert.equal(frozenSummary.savedTokens, 198000);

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
        readMetricsFn: (id) => (id === 'new-short-hot'
          ? { plannerSteps: [{ inputTokens: 45000, cacheReadTokens: 0 }] }
          : null),
      });
      assert.equal(lossSummary.hasData, true);
      assert.equal(lossSummary.totalBaseline, 30000);
      assert.equal(lossSummary.totalActual, 45000);
      assert.equal(lossSummary.savedTokens, -15000);
      assert.equal(lossSummary.savedPct, -50);
      assert.equal(lossSummary.quotaMultiplier, 0.67);
    } finally {
      rmSync(lossDir, { recursive: true, force: true });
    }

    recordHandoffState(dir, { oldConversationId: 'old-2', newConversationId: 'new-cold', nowMs: 123456 });
    const st = loadState(dir);
    assert.equal(st.handedOff['old-2'].handedOffAt, 123456);
    assert.equal(st.handoffTargets['new-cold'].fromConversationId, 'old-2');

    const inPlaceDir = mkdtempSync(join(tmpdir(), 'dynctx-inplace-ledger-'));
    try {
      appendLedgerEntry(inPlaceDir, {
        oldConversationId: 'conv-in-place',
        newConversationId: 'conv-in-place',
        mode: 'in_place',
        afterStepIndex: 20,
        triggerType: 'hot',
        oldContextTokens: 300000,
        idleMinutes: 2,
      });
      const inPlaceSummary = computeSavingsSummary({
        pluginDataDir: inPlaceDir,
        conversationId: 'conv-in-place',
        readMetricsFn: () => ({
          checkpoints: [
            { stepIndex: 20, inputTokens: 3000, cacheReadTokens: 300000, outputTokens: 2000 },
          ],
          plannerSteps: [
            { stepIndex: 18, inputTokens: 10000, cacheReadTokens: 290000 },
            { stepIndex: 22, inputTokens: 20000, cacheReadTokens: 0 },
            { stepIndex: 24, inputTokens: 2000, cacheReadTokens: 20000 },
          ],
        }),
      });
      assert.equal(inPlaceSummary.hasData, true);
      assert.equal(inPlaceSummary.countedHandoffs, 1);
      assert.equal(inPlaceSummary.totalBaseline, 101000);
      assert.equal(inPlaceSummary.totalActual, 108000);
      assert.equal(inPlaceSummary.savedTokens, -7000);

      const unrelatedSummary = computeSavingsSummary({
        pluginDataDir: inPlaceDir,
        conversationId: 'conv-never-used',
        readMetricsFn: () => ({
          plannerSteps: [{ stepIndex: 1, inputTokens: 10000, cacheReadTokens: 50000 }],
        }),
      });
      assert.equal(unrelatedSummary.hasData, false);
    } finally {
      rmSync(inPlaceDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger: includes model-specific output weights in savings, multiplier, and frozen snapshots', () => {
  assert.equal(resolveOutputWeight('gemini-helium-high'), 6);
  assert.equal(resolveOutputWeight('gemini-4-neon-high'), 6);
  assert.equal(resolveOutputWeight('claude-opus-4-6'), 5);
  assert.equal(resolveOutputWeight(''), 6);

  const dir = mkdtempSync(join(tmpdir(), 'dynctx-output-weight-'));
  try {
    appendLedgerEntry(dir, {
      oldConversationId: 'old-out',
      newConversationId: 'new-out',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
    });
    const metrics = {
      plannerSteps: [
        { stepIndex: 1, model: 'gemini-helium-high', inputTokens: 20000, cacheReadTokens: 0, outputTokens: 5000 },
        { stepIndex: 2, model: 'gemini-helium-high', inputTokens: 2000, cacheReadTokens: 20000, outputTokens: 5000 },
      ],
    };
    const live = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: 'new-out',
      readMetricsFn: (id) => (id === 'new-out' ? metrics : null),
    });
    assert.equal(live.hasData, true);
    assert.equal(live.totalActual, 83000);
    assert.equal(live.totalBaseline, 272000);
    assert.equal(live.savedTokens, 189000);
    assert.equal(live.quotaMultiplier, 3.28);

    assert.equal(freezeConversationLedgerMetrics(dir, 'new-out', metrics), true);
    const frozen = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: 'new-out',
      readMetricsFn: () => null,
    });
    assert.equal(frozen.totalActual, 83000);
    assert.equal(frozen.totalBaseline, 272000);
    assert.equal(frozen.savedTokens, 189000);
    assert.equal(frozen.quotaMultiplier, 3.28);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('policy & ledger: blocks duplicate compact while sent command is pending until checkpoint advances or TTL expires', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-pending-sent-'));
  try {
    const convId = 'cccccccc-1111-2222-3333-444444444444';
    const baseNow = Date.parse('2026-12-27T09:37:00Z');
    const twoMinAgo = baseNow - 2 * 60000;

    markInPlaceCompactPending(dir, convId, { baselineCheckpointCount: 3, nowMs: baseNow });
    const state = loadState(dir);
    assert.deepEqual(state.inPlaceCompactPending[convId], {
      sentAt: baseNow,
      baselineCheckpointCount: 3,
    });

    assert.equal(
      hasPendingSentCompact({ state, conversationId: convId, checkpointCount: 3, nowMs: baseNow + 4 * 60000 }),
      true,
    );
    assert.equal(
      evaluatePostInvocationCompact({
        conversationId: convId,
        rootConversationId: convId,
        config: DEFAULT_CONFIG,
        metrics: {
          plannerStepCount: 10,
          contextTokens: 320000,
          lastAssistantTimestampMs: twoMinAgo,
          hasFreshCheckpoint: false,
          checkpointCount: 3,
          latestPlannerHasToolCalls: false,
          hasRunningSteps: false,
        },
        state,
        nowMs: baseNow + 4 * 60000,
      }).reason,
      'compact_already_sent',
    );

    assert.equal(
      evaluateStopCompact({
        conversationId: convId,
        rootConversationId: convId,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        config: DEFAULT_CONFIG,
        metrics: {
          plannerStepCount: 15,
          contextTokens: 310000,
          lastAssistantTimestampMs: baseNow + 10 * 60000,
          hasFreshCheckpoint: false,
          checkpointCount: 4,
        },
        state,
        nowMs: baseNow + 12 * 60000,
      }).shouldCompact,
      true,
    );

    assert.equal(
      hasPendingSentCompact({
        state,
        conversationId: convId,
        checkpointCount: 3,
        nowMs: baseNow + IN_PLACE_COMPACT_PENDING_TTL_MS + 1000,
      }),
      false,
    );

    clearInPlaceCompactPending(dir, convId);
    assert.equal(loadState(dir).inPlaceCompactPending[convId], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger: accumulates savings across multi-hop cold jumps, in-place compacts, per-window freeze, backup logs, and branch isolation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-chain-savings-'));
  try {
    const seg1 = '11111111-aaaa-bbbb-cccc-000000000001';
    const seg2 = '11111111-aaaa-bbbb-cccc-000000000002';
    const seg3 = '11111111-aaaa-bbbb-cccc-000000000003';
    const seg4 = '11111111-aaaa-bbbb-cccc-000000000004';
    const sibling = '11111111-aaaa-bbbb-cccc-000000000099';

    appendLedgerEntry(dir, {
      oldConversationId: seg1,
      newConversationId: seg1,
      mode: 'in_place',
      afterStepIndex: 10,
      triggerType: 'hot',
      oldContextTokens: 300000,
      compactionCostTokens: 30000,
      createdAt: 1000,
    });
    appendLedgerEntry(dir, {
      oldConversationId: seg1,
      newConversationId: seg2,
      chainId: seg1,
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
      createdAt: 2000,
    });
    recordHandoffState(dir, {
      oldConversationId: seg1,
      newConversationId: seg2,
      chainId: seg1,
      segmentCount: 1,
      nowMs: 2000,
    });
    appendLedgerEntry(dir, {
      oldConversationId: seg1,
      newConversationId: sibling,
      chainId: seg1,
      triggerType: 'cold',
      oldContextTokens: 250000,
      idleMinutes: 90,
      createdAt: 2500,
    });
    appendLedgerEntry(dir, {
      oldConversationId: seg2,
      newConversationId: seg3,
      chainId: seg1,
      triggerType: 'cold',
      oldContextTokens: 220000,
      idleMinutes: 50,
      createdAt: 3000,
    });
    recordHandoffState(dir, {
      oldConversationId: seg2,
      newConversationId: seg3,
      chainId: seg1,
      segmentCount: 2,
      nowMs: 3000,
    });
    appendLedgerEntry(dir, {
      oldConversationId: seg3,
      newConversationId: seg3,
      mode: 'in_place',
      afterStepIndex: 50,
      triggerType: 'hot',
      oldContextTokens: 320000,
      compactionCostTokens: 35000,
      createdAt: 4000,
    });
    appendLedgerEntry(dir, {
      oldConversationId: seg3,
      newConversationId: seg4,
      chainId: seg1,
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 55,
      createdAt: 5000,
    });
    recordHandoffState(dir, {
      oldConversationId: seg3,
      newConversationId: seg4,
      chainId: seg1,
      segmentCount: 3,
      nowMs: 5000,
    });

    const metricsByConv = {
      [seg1]: {
        checkpoints: [{ stepIndex: 10, inputTokens: 3000, cacheReadTokens: 270000 }],
        plannerSteps: [
          { stepIndex: 5, inputTokens: 10000, cacheReadTokens: 280000 },
          { stepIndex: 12, inputTokens: 30000, cacheReadTokens: 0 },
          { stepIndex: 14, inputTokens: 10000, cacheReadTokens: 30000 },
          { stepIndex: 16, inputTokens: 10000, cacheReadTokens: 40000 },
        ],
      },
      [seg2]: {
        plannerSteps: [
          { stepIndex: 1, inputTokens: 20000, cacheReadTokens: 0 },
          { stepIndex: 2, inputTokens: 100000, cacheReadTokens: 20000 },
          { stepIndex: 3, inputTokens: 100000, cacheReadTokens: 120000 },
        ],
      },
      [seg3]: {
        checkpoints: [
          { stepIndex: 50, inputTokens: 3000, cacheReadTokens: 320000 },
          { stepIndex: 80, inputTokens: 200000, cacheReadTokens: 0 },
        ],
        plannerSteps: [
          { stepIndex: 1, inputTokens: 20000, cacheReadTokens: 0 },
          { stepIndex: 2, inputTokens: 5000, cacheReadTokens: 20000 },
          { stepIndex: 52, inputTokens: 20000, cacheReadTokens: 0 },
          { stepIndex: 54, inputTokens: 5000, cacheReadTokens: 20000 },
          { stepIndex: 82, inputTokens: 25000, cacheReadTokens: 0 },
        ],
      },
      [seg4]: {
        plannerSteps: [
          { stepIndex: 1, inputTokens: 20000, cacheReadTokens: 0 },
        ],
      },
      [sibling]: {
        plannerSteps: [
          { stepIndex: 1, inputTokens: 15000, cacheReadTokens: 0 },
        ],
      },
    };

    const seg2Summary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: seg2,
      readMetricsFn: (id) => metricsByConv[id] || null,
    });
    assert.equal(seg2Summary.countedHandoffs, 2);
    assert.ok(seg2Summary.savedTokens > 200000);

    const seg4Summary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: seg4,
      readMetricsFn: (id) => metricsByConv[id] || null,
    });
    assert.equal(seg4Summary.countedHandoffs, 5);

    const seg1Saved = 111000 - 87000;
    const seg2Saved = 659800 - 234000;
    const seg3ColdSaved = 151300 - 27000;
    const seg3InPlaceSaved = 175600 - 287000;
    const seg4Saved = 143000 - 20000;
    const expectedTotalSaved = seg1Saved + seg2Saved + seg3ColdSaved + seg3InPlaceSaved + seg4Saved;
    assert.equal(seg4Summary.savedTokens, expectedTotalSaved);

    const seg4ZeroSteps = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: seg4,
      readMetricsFn: (id) => (id === seg4 ? { plannerSteps: [] } : (metricsByConv[id] || null)),
    });
    assert.equal(seg4ZeroSteps.hasData, true);
    assert.equal(seg4ZeroSteps.countedHandoffs, 4);
    assert.equal(seg4ZeroSteps.savedTokens, expectedTotalSaved - seg4Saved);

    freezeConversationLedgerMetrics(dir, seg1, metricsByConv[seg1]);
    freezeConversationLedgerMetrics(dir, seg2, metricsByConv[seg2]);
    freezeConversationLedgerMetrics(dir, seg3, metricsByConv[seg3]);
    const frozenSeg4Summary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: seg4,
      readMetricsFn: (id) => (id === seg4 ? metricsByConv[seg4] : null),
    });
    assert.equal(frozenSeg4Summary.countedHandoffs, 5);
    assert.ok(frozenSeg4Summary.savedTokens > 0);
    assert.equal(frozenSeg4Summary.totalActual, 655000);

    const siblingSummary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: sibling,
      readMetricsFn: (id) => metricsByConv[id] || null,
    });
    assert.equal(siblingSummary.countedHandoffs, 2);
    assert.equal(siblingSummary.savedTokens, seg1Saved + (320000 - 15000));

    const backupDir = join(dir, 'chains', `${seg1}_assets`, seg2, 'logs');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(
      join(backupDir, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 20000, cache_read_tokens: 0 }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 100000, cache_read_tokens: 20000 }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 100000, cache_read_tokens: 120000 }),
      ].join('\n')}\n`,
      'utf-8',
    );
    const emptyAppData = join(dir, 'empty-appdata');
    const backupReadSummary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: seg2,
      env: { ANTIGRAVITY_APP_DATA_DIR: emptyAppData },
    });
    assert.equal(backupReadSummary.countedHandoffs, 2);
    assert.equal(backupReadSummary.savedTokens, 24000 + (570000 - 234000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript and ledger: detects cache reset and prices mid-session full misses at 1.0x prefix weight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cache-miss-'));
  try {
    const t0 = Date.parse('2026-12-27T10:00:00Z');
    const entries = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 100,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 10000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 2000,
        cache_read_tokens: 22000,
        output_tokens: 100,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 70000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 26000,
        cache_read_tokens: 0,
        output_tokens: 100,
      },
    ];
    const metrics = analyzeEntries(entries, { nowMs: t0 + 80000 });
    assert.equal(metrics.latestCacheReset, true);
    assert.equal(metrics.latestCacheHitRate, 0);

    const afterCp = analyzeEntries([
      ...entries.slice(0, 2),
      { step_index: 3, type: 'CHECKPOINT', status: 'DONE', created_at: new Date(t0 + 20000).toISOString() },
      { ...entries[2], step_index: 4 },
    ], { nowMs: t0 + 80000 });
    assert.equal(afterCp.latestCacheReset, false);

    appendLedgerEntry(dir, {
      oldConversationId: 'old-miss',
      newConversationId: 'new-miss',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
      createdAt: t0,
    });
    const expectedSaved = (200000 - 20000) + ((4000 + 0.05 * 200000) - (2000 + 0.05 * 22000)) + (206000 - 26000);
    const liveSummary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: 'new-miss',
      readMetricsFn: (id) => (id === 'new-miss' ? metrics : null),
    });
    assert.equal(liveSummary.savedTokens, expectedSaved);

    freezeConversationLedgerMetrics(dir, 'new-miss', metrics);
    const frozenSummary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: 'new-miss',
      readMetricsFn: () => null,
    });
    const avoidedPrefix = 200000 - 20000;
    assert.equal(frozenSummary.savedTokens, (200000 - 20000) + 0.05 * avoidedPrefix + 1.0 * avoidedPrefix);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger: applies model-aware cache read weights for Gemini 4 vs Claude', () => {
  assert.equal(resolveCacheReadWeight('gemini-4-neon-high'), 0.05);
  assert.equal(resolveCacheReadWeight('gemini-helium-high'), 0.05);
  assert.equal(resolveCacheReadWeight('gemini-4-carbon-medium'), 0.05);
  assert.equal(resolveCacheReadWeight('claude-opus-5-5'), 0.1);
  assert.equal(resolveCacheReadWeight('claude-sonnet-5-5'), 0.1);
  assert.equal(resolveCacheReadWeight(''), 0.1);

  const dir = mkdtempSync(join(tmpdir(), 'agy-ac-model-weight-'));
  try {
    appendLedgerEntry(dir, {
      oldConversationId: 'conv-g4',
      newConversationId: 'conv-g4',
      mode: 'in_place',
      afterStepIndex: 10,
      triggerType: 'hot',
      oldContextTokens: 320000,
      compactionCostTokens: 35000,
      createdAt: 1000,
    });
    const g4Metrics = {
      checkpoints: [{ stepIndex: 10, inputTokens: 3000, cacheReadTokens: 320000 }],
      plannerSteps: [
        { stepIndex: 11, model: 'gemini-helium-high', inputTokens: 20000, cacheReadTokens: 0 },
        { stepIndex: 12, model: 'gemini-helium-high', inputTokens: 2000, cacheReadTokens: 22000 },
        { stepIndex: 13, model: 'gemini-helium-high', inputTokens: 2000, cacheReadTokens: 24000 },
      ],
    };
    const g4Summary = computeSavingsSummary({
      pluginDataDir: dir,
      conversationId: 'conv-g4',
      readMetricsFn: () => g4Metrics,
    });
    const expectedCompCost = 3000 + 0.05 * 320000;
    const expectedG4Saved = (0.05 * 320000 - 20000)
      + ((4000 + 0.05 * 320000) - (2000 + 0.05 * 22000))
      + ((2000 + 0.05 * 324000) - (2000 + 0.05 * 24000))
      - expectedCompCost;
    assert.equal(g4Summary.savedTokens, expectedG4Saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger: replays fixed 512K native auto-compaction for hot and cold paths', () => {
  const hotDir = mkdtempSync(join(tmpdir(), 'agy-512k-hot-'));
  const coldDir = mkdtempSync(join(tmpdir(), 'agy-512k-cold-'));
  try {
    appendLedgerEntry(hotDir, {
      oldConversationId: 'hot-conv',
      newConversationId: 'hot-conv',
      mode: 'in_place',
      afterStepIndex: 10,
      triggerType: 'hot',
      oldContextTokens: 480000,
      compactionCostTokens: 20000,
      createdAt: 1000,
    });
    const hotSummary = computeSavingsSummary({
      pluginDataDir: hotDir,
      conversationId: 'hot-conv',
      readMetricsFn: () => ({
        plannerSteps: [
          { stepIndex: 11, model: 'gemini-helium-high', inputTokens: 20000, cacheReadTokens: 0, outputTokens: 0 },
          { stepIndex: 12, model: 'gemini-helium-high', inputTokens: 40000, cacheReadTokens: 20000, outputTokens: 0 },
          { stepIndex: 13, model: 'gemini-helium-high', inputTokens: 5000, cacheReadTokens: 60000, outputTokens: 0 },
        ],
      }),
    });
    const hotStep1Base = 0.05 * 480000;
    const hotCompCost = 2800 + 0.05 * 480000 + 6 * 5000;
    const hotStep2Base = hotCompCost + (33000 + 40000);
    const hotStep3Base = 5000 + 0.05 * 73000;
    assert.equal(hotSummary.totalBaseline, hotStep1Base + hotStep2Base + hotStep3Base);
    assert.equal(hotSummary.totalActual, 20000 + 41000 + 8000 + 20000);

    appendLedgerEntry(coldDir, {
      oldConversationId: 'cold-old',
      newConversationId: 'cold-new',
      triggerType: 'cold',
      oldContextTokens: 512000,
      idleMinutes: 60,
      createdAt: 1000,
    });
    const coldSummary = computeSavingsSummary({
      pluginDataDir: coldDir,
      conversationId: 'cold-new',
      readMetricsFn: (id) => (id === 'cold-new'
        ? {
          plannerSteps: [
            { stepIndex: 1, model: 'gemini-helium-high', inputTokens: 20000, cacheReadTokens: 0, outputTokens: 0 },
            { stepIndex: 2, model: 'gemini-helium-high', inputTokens: 5000, cacheReadTokens: 20000, outputTokens: 0 },
          ],
        }
        : null),
    });
    const coldCompCost = 512000 + 2800 + 6 * 7000;
    const coldStep1Base = coldCompCost + 33000;
    const coldStep2Base = 5000 + 0.05 * 33000;
    assert.equal(coldSummary.totalBaseline, coldStep1Base + coldStep2Base);
    assert.equal(coldSummary.totalActual, 20000 + 6000);
  } finally {
    rmSync(hotDir, { recursive: true, force: true });
    rmSync(coldDir, { recursive: true, force: true });
  }
});

test('ledger: includes active root pre-trigger ramp-up once and excludes pre-plugin dormant roots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rampup-'));
  try {
    const tPlugin = Date.parse('2026-12-27T10:00:00Z');
    appendLedgerEntry(dir, {
      oldConversationId: 'active-root',
      newConversationId: 'active-child',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
      createdAt: tPlugin,
    });
    appendLedgerEntry(dir, {
      oldConversationId: 'ancient-root',
      newConversationId: 'ancient-child',
      triggerType: 'cold',
      oldContextTokens: 200000,
      idleMinutes: 60,
      createdAt: tPlugin + 1000,
    });
    const metricsMap = {
      'active-root': {
        plannerSteps: [
          { stepIndex: 1, timestampMs: tPlugin - 3600000, model: 'gemini-helium-high', inputTokens: 50000, cacheReadTokens: 0, outputTokens: 0 },
        ],
      },
      'active-child': {
        plannerSteps: [
          { stepIndex: 1, timestampMs: tPlugin + 5000, model: 'gemini-helium-high', inputTokens: 20000, cacheReadTokens: 0, outputTokens: 0 },
        ],
      },
      'ancient-root': {
        plannerSteps: [
          { stepIndex: 1, timestampMs: tPlugin - 48 * 3600000, model: 'gemini-helium-high', inputTokens: 900000, cacheReadTokens: 0, outputTokens: 0 },
        ],
      },
      'ancient-child': {
        plannerSteps: [
          { stepIndex: 1, timestampMs: tPlugin + 6000, model: 'gemini-helium-high', inputTokens: 20000, cacheReadTokens: 0, outputTokens: 0 },
        ],
      },
    };
    const s = computeSavingsSummary({
      pluginDataDir: dir,
      readMetricsFn: (id) => metricsMap[id] || null,
    });
    assert.equal(s.countedHandoffs, 2);
    assert.equal(s.totalBaseline, 50000 + 200000 + 200000);
    assert.equal(s.totalActual, 50000 + 20000 + 20000);
    assert.equal(s.savedTokens, 360000);
    assert.equal(s.quotaMultiplier, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chain: extracts chapter topics from handoff prompts and enriches legacy segments cleanly', () => {
  assert.equal(stripContinuationTitle('动态上下文插件开发（续）'), '动态上下文插件开发');
  assert.equal(stripContinuationTitle('动态上下文插件开发 · #08 · 12/28 · 额度校准'), '动态上下文插件开发');
  assert.equal(stripContinuationTitle('Project Alpha (cont.) (cont.)'), 'Project Alpha');

  const handoffPrompt = '@[conversation:"动态上下文插件开发（续）"]\nConversation ID: aaa\nTranscript (compact): C:/x.jsonl\n\n---\n\n我已经合入了。请排查真实周额度倍率为什么偏低';
  assert.equal(extractCleanUserRequestText(handoffPrompt), '我已经合入了。请排查真实周额度倍率为什么偏低');

  const topic = extractSegmentTopic([
    { role: 'user', text: '/compact' },
    { role: 'user', text: '可以' },
    { role: 'user', text: handoffPrompt },
  ]);
  assert.equal(topic, '请排查真实周额度倍率为什么偏低');

  const chapter = formatChapterTitle({
    baseTitle: '动态上下文插件开发（续）',
    segmentIndex: 10,
    dateKey: '2026-12-29',
    topic,
  });
  assert.equal(chapter, '动态上下文插件开发 · #10 · 12/29 · 请排查真实周额度倍率为什么偏低');

  const legacyMeta = enrichSegmentMetadata(
    {
      conversationId: 'seg-legacy',
      title: '达尔文ADE开发（续）',
      recordedAt: '2026-12-28T06:00:00.000Z',
      items: [
        { role: 'user', timestamp: '2026-12-28T05:30:00.000Z', text: '嗯嗯可以，帮我设计宿主路由和权限边界' },
        { role: 'assistant', timestamp: '2026-12-28T05:31:00.000Z', text: '好的' },
        { role: 'user', timestamp: '2026-12-28T05:45:00.000Z', text: '继续' },
      ],
    },
    3,
    '',
  );
  assert.equal(legacyMeta.segmentIndex, 3);
  assert.equal(legacyMeta.turnCount, 2);
  assert.equal(legacyMeta.dateKey, '2026-12-28');
  assert.equal(legacyMeta.shortDate, '12/28');
  assert.equal(legacyMeta.topic, '帮我设计宿主路由和权限边界');
  assert.equal(legacyMeta.chapterTitle, '达尔文ADE开发 · #03 · 12/28 · 帮我设计宿主路由和权限边界');
});
