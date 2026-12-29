import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appendSegmentToChain } from '../src/chain.mjs';
import { runCli } from '../src/cli.mjs';
import { loadConfig, saveConfig } from '../src/config.mjs';
import { launchNativeCompact } from '../src/desktop_compact.mjs';
import { runPreInvocationHook } from '../src/hook.mjs';
import { appendLedgerEntry, clearPendingCleanup, loadState, recordHandoffState } from '../src/ledger.mjs';
import { createConversationClient, extractAvailableModels, HIDDEN_MENTION_TAG } from '../src/ls_client.mjs';
import { runPostInvocationHook } from '../src/post_hook.mjs';
import {
  backfillArchivedChapterTitles,
  backfillArchivedMentionTags,
  bridgeInfoPath,
  hasActiveDescendantConversation,
  startSidecar,
} from '../src/sidecar.mjs';
import { runStopHook } from '../src/stop_hook.mjs';

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function writeSampleTranscript(appDataDir, convId, { contextInput = 312000, cacheRead = 0, tsIso, model = 'gemini-4-neon-high' }) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: tsIso,
      content: '<USER_REQUEST>\nRefactor layout\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: tsIso,
      model,
      input_tokens: contextInput,
      cache_read_tokens: cacheRead,
      output_tokens: 300,
      response: 'Updated layout components.',
    }),
  ];
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf-8');
  return filePath;
}

test('sidecar: enforces dual-token auth, SafeContentFrame HTML, locale sync, and clean shutdown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-sidecar-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '11111111-1111-1111-1111-111111111111';
  const uiToken = 'ui-secret-token-123456';
  const tsIso = new Date(Date.now() - 8 * 60000).toISOString();
  writeSampleTranscript(appData, convId, { contextInput: 12000, cacheRead: 180000, tsIso });

  const createCalls = [];
  const archiveCalls = [];
  const deleteCalls = [];
  let userStatusCalls = 0;
  const mockLsClient = {
    async getAuthStatus() {
      return { hasValidAuth: true, sessionGeneration: 'gen-1' };
    },
    async getUserStatus() {
      userStatusCalls += 1;
      return {
        email: 'user@example.com',
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: 'Claude Sonnet 5.5 (Medium)', modelId: 'claude-sonnet-5-5-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M404' } },
            { label: 'Disabled Model', modelId: 'disabled-model', disabled: true },
            { label: 'Gemini Neon (High)', modelId: 'gemini-4-neon-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
            { label: 'Legacy Placeholder', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M999' } },
          ],
          clientModelSorts: [
            { name: 'Recommended', groups: [{ modelLabels: ['Gemini Neon (High)', 'Claude Sonnet 5.5 (Medium)'] }] },
          ],
        },
      };
    },
    async getConversation(id) {
      if (id === '99999999-9999-9999-9999-999999999999') {
        return { id, state: { runState: 'RUN_STATE_IDLE' } };
      }
      return {
        id,
        metadata: { projectId: 'proj-1', environmentId: 'env-1' },
        annotations: { title: 'DarwinADE 桌面壳' },
      };
    },
    async createConversation(payload) {
      createCalls.push(payload);
      if (Array.isArray(payload.tags) && payload.tags.includes('dynamic-context-summarizer')) {
        return { id: '99999999-9999-9999-9999-999999999999' };
      }
      return { id: '22222222-2222-2222-2222-222222222222' };
    },
    async archiveConversation(id, opts) {
      archiveCalls.push({ id, opts });
      return {};
    },
    async deleteConversation(id) {
      deleteCalls.push(id);
      return {};
    },
  };

  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
  const handle = await startSidecar({
    port: 0,
    uiToken,
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    compactorOptions: {
      pollIntervalMs: 10,
      timeoutMs: 2000,
      readHelperReplyFn: () => ({
        text: '## 1. Core Goal & User Requirements\nRefactor layout components cleanly with full context preserved across sessions.',
        usage: { inputTokens: 8000 },
      }),
    },
    registerSignals: false,
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;
    assert.equal(existsSync(bridgeInfoPath(pluginData)), true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.equal(html.includes('tailwindcss'), false);
    assert.equal(html.includes('cdn.'), false);
    assert.equal(html.includes('__ANTIGRAVITY_SIDECAR_CONFIG__'), true);
    assert.equal(html.includes('__ANTIGRAVITY_SIDECAR_SEARCH__'), true);
    assert.equal(html.includes('id="hero-card" class="card hero hidden"'), true);
    assert.equal(html.includes('noActiveSession'), true);
    assert.equal(html.includes('visibilitychange'), true);
    assert.equal(html.includes('beforeunload'), true);
    assert.equal(html.includes('btn-hist-sort'), true);
    assert.equal(html.includes('btn-hist-expand'), true);
    assert.equal(html.includes('buildSegmentCitation'), true);
    assert.equal(html.includes('value="flash"'), false);
    assert.equal(html.includes('value="pro"'), false);
    assert.equal(html.includes('value="flash_lite"'), false);
    assert.equal(html.includes('value="local"'), false);
    assert.equal(html.includes('本地规则'), false);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch && scriptMatch[1]);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.equal(html.includes('agy-auto-context'), false);
    assert.equal(html.includes('上下文省流'), false);
    assert.equal(html.includes('阈值设置'), false);
    assert.equal(EMOJI_RE.test(html), false);

    assert.equal((await fetch(`${base}/api/state?conversationId=${convId}`)).status, 401);
    assert.equal((await fetch(`${base}/api/state?conversationId=${convId}`, {
      headers: { 'X-Sidecar-Token': handle.bridgeToken },
    })).status, 401);

    const stateRes = await fetch(`${base}/api/state?conversationId=${convId}&locale=zh-CN`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.locale, 'zh-CN');
    assert.deepEqual(stateJson.availableModels, [
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
      { id: 'MODEL_PLACEHOLDER_M999', label: 'Legacy Placeholder' },
    ]);
    assert.equal(userStatusCalls, 2);
    assert.deepEqual(
      extractAvailableModels({ cascadeModelConfigData: { clientModelConfigs: [{ label: 'Disabled', modelId: 'x', disabled: true }] } }),
      [],
    );
    assert.equal(stateJson.current.hasSession, true);
    assert.equal(stateJson.current.contextTokens, 192000);
    assert.equal(stateJson.savings.hasData, false);
    assert.equal(loadState(pluginData).detectedLocale, 'zh-CN');
    assert.equal(loadConfig(pluginData).language, 'auto');

    assert.equal((await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': handle.bridgeToken },
      body: JSON.stringify({ hotMaxContextK: 250 }),
    })).status, 401);

    const badCfg = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': uiToken },
      body: JSON.stringify({ hotMaxContextK: 120, coldMinContextK: 150 }),
    });
    assert.equal(badCfg.status, 400);
    assert.equal((await badCfg.json()).code, 'INVALID_RANGE');

    const okCfg = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': uiToken },
      body: JSON.stringify({ hotMaxContextK: 280, coldIdleMinutes: 40, coldMinContextK: 110 }),
    });
    assert.equal(okCfg.status, 200);
    assert.equal(loadConfig(pluginData).hotMaxContextK, 280);

    assert.equal((await fetch(`${base}/_internal/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': uiToken },
      body: JSON.stringify({ oldConversationId: convId }),
    })).status, 401);

    const handoffRes = await fetch(`${base}/_internal/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': handle.bridgeToken },
      body: JSON.stringify({
        oldConversationId: convId,
        triggerType: 'hot',
        contextTokens: 312000,
        idleMinutes: 5,
        model: 'gemini-4-neon-high',
        handoffPath: join(pluginData, 'handoffs', `${convId}.md`),
        currentUserInput: 'Continue refactoring',
        locale: 'zh-CN',
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffData = await handoffRes.json();
    assert.equal(handoffData.newConversationId, '22222222-2222-2222-2222-222222222222');
    assert.equal(handoffData.newTitle, 'DarwinADE 桌面壳（续）');
    assert.equal(handoffData.summaryMode, 'llm:gemini-4-neon-high');
    assert.equal(existsSync(handoffData.chainPath), true);
    const handoffText = readFileSync(handoffData.handoffPath, 'utf-8');
    assert.ok(handoffText.includes('# Resuming from a compaction'));
    assert.ok(handoffText.includes('# User Requests'));
    assert.ok(handoffText.includes('# Conversation Logs'));
    assert.ok(handoffText.includes('Refactor layout components cleanly'));
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0].projectId, undefined);
    assert.equal(createCalls[0].model, 'gemini-4-neon-high');
    assert.equal(createCalls[1].projectId, 'proj-1');
    assert.equal(createCalls[1].environmentId, 'env-1');
    assert.equal(createCalls[1].model, 'gemini-4-neon-high');
    assert.deepEqual(deleteCalls, ['99999999-9999-9999-9999-999999999999']);

    const newStateRes = await fetch(`${base}/api/state?conversationId=22222222-2222-2222-2222-222222222222`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(newStateRes.status, 200);
    const newStateJson = await newStateRes.json();
    assert.equal(newStateJson.chainPath, handoffData.chainPath);
    assert.equal(newStateJson.chainSummary.hasHistory, true);
    assert.equal(newStateJson.chainSummary.segmentCount, 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(archiveCalls.length, 1);
    assert.equal(archiveCalls[0].id, convId);
    assert.ok(archiveCalls[0].opts?.title?.startsWith('DarwinADE 桌面壳 · #01 · '));
    assert.ok(archiveCalls[0].opts?.title?.includes('Refactor layout'));
    assert.deepEqual(deleteCalls, ['99999999-9999-9999-9999-999999999999']);
    assert.equal(existsSync(handoffData.chainPath), true);
    assert.equal(loadState(pluginData).pendingCleanup['22222222-2222-2222-2222-222222222222'], undefined);
    assert.equal(loadState(pluginData).cleanedUp[convId]?.mentionsHidden, true);
    assert.equal(loadState(pluginData).cleanedUp[convId]?.chapterRenamed, true);

    assert.equal((await fetch(`${base}/api/chain?conversationId=22222222-2222-2222-2222-222222222222`)).status, 401);
    const chainRes = await fetch(`${base}/api/chain?conversationId=22222222-2222-2222-2222-222222222222`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(chainRes.status, 200);
    const chainJson = await chainRes.json();
    assert.equal(chainJson.ok, true);
    assert.equal(chainJson.segments.length, 1);
    assert.equal(chainJson.segments[0].conversationId, convId);
    assert.equal(chainJson.segments[0].status, 'archived');
    assert.equal(chainJson.segments[0].topic, 'Refactor layout');
    assert.equal(chainJson.segments[0].turnCount, 1);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(chainJson.segments[0].dateKey));
    assert.ok(chainJson.segments[0].chapterTitle.includes('#01'));
    assert.ok(chainJson.segments[0].transcriptPath.endsWith('transcript.jsonl'));
    assert.ok(chainJson.chainPath.endsWith(`${convId}.md`));

    const navFirst = await runPreInvocationHook({
      stdinPayload: {
        conversationId: '22222222-2222-2222-2222-222222222222',
        rootConversationId: '22222222-2222-2222-2222-222222222222',
        invocationNum: 0,
        lastUserInput: `@[conversation:"DarwinADE 桌面壳"]\nConversation ID: ${convId}, Title: DarwinADE 桌面壳`,
      },
      env,
    });
    assert.equal(navFirst.terminationBehavior, undefined);
    assert.equal(navFirst.injectSteps?.length, 1);
    assert.equal(navFirst.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(navFirst.injectSteps[0].systemMessage.metadata.user_markdown.includes(`conversation://${convId}`));

    const navRepeat = await runPreInvocationHook({
      stdinPayload: {
        conversationId: '22222222-2222-2222-2222-222222222222',
        rootConversationId: '22222222-2222-2222-2222-222222222222',
        invocationNum: 0,
        lastUserInput: 'Second prompt',
      },
      env,
    });
    assert.deepEqual(navRepeat, {});
  } finally {
    await handle.close();
    assert.equal(existsSync(bridgeInfoPath(pluginData)), false);
    rmSync(root, { recursive: true, force: true });
  }
});

test('hook and cli: terminates on threshold, stays on repeat message, and fails open without spam', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-hook-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '33333333-3333-3333-3333-333333333333';
  const nowMs = Date.parse('2026-12-26T14:00:00Z');
  const tsIso = new Date(nowMs - 60 * 60000).toISOString();
  const transcriptPath = writeSampleTranscript(appData, convId, {
    contextInput: 20000,
    cacheRead: 130000,
    tsIso,
    model: 'gemini-4-neon-high',
  });

  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_CONVERSATION_ID: convId,
  };

  saveConfig(pluginData, { compactionModel: 'same', oldSessionAction: 'delete', nativeCompact: false });

  let createdCount = 0;
  const deletedConvs = [];
  const mockLsClient = {
    async getConversation(id) {
      return { id, metadata: { projectId: '' }, annotations: { title: 'Cold Session' } };
    },
    async createConversation(payload) {
      createdCount += 1;
      assert.equal(payload.environmentId, '');
      assert.equal(payload.model, 'gemini-4-neon-high');
      return { id: `44444444-4444-4444-4444-44444444444${createdCount}` };
    },
    async deleteConversation(id) {
      deletedConvs.push(id);
      return {};
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-tok-xyz',
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    registerSignals: false,
  });

  try {
    const first = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Continue the work',
        modelName: 'auto',
        transcriptPath,
      },
      env,
      nowMs,
    });
    assert.equal(first.terminationBehavior, 'terminate');
    const md = first.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
    assert.ok(md.includes('conversation://44444444-4444-4444-4444-444444444441'));
    assert.equal(EMOJI_RE.test(md), false);
    assert.equal(createdCount, 1);

    const stay = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Actually keep going here',
        modelName: 'auto',
        transcriptPath,
      },
      env,
      nowMs: nowMs + 60000,
    });
    assert.deepEqual(stay, {});
    assert.equal(createdCount, 1);
    assert.deepEqual(deletedConvs, []);

    const newConvId = '44444444-4444-4444-4444-444444444441';
    const newTxPath = writeSampleTranscript(appData, newConvId, {
      contextInput: 15000,
      cacheRead: 0,
      tsIso: new Date(nowMs + 10000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    const followUpInNew = await runPreInvocationHook({
      stdinPayload: {
        conversationId: newConvId,
        rootConversationId: newConvId,
        invocationNum: 0,
        lastUserInput: 'Follow up in new window',
        modelName: 'auto',
        transcriptPath: newTxPath,
      },
      env,
      nowMs: nowMs + 90000,
    });
    assert.deepEqual(followUpInNew, {});
    assert.deepEqual(deletedConvs, [convId]);

    const cliStatus = await runCli({ argv: ['node', 'cli.mjs', 'status'], env });
    assert.equal(cliStatus.ok, true);
    assert.equal(cliStatus.current.contextTokens, 150000);

    const cliCfg = await runCli({
      argv: ['node', 'cli.mjs', 'config', '--hot-max-k', '280', '--compaction-model', 'claude-sonnet-5-5-medium', '--old-session', 'delete', '--native-compact', 'true'],
      env,
    });
    assert.equal(cliCfg.ok, true);
    assert.equal(cliCfg.config.hotMaxContextK, 280);
    assert.equal(cliCfg.config.compactionModel, 'claude-sonnet-5-5-medium');
    assert.equal(cliCfg.config.oldSessionAction, 'delete');
    assert.equal(cliCfg.config.nativeCompact, true);

    const cliHandoff = await runCli({ argv: ['node', 'cli.mjs', 'handoff', '--prompt', 'Manual next'], env });
    assert.equal(cliHandoff.ok, true);
    assert.equal(cliHandoff.via, 'sidecar');
    assert.equal(existsSync(cliHandoff.chainPath), true);
    assert.equal(createdCount, 2);
  } finally {
    await handle.close();
  }

  const convFailOpen = '55555555-5555-5555-5555-555555555555';
  const failTranscript = writeSampleTranscript(appData, convFailOpen, {
    contextInput: 320000,
    cacheRead: 0,
    tsIso: new Date(nowMs - 60 * 60000).toISOString(),
  });

  const fallback1 = await runPreInvocationHook({
    stdinPayload: {
      conversationId: convFailOpen,
      rootConversationId: convFailOpen,
      invocationNum: 0,
      lastUserInput: 'Bridge is down',
      transcriptPath: failTranscript,
    },
    env,
    nowMs,
  });
  assert.equal(fallback1.terminationBehavior, undefined);
  assert.equal(fallback1.injectSteps?.length, 1);

  const fallback2 = await runPreInvocationHook({
    stdinPayload: {
      conversationId: convFailOpen,
      rootConversationId: convFailOpen,
      invocationNum: 0,
      lastUserInput: 'Second message while bridge is down',
      transcriptPath: failTranscript,
    },
    env,
    nowMs: nowMs + 60000,
  });
  assert.deepEqual(fallback2, {});

  rmSync(root, { recursive: true, force: true });
});

test('in-place native compact: runs at turn end, queues on window switch, never intercepts hot pre-invocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-inplace-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '66666666-6666-6666-6666-666666666666';
  const nowMs = Date.now();
  const tsIso = new Date(nowMs - 2 * 60000).toISOString();

  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const txPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(
    txPath,
    `${[
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: tsIso,
        model: 'gemini-4-neon-high',
        input_tokens: 15000,
        cache_read_tokens: 300000,
        output_tokens: 200,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: new Date(nowMs).toISOString(),
        content: '<USER_REQUEST>\nInspect this screenshot\n</USER_REQUEST>',
        media: [{ mime_type: 'image/png', uri: 'C:/brain/conv/.user_uploaded/shot.png' }],
      }),
    ].join('\n')}\n`,
    'utf-8',
  );

  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_CONVERSATION_ID: convId,
  };
  saveConfig(pluginData, { nativeCompact: true, compactionModel: 'same', oldSessionAction: 'keep' });

  let preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
  let activeTitlesResult = { ok: true, titles: ['Other Conversation'] };
  let preflightCalls = 0;
  const launchedJobs = [];
  let createdFallbackCount = 0;

  const mockDriver = {
    isSupported: () => true,
    listActiveTitles: async () => activeTitlesResult,
    preflight: async () => {
      preflightCalls += 1;
      return preflightResult;
    },
    launch: (job) => {
      launchedJobs.push(job);
      return { ok: true, pid: 43210 };
    },
  };

  const mockLsClient = {
    async getConversation(id) {
      return {
        id,
        metadata: { projectId: 'p1' },
        annotations: { title: 'Live Task' },
        state: { runState: 'RUN_STATE_IDLE' },
      };
    },
    async createConversation(payload) {
      if (Array.isArray(payload?.tags) && payload.tags.includes('dynamic-context-summarizer')) {
        return { id: '77777777-7777-7777-7777-777777777770' };
      }
      createdFallbackCount += 1;
      return { id: '77777777-7777-7777-7777-777777777777' };
    },
    async deleteConversation() {
      return {};
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-inplace-tok',
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    compactorOptions: { timeoutMs: 25, pollIntervalMs: 5 },
    desktopCompact: mockDriver,
    pendingPollIntervalMs: 35,
    registerSignals: false,
  });

  try {
    const hotPreAllowed = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Inspect this screenshot',
        modelName: 'auto',
        transcriptPath: txPath,
      },
      env,
      nowMs,
      nativeCompactSupported: true,
    });
    assert.deepEqual(hotPreAllowed, {});
    assert.equal(createdFallbackCount, 0);
    assert.equal(launchedJobs.length, 0);

    saveConfig(pluginData, { nativeCompact: false, compactionModel: 'same', oldSessionAction: 'keep' });
    const hotPreDisabledNative = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Hot cache when native compact disabled',
        modelName: 'auto',
        transcriptPath: txPath,
      },
      env,
      nowMs: nowMs + 1000,
      nativeCompactSupported: true,
    });
    assert.equal(hotPreDisabledNative.terminationBehavior, 'terminate');
    assert.equal(createdFallbackCount, 1);

    saveConfig(pluginData, { nativeCompact: true, compactionModel: 'same', oldSessionAction: 'keep' });
    const coldConvId = '88888888-8888-8888-8888-888888888888';
    const coldTxPath = writeSampleTranscript(appData, coldConvId, {
      contextInput: 20000,
      cacheRead: 130000,
      tsIso: new Date(nowMs - 60 * 60000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    const coldCreatedPayloads = [];
    const origCreate = mockLsClient.createConversation;
    mockLsClient.createConversation = async (payload) => {
      coldCreatedPayloads.push(payload);
      return origCreate(payload);
    };

    const coldOut = await runPreInvocationHook({
      stdinPayload: {
        conversationId: coldConvId,
        rootConversationId: coldConvId,
        invocationNum: 0,
        lastUserInput: 'Cold cache must open new session',
        modelName: 'auto',
        transcriptPath: coldTxPath,
      },
      env,
      nowMs,
      nativeCompactSupported: true,
    });
    assert.equal(coldOut.terminationBehavior, 'terminate');
    assert.equal(createdFallbackCount, 2);
    assert.equal(launchedJobs.length, 0);
    assert.equal(coldCreatedPayloads.length, 1);
    assert.ok(coldCreatedPayloads[0].prompt.includes('@[conversation:'));
    assert.ok(coldCreatedPayloads[0].prompt.includes('transcript.jsonl'));
    assert.equal(coldCreatedPayloads[0].prompt.includes('handoffs'), false);

    const postConvId = '77777777-1111-2222-3333-444444444444';
    const postTxPath = writeSampleTranscript(appData, postConvId, {
      contextInput: 12000,
      cacheRead: 315000,
      tsIso: new Date(nowMs - 15000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    const postOut = await runPostInvocationHook({
      stdinPayload: {
        conversationId: postConvId,
        rootConversationId: postConvId,
        transcriptPath: postTxPath,
      },
      env,
      nowMs,
    });
    assert.equal(postOut.injectSteps?.length, 1);
    assert.equal(postOut.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(postOut.injectSteps[0].systemMessage.metadata.user_markdown.includes('/compact'));
    assert.equal(launchedJobs.length, 1);
    assert.equal(launchedJobs[0].conversationId, postConvId);
    assert.equal(launchedJobs[0].origin, 'post_invocation');
    assert.equal(launchedJobs[0].currentUserInput, '');
    assert.deepEqual(launchedJobs[0].attachmentPaths, []);
    assert.ok(loadState(pluginData).inPlaceCompacting[postConvId] > 0);

    const stopAfterPost = await runStopHook({
      stdinPayload: {
        conversationId: postConvId,
        rootConversationId: postConvId,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: postTxPath,
      },
      env,
      nowMs: nowMs + 500,
    });
    assert.deepEqual(stopAfterPost, {});
    assert.equal(launchedJobs.length, 1);

    const completeRes = await fetch(launchedJobs[0].bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': launchedJobs[0].bridgeToken,
      },
      body: JSON.stringify({
        conversationId: postConvId,
        ok: true,
        reason: 'compacted',
        triggerType: 'hot',
        oldContextTokens: 327000,
        idleMinutes: 1,
        title: 'Live Task',
        checkpointStepIndex: 3,
      }),
    });
    assert.equal(completeRes.status, 200);
    assert.equal(loadState(pluginData).inPlaceCompacting[postConvId], undefined);

    const queuedConvId = '99999999-1111-2222-3333-444444444444';
    const queuedTxPath = writeSampleTranscript(appData, queuedConvId, {
      contextInput: 10000,
      cacheRead: 310000,
      tsIso: new Date(Date.now() - 10000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    preflightResult = { ok: false, reason: 'conversation_mismatch', windowTitle: 'Other Conversation' };
    activeTitlesResult = { ok: true, titles: ['Other Conversation'] };
    const postMismatch = await runPostInvocationHook({
      stdinPayload: {
        conversationId: queuedConvId,
        rootConversationId: queuedConvId,
        transcriptPath: queuedTxPath,
      },
      env,
      nowMs: Date.now(),
    });
    assert.deepEqual(postMismatch, {});
    assert.equal(launchedJobs.length, 1);

    const preflightBeforeWait = preflightCalls;
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(preflightCalls, preflightBeforeWait);
    assert.equal(launchedJobs.length, 1);

    activeTitlesResult = { ok: true, titles: ['Live Task'] };
    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(launchedJobs.length, 2);
    assert.equal(launchedJobs[1].conversationId, queuedConvId);
    assert.equal(launchedJobs[1].origin, 'pending_turn_end');
    assert.equal(launchedJobs[1].currentUserInput, '');

    const cancelledConvId = '55555555-1111-2222-3333-444444444444';
    const cancelledTxPath = writeSampleTranscript(appData, cancelledConvId, {
      contextInput: 10000,
      cacheRead: 315000,
      tsIso: new Date(Date.now() - 10000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    activeTitlesResult = { ok: true, titles: ['Other Conversation'] };
    preflightResult = { ok: true, composerEmpty: false, windowTitle: 'Live Task' };
    const postDirty = await runPostInvocationHook({
      stdinPayload: {
        conversationId: cancelledConvId,
        rootConversationId: cancelledConvId,
        transcriptPath: cancelledTxPath,
      },
      env,
      nowMs: Date.now(),
    });
    assert.deepEqual(postDirty, {});
    assert.equal(launchedJobs.length, 2);

    writeFileSync(
      cancelledTxPath,
      `${readFileSync(cancelledTxPath, 'utf-8')}${JSON.stringify({
        step_index: 2,
        type: 'USER_INPUT',
        created_at: new Date().toISOString(),
        content: '<USER_REQUEST>\nUser sent new message\n</USER_REQUEST>',
      })}\n`,
      'utf-8',
    );
    activeTitlesResult = { ok: true, titles: ['Live Task'] };
    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(launchedJobs.length, 2);

    const stateConvId = '44444444-1111-2222-3333-444444444444';
    const stateTxPath = writeSampleTranscript(appData, stateConvId, {
      contextInput: 10000,
      cacheRead: 320000,
      tsIso: new Date(Date.now() - 10000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    activeTitlesResult = { ok: true, titles: ['Other Conversation'] };
    preflightResult = { ok: false, reason: 'conversation_mismatch', windowTitle: 'Other Conversation' };
    await runStopHook({
      stdinPayload: {
        conversationId: stateConvId,
        rootConversationId: stateConvId,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: stateTxPath,
      },
      env,
      nowMs: Date.now(),
    });
    assert.equal(launchedJobs.length, 2);

    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    const stateSwitchRes = await fetch(`http://127.0.0.1:${handle.port}/api/state?conversationId=${stateConvId}`, {
      headers: { 'X-Sidecar-Token': 'ui-inplace-tok' },
    });
    assert.equal(stateSwitchRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(launchedJobs.length, 3);
    assert.equal(launchedJobs[2].conversationId, stateConvId);
    assert.equal(launchedJobs[2].origin, 'pending_turn_end');

    let capturedSpawnOpts = null;
    let exitedCode = null;
    const launchRes = launchNativeCompact({
      job: { conversationId: queuedConvId },
      platform: 'win32',
      scriptPath: txPath,
      spawnImpl: (_cmd, _args, opts) => {
        capturedSpawnOpts = opts;
        const handlers = {};
        return {
          pid: 12345,
          stdin: { write() {}, end() {} },
          stderr: { on() {} },
          on(ev, fn) {
            handlers[ev] = fn;
            if (ev === 'close') setImmediate(() => fn(0));
          },
          unref() {},
        };
      },
      onExit: ({ code }) => { exitedCode = code; },
    });
    assert.equal(launchRes.ok, true);
    assert.equal(capturedSpawnOpts.detached, false);
    assert.equal(capturedSpawnOpts.windowsHide, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(exitedCode, 0);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('handoff: inherits pinned, starred, and group annotations and fails open on error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-pin-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const pinnedConvId = '55555555-5555-5555-5555-555555555551';
  const plainConvId = '55555555-5555-5555-5555-555555555552';
  const failConvId = '55555555-5555-5555-5555-555555555553';
  const tsIso = new Date(Date.now() - 60 * 60000).toISOString();

  writeSampleTranscript(appData, pinnedConvId, { contextInput: 20000, cacheRead: 130000, tsIso });
  writeSampleTranscript(appData, plainConvId, { contextInput: 20000, cacheRead: 130000, tsIso });
  writeSampleTranscript(appData, failConvId, { contextInput: 20000, cacheRead: 130000, tsIso });

  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
  saveConfig(pluginData, { compactionModel: 'same', oldSessionAction: 'keep', nativeCompact: false });

  const annotationUpdates = [];
  let seq = 0;
  const mockLsClient = {
    async getConversation(id) {
      if (id === pinnedConvId) {
        return {
          id,
          metadata: { projectId: 'proj-pin' },
          annotations: { title: 'Pinned Chat', pinned: true, starred: true, conversationGroupId: 'grp-1' },
        };
      }
      if (id === failConvId) {
        return {
          id,
          metadata: { projectId: 'proj-pin' },
          annotations: { title: 'Fail Pin Chat', pinned: true },
        };
      }
      return { id, metadata: { projectId: 'proj-pin' }, annotations: { title: 'Plain Chat' } };
    },
    async createConversation() {
      seq += 1;
      return { id: `66666666-6666-6666-6666-66666666666${seq}` };
    },
    async updateConversationAnnotations(id, annotations) {
      annotationUpdates.push({ id, annotations });
      if (id === '66666666-6666-6666-6666-666666666663') {
        throw new Error('rpc failed');
      }
      return { id, annotations };
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-pin-tok',
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    registerSignals: false,
  });

  try {
    const bridge = JSON.parse(readFileSync(bridgeInfoPath(pluginData), 'utf-8'));
    const postHandoff = (oldConversationId) => fetch(`http://127.0.0.1:${bridge.port}/_internal/handoff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': bridge.token,
      },
      body: JSON.stringify({
        oldConversationId,
        triggerType: 'cold',
        contextTokens: 150000,
        idleMinutes: 60,
        currentUserInput: 'Continue',
        locale: 'zh-CN',
      }),
    });

    const r1 = await (await postHandoff(pinnedConvId)).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.newConversationId, '66666666-6666-6666-6666-666666666661');

    const r2 = await (await postHandoff(plainConvId)).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.newConversationId, '66666666-6666-6666-6666-666666666662');

    const r3 = await (await postHandoff(failConvId)).json();
    assert.equal(r3.ok, true);
    assert.equal(r3.newConversationId, '66666666-6666-6666-6666-666666666663');

    assert.deepEqual(annotationUpdates, [
      {
        id: '66666666-6666-6666-6666-666666666661',
        annotations: { pinned: true, starred: true, conversationGroupId: 'grp-1' },
      },
      {
        id: '66666666-6666-6666-6666-666666666663',
        annotations: { pinned: true },
      },
    ]);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('in-place compact: skips active subagents, deduplicates compact_not_started, and serializes concurrent requests', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-dedup-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '77777777-aaaa-bbbb-cccc-111111111111';
  const childId = '77777777-aaaa-bbbb-cccc-222222222222';
  const grandChildId = '77777777-aaaa-bbbb-cccc-333333333333';
  const nowMs = Date.now();
  const txPath = writeSampleTranscript(appData, convId, {
    contextInput: 10000,
    cacheRead: 310000,
    tsIso: new Date(nowMs - 10000).toISOString(),
    model: 'gemini-4-neon-high',
  });

  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
  saveConfig(pluginData, { nativeCompact: true, compactionModel: 'same', oldSessionAction: 'keep' });

  let childState = 'RUN_STATE_RUNNING';
  let grandChildState = 'RUN_STATE_IDLE';
  let preflightDelayMs = 0;
  const launchedJobs = [];

  const mockLsClient = {
    async getConversation(id) {
      return {
        id,
        metadata: { projectId: 'p1' },
        annotations: { title: 'DarwinADE Dev' },
        state: { runState: 'RUN_STATE_IDLE' },
      };
    },
    async listConversations({ parentConversationId }) {
      if (parentConversationId === convId) {
        return {
          conversations: [{ id: childId, state: { runState: childState } }],
          nextPageToken: '',
        };
      }
      if (parentConversationId === childId) {
        return {
          conversations: [{ id: grandChildId, state: { runState: grandChildState } }],
          nextPageToken: '',
        };
      }
      return { conversations: [], nextPageToken: '' };
    },
  };

  const mockDriver = {
    isSupported: () => true,
    listActiveTitles: async () => ({ ok: true, titles: ['DarwinADE Dev'] }),
    preflight: async () => {
      if (preflightDelayMs > 0) await new Promise((r) => setTimeout(r, preflightDelayMs));
      return { ok: true, composerEmpty: true, windowTitle: 'DarwinADE Dev' };
    },
    launch: (job) => {
      launchedJobs.push(job);
      return { ok: true, pid: 54321 };
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-dedup-tok',
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    desktopCompact: mockDriver,
    pendingPollIntervalMs: 0,
    registerSignals: false,
  });

  try {
    assert.equal(await hasActiveDescendantConversation(mockLsClient, convId), true);
    const blockedDirect = await runPostInvocationHook({
      stdinPayload: { conversationId: convId, rootConversationId: convId, transcriptPath: txPath },
      env,
      nowMs,
    });
    assert.deepEqual(blockedDirect, {});
    assert.equal(launchedJobs.length, 0);

    childState = 'RUN_STATE_IDLE';
    grandChildState = 'RUN_STATE_RUNNING';
    assert.equal(await hasActiveDescendantConversation(mockLsClient, convId), true);
    const blockedGrand = await runPostInvocationHook({
      stdinPayload: { conversationId: convId, rootConversationId: convId, transcriptPath: txPath },
      env,
      nowMs: nowMs + 1000,
    });
    assert.deepEqual(blockedGrand, {});
    assert.equal(launchedJobs.length, 0);

    grandChildState = 'RUN_STATE_IDLE';
    assert.equal(await hasActiveDescendantConversation(mockLsClient, convId), false);

    preflightDelayMs = 80;
    const [racePost, raceStop] = await Promise.all([
      runPostInvocationHook({
        stdinPayload: { conversationId: convId, rootConversationId: convId, transcriptPath: txPath },
        env,
        nowMs: nowMs + 2000,
      }),
      runStopHook({
        stdinPayload: {
          conversationId: convId,
          rootConversationId: convId,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          transcriptPath: txPath,
        },
        env,
        nowMs: nowMs + 2000,
      }),
    ]);
    preflightDelayMs = 0;
    assert.equal(launchedJobs.length, 1);
    assert.equal(Boolean(racePost.injectSteps?.length) || Object.keys(raceStop).length === 0, true);

    const abortRes = await fetch(launchedJobs[0].bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': launchedJobs[0].bridgeToken,
      },
      body: JSON.stringify({
        conversationId: convId,
        ok: false,
        reason: 'compact_not_started',
        baselineCheckpointCount: 0,
      }),
    });
    assert.equal(abortRes.status, 200);
    const stateAfterAbort = loadState(pluginData);
    assert.equal(stateAfterAbort.inPlaceCompacting[convId], undefined);
    assert.equal(stateAfterAbort.inPlaceCompactPending[convId]?.baselineCheckpointCount, 0);

    const dupPost = await runPostInvocationHook({
      stdinPayload: { conversationId: convId, rootConversationId: convId, transcriptPath: txPath },
      env,
      nowMs: nowMs + 60000,
    });
    assert.deepEqual(dupPost, {});
    const dupStop = await runStopHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: txPath,
      },
      env,
      nowMs: nowMs + 61000,
    });
    assert.deepEqual(dupStop, {});
    assert.equal(launchedJobs.length, 1);

    writeFileSync(
      txPath,
      `${readFileSync(txPath, 'utf-8')}${[
        JSON.stringify({
          step_index: 2,
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: new Date(nowMs + 70000).toISOString(),
          input_tokens: 3000,
          cache_read_tokens: 310000,
          output_tokens: 2000,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(nowMs + 120000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 15000,
          cache_read_tokens: 305000,
          output_tokens: 400,
        }),
      ].join('\n')}\n`,
      'utf-8',
    );

    const afterNewCp = await runPostInvocationHook({
      stdinPayload: { conversationId: convId, rootConversationId: convId, transcriptPath: txPath },
      env,
      nowMs: nowMs + 130000,
    });
    assert.equal(afterNewCp.injectSteps?.length, 1);
    assert.equal(launchedJobs.length, 2);

    const preAbortRes = await fetch(launchedJobs[1].bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': launchedJobs[1].bridgeToken,
      },
      body: JSON.stringify({
        conversationId: convId,
        ok: false,
        reason: 'active_subagent',
        baselineCheckpointCount: 1,
      }),
    });
    assert.equal(preAbortRes.status, 200);
    assert.equal(loadState(pluginData).inPlaceCompactPending[convId]?.baselineCheckpointCount, 0);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar: /api/state reports cumulative savings across multi-hop cold handoffs even after old sessions are deleted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-chain-state-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const seg1 = 'aaaaaaaa-2222-3333-4444-000000000001';
  const seg2 = 'aaaaaaaa-2222-3333-4444-000000000002';
  const seg3 = 'aaaaaaaa-2222-3333-4444-000000000003';
  const uiToken = 'ui-chain-savings-tok';
  const nowMs = Date.now();

  writeSampleTranscript(appData, seg1, {
    contextInput: 20000,
    cacheRead: 180000,
    tsIso: new Date(nowMs - 120 * 60000).toISOString(),
  });

  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
  saveConfig(pluginData, { oldSessionAction: 'delete', nativeCompact: true });

  let seq = 0;
  const createdIds = [seg2, seg3];
  const mockLsClient = {
    async getConversation(id) {
      return { id, metadata: { projectId: 'proj-chain' }, annotations: { title: 'Long Task' } };
    },
    async createConversation() {
      const id = createdIds[seq] || 'aaaaaaaa-2222-3333-4444-000000000099';
      seq += 1;
      return { id };
    },
    async deleteConversation(id) {
      rmSync(join(appData, 'brain', id), { recursive: true, force: true });
      return {};
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken,
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    registerSignals: false,
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;

    const h1 = await fetch(`${base}/_internal/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': handle.bridgeToken },
      body: JSON.stringify({
        oldConversationId: seg1,
        triggerType: 'cold',
        contextTokens: 200000,
        idleMinutes: 60,
        currentUserInput: 'Hop 1',
      }),
    });
    assert.equal(h1.status, 200);

    const seg2Logs = join(appData, 'brain', seg2, '.system_generated', 'logs');
    mkdirSync(seg2Logs, { recursive: true });
    writeFileSync(
      join(seg2Logs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(nowMs - 70 * 60000).toISOString(), input_tokens: 20000, cache_read_tokens: 0, output_tokens: 200 }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(nowMs - 65 * 60000).toISOString(), input_tokens: 200000, cache_read_tokens: 20000, output_tokens: 200 }),
      ].join('\n')}\n`,
      'utf-8',
    );

    const h2 = await fetch(`${base}/_internal/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': handle.bridgeToken },
      body: JSON.stringify({
        oldConversationId: seg2,
        triggerType: 'cold',
        contextTokens: 220000,
        idleMinutes: 60,
        currentUserInput: 'Hop 2',
      }),
    });
    assert.equal(h2.status, 200);

    const seg3Logs = join(appData, 'brain', seg3, '.system_generated', 'logs');
    mkdirSync(seg3Logs, { recursive: true });
    writeFileSync(
      join(seg3Logs, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(nowMs - 1000).toISOString(), input_tokens: 20000, cache_read_tokens: 0, output_tokens: 200 })}\n`,
      'utf-8',
    );

    const st1 = await fetch(`${base}/api/state?conversationId=${seg3}`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(st1.status, 200);
    await new Promise((r) => setTimeout(r, 60));

    const st2 = await fetch(`${base}/api/state?conversationId=${seg3}`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(st2.status, 200);
    const data = await st2.json();
    assert.equal(existsSync(join(appData, 'brain', seg2)), false);
    assert.equal(data.savings.hasData, true);
    assert.equal(data.savings.countedHandoffs, 2);
    const seg2Saved = (200000 - 20000) + 1 * 0.1 * (200000 - 20000);
    const seg3Saved = 400000 - 20000;
    assert.equal(data.savings.savedTokens, seg2Saved + seg3Saved);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('in-place compact completion queues makeup card for stop and pending_turn_end, avoids duplicating post_invocation, and prepends on cold handoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-makeup-card-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const nowMs = Date.now();
  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    LANG: 'zh_CN.UTF-8',
  };
  saveConfig(pluginData, {
    enabled: true,
    nativeCompact: true,
    language: 'zh-CN',
    hotMaxContextK: 300,
    coldIdleMinutes: 45,
    coldMinContextK: 100,
  });

  const txPath = writeSampleTranscript(appData, convId, {
    contextInput: 10000,
    cacheRead: 327000,
    tsIso: new Date(nowMs - 5000).toISOString(),
  });

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-makeup-tok',
    pluginDataDir: pluginData,
    env,
    registerSignals: false,
    lsClient: {
      async getConversation() {
        return { id: convId, annotations: { title: 'Test Conv' }, state: { runState: 'RUN_STATE_IDLE' } };
      },
      async listConversations() {
        return { conversations: [] };
      },
      async createConversation() {
        return { id: 'cccccccc-1111-2222-3333-444444444444' };
      },
      async archiveConversation() {
        return {};
      },
    },
  });

  try {
    const completeUrl = `http://127.0.0.1:${handle.port}/_internal/in-place-compact-complete`;
    const postComplete = async (origin, extra = {}) => fetch(completeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': handle.bridgeToken,
      },
      body: JSON.stringify({
        conversationId: convId,
        ok: true,
        reason: 'compacted',
        triggerType: 'hot',
        origin,
        oldContextTokens: 337000,
        idleMinutes: 0,
        title: 'Test Conv',
        checkpointStepIndex: 2,
        ...extra,
      }),
    });

    assert.equal((await postComplete('post_invocation')).status, 200);
    assert.equal(loadState(pluginData).pendingCompactNotice[convId], undefined);

    assert.equal((await postComplete('pending_turn_end')).status, 200);
    assert.equal(loadState(pluginData).pendingCompactNotice[convId]?.contextTokens, 337000);

    const slashRes = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        transcriptPath: txPath,
        invocationNum: 0,
        lastUserInput: '/compact',
      },
      env,
      nowMs,
      nativeCompactSupported: true,
    });
    assert.deepEqual(slashRes, {});
    assert.equal(loadState(pluginData).pendingCompactNotice[convId]?.contextTokens, 337000);

    const midTurnRes = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        transcriptPath: txPath,
        invocationNum: 1,
        lastUserInput: '继续',
      },
      env,
      nowMs,
      nativeCompactSupported: true,
    });
    assert.deepEqual(midTurnRes, {});
    assert.equal(loadState(pluginData).pendingCompactNotice[convId]?.contextTokens, 337000);

    const nextTurnRes = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        transcriptPath: txPath,
        invocationNum: 0,
        lastUserInput: '继续下一步',
      },
      env,
      nowMs,
      nativeCompactSupported: true,
    });
    assert.equal(nextTurnRes.terminationBehavior, undefined);
    assert.equal(nextTurnRes.injectSteps?.length, 1);
    assert.equal(nextTurnRes.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(nextTurnRes.injectSteps[0].systemMessage.metadata.user_markdown.includes('已完成原地压缩'));
    assert.ok(nextTurnRes.injectSteps[0].systemMessage.metadata.user_markdown.includes('337K'));
    assert.equal(loadState(pluginData).pendingCompactNotice[convId], undefined);

    const repeatRes = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        transcriptPath: txPath,
        invocationNum: 0,
        lastUserInput: '再问一句',
      },
      env,
      nowMs,
      nativeCompactSupported: true,
    });
    assert.deepEqual(repeatRes, {});

    assert.equal((await postComplete('stop')).status, 200);
    assert.equal(loadState(pluginData).pendingCompactNotice[convId]?.contextTokens, 337000);

    const coldRes = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        transcriptPath: txPath,
        invocationNum: 0,
        lastUserInput: '很久以后回来了',
      },
      env,
      nowMs: nowMs + 60 * 60 * 1000,
      nativeCompactSupported: true,
    });
    assert.equal(coldRes.terminationBehavior, 'terminate');
    assert.equal(coldRes.injectSteps?.length, 2);
    assert.ok(coldRes.injectSteps[0].systemMessage.metadata.user_markdown.includes('已完成原地压缩'));
    assert.ok(coldRes.injectSteps[1].systemMessage.metadata.user_markdown.includes('已自动续接至新会话'));
    assert.equal(loadState(pluginData).pendingCompactNotice[convId], undefined);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar: /api/state aggregates savings and weekly multiplier across all used sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-global-savings-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData, LANG: 'zh_CN.UTF-8' };
  const convA = '11111111-1111-4111-8111-111111111111';
  const convB = '22222222-2222-4222-8222-222222222222';
  const unused = '33333333-3333-4333-8333-333333333333';
  const nowIso = new Date().toISOString();
  writeSampleTranscript(appData, convA, { contextInput: 20000, cacheRead: 0, tsIso: nowIso });
  writeSampleTranscript(appData, convB, { contextInput: 30000, cacheRead: 0, tsIso: nowIso });
  writeSampleTranscript(appData, unused, { contextInput: 400000, cacheRead: 0, tsIso: nowIso });

  appendLedgerEntry(pluginData, {
    oldConversationId: 'aaaaaaaa-0000-4000-8000-000000000001',
    newConversationId: convA,
    triggerType: 'cold',
    oldContextTokens: 200000,
    idleMinutes: 60,
  });
  appendLedgerEntry(pluginData, {
    oldConversationId: 'bbbbbbbb-0000-4000-8000-000000000002',
    newConversationId: convB,
    triggerType: 'cold',
    oldContextTokens: 300000,
    idleMinutes: 60,
  });

  const uiToken = 'ui-tok-global';
  const handle = await startSidecar({
    port: 0,
    uiToken,
    pluginDataDir: pluginData,
    env,
    registerSignals: false,
  });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const resA = await fetch(`${base}/api/state?conversationId=${convA}`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    const resNoConv = await fetch(`${base}/api/state`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(resA.status, 200);
    assert.equal(resNoConv.status, 200);
    const dataA = await resA.json();
    const dataNoConv = await resNoConv.json();
    assert.equal(dataA.savings.countedHandoffs, 2);
    assert.equal(dataA.savings.savedTokens, (200000 - 20000) + (300000 - 30000));
    assert.equal(dataA.savings.totalActual, dataNoConv.savings.totalActual);
    assert.equal(dataA.savings.totalBaseline, dataNoConv.savings.totalBaseline);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ls_client archiveConversation: preserves existing tags and appends mention-hiding tag', async () => {
  const calls = [];
  const client = createConversationClient({
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok-test',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      if (url.endsWith('/GetConversation')) {
        if (body.conversationId === 'conv-existing') {
          return new Response(JSON.stringify({
            conversation: { id: 'conv-existing', annotations: { tags: ['work', 'important'] } },
          }), { status: 200 });
        }
        if (body.conversationId === 'conv-dup') {
          return new Response(JSON.stringify({
            conversation: { id: 'conv-dup', annotations: { tags: ['work', HIDDEN_MENTION_TAG] } },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: 'temporary failure' }), { status: 500 });
      }
      return new Response(JSON.stringify({ conversation: { id: body.conversationId } }), { status: 200 });
    },
  });

  await client.archiveConversation('conv-existing', { title: 'Proj · #01 · 12/29 · Init' });
  await client.archiveConversation('conv-dup');
  await client.archiveConversation('conv-err');

  const updates = calls.filter((c) => c.url.endsWith('/UpdateConversation')).map((c) => c.body);
  assert.deepEqual(updates, [
    { conversationId: 'conv-existing', annotations: { archived: true, title: 'Proj · #01 · 12/29 · Init', tags: ['work', 'important', HIDDEN_MENTION_TAG] } },
    { conversationId: 'conv-dup', annotations: { archived: true, tags: ['work', HIDDEN_MENTION_TAG] } },
    { conversationId: 'conv-err', annotations: { archived: true, tags: [HIDDEN_MENTION_TAG] } },
  ]);
});

test('backfillArchivedMentionTags: hides legacy archived handoffs, respects unarchived ones, and is idempotent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-backfill-'));
  const pluginData = join(root, 'pdata');
  const archivedId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const legacyHandedOffId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const unarchivedId = 'cccccccc-3333-4333-8333-333333333333';
  const deletedId = 'dddddddd-4444-4444-8444-444444444444';
  const alreadyTaggedId = 'eeeeeeee-5555-4555-8555-555555555555';

  clearPendingCleanup(pluginData, 'new-1', { oldConversationId: archivedId, action: 'archive', chainId: archivedId });
  clearPendingCleanup(pluginData, 'new-2', { oldConversationId: unarchivedId, action: 'archive', chainId: unarchivedId });
  clearPendingCleanup(pluginData, 'new-3', { oldConversationId: deletedId, action: 'archive', chainId: deletedId });
  clearPendingCleanup(pluginData, 'new-4', { oldConversationId: alreadyTaggedId, action: 'archive', chainId: alreadyTaggedId });
  recordHandoffState(pluginData, {
    oldConversationId: legacyHandedOffId,
    newConversationId: 'ffffffff-6666-4666-8666-666666666666',
    oldSessionAction: 'keep',
  });

  const archivedCalls = [];
  const getCalls = [];
  const mockLs = {
    async getConversation(id) {
      getCalls.push(id);
      if (id === archivedId) return { id, annotations: { archived: true, tags: ['user-tag'] } };
      if (id === legacyHandedOffId) return { id, annotations: { archived: true, tags: [] } };
      if (id === unarchivedId) return { id, annotations: { archived: false, tags: [] } };
      if (id === alreadyTaggedId) return { id, annotations: { archived: true, tags: [HIDDEN_MENTION_TAG] } };
      if (id === deletedId) {
        const err = new Error('not_found');
        err.status = 404;
        err.code = 'not_found';
        throw err;
      }
      return null;
    },
    async archiveConversation(id) {
      archivedCalls.push(id);
      return { id };
    },
  };

  try {
    const first = await backfillArchivedMentionTags({ pluginDataDir: pluginData, lsClient: mockLs });
    assert.equal(first.checked, 5);
    assert.equal(first.updated, 2);
    assert.deepEqual(archivedCalls, [archivedId, legacyHandedOffId]);

    const state = loadState(pluginData);
    assert.equal(state.cleanedUp[archivedId].mentionsHidden, true);
    assert.equal(state.cleanedUp[unarchivedId].mentionsHidden, true);
    assert.equal(state.cleanedUp[deletedId].mentionsHidden, true);
    assert.equal(state.cleanedUp[alreadyTaggedId].mentionsHidden, true);
    assert.equal(state.handedOff[legacyHandedOffId].mentionsHidden, true);

    const second = await backfillArchivedMentionTags({ pluginDataDir: pluginData, lsClient: mockLs });
    assert.deepEqual(second, { checked: 0, updated: 0 });
    assert.equal(getCalls.length, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('backfillArchivedChapterTitles: renames legacy archived handoffs once and skips unarchived ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-chapter-backfill-'));
  const pluginData = join(root, 'pdata');
  const chainId = '11111111-aaaa-4aaa-8aaa-111111111111';
  const seg1Id = chainId;
  const seg2Id = '22222222-aaaa-4aaa-8aaa-222222222222';
  const unarchivedId = '33333333-aaaa-4aaa-8aaa-333333333333';

  appendSegmentToChain({
    pluginDataDir: pluginData,
    chainId,
    conversationId: seg1Id,
    title: '动态上下文插件开发',
    nowIso: '2026-12-27T08:00:00.000Z',
    entries: [
      { type: 'USER_INPUT', created_at: '2026-12-27T07:30:00.000Z', content: '<USER_REQUEST>\n实现原地压缩控制开关\n</USER_REQUEST>' },
    ],
  });
  appendSegmentToChain({
    pluginDataDir: pluginData,
    chainId,
    conversationId: seg2Id,
    title: '动态上下文插件开发（续）',
    nowIso: '2026-12-28T08:00:00.000Z',
    entries: [
      { type: 'USER_INPUT', created_at: '2026-12-28T07:30:00.000Z', content: '<USER_REQUEST>\n排查多账号缓存隔离\n</USER_REQUEST>' },
    ],
  });

  clearPendingCleanup(pluginData, 'next-1', { oldConversationId: seg1Id, action: 'archive', chainId, mentionsHidden: true });
  clearPendingCleanup(pluginData, 'next-2', { oldConversationId: seg2Id, action: 'archive', chainId, mentionsHidden: true });
  clearPendingCleanup(pluginData, 'next-3', { oldConversationId: unarchivedId, action: 'archive', chainId, mentionsHidden: true });

  const renameCalls = [];
  const mockLs = {
    async getConversation(id) {
      if (id === seg1Id) return { id, annotations: { archived: true, title: '动态上下文插件开发', tags: [HIDDEN_MENTION_TAG] } };
      if (id === seg2Id) return { id, annotations: { archived: true, title: '动态上下文插件开发（续）', tags: [HIDDEN_MENTION_TAG] } };
      if (id === unarchivedId) return { id, annotations: { archived: false, title: '动态上下文插件开发（续）', tags: [] } };
      return null;
    },
    async archiveConversation(id, opts) {
      renameCalls.push({ id, title: opts?.title || '' });
      return { id };
    },
  };

  try {
    const first = await backfillArchivedChapterTitles({ pluginDataDir: pluginData, lsClient: mockLs });
    assert.equal(first.checked, 3);
    assert.equal(first.updated, 2);
    assert.deepEqual(renameCalls, [
      { id: seg1Id, title: '动态上下文插件开发 · #01 · 12/27 · 实现原地压缩控制开关' },
      { id: seg2Id, title: '动态上下文插件开发 · #02 · 12/28 · 排查多账号缓存隔离' },
    ]);

    const state = loadState(pluginData);
    assert.equal(state.cleanedUp[seg1Id].chapterRenamed, true);
    assert.equal(state.cleanedUp[seg2Id].chapterRenamed, true);
    assert.equal(state.cleanedUp[unarchivedId].chapterRenamed, true);

    const second = await backfillArchivedChapterTitles({ pluginDataDir: pluginData, lsClient: mockLs });
    assert.deepEqual(second, { checked: 0, updated: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
